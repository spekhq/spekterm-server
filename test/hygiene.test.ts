import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TestClient } from './helpers/client.ts'
import { RelayClient } from './helpers/relay.ts'
import { tempDir } from './helpers/db.ts'
import { runAdmin, spawnServer } from './helpers/process.ts'
import { answerConsent, callTool, consent, mcpPost, pkce, tokenRequest } from './helpers/agents.ts'

const PROBE = fileURLToPath(new URL('./helpers/outbound-probe.mjs', import.meta.url))

/** Runs every operation and admin command against a real server process; returns all output and secrets. */
/** What `exercise` does with agents; returns the secrets that must not be logged and the ids that must. */
async function agentExercise(
  base: string,
  admin: (...args: string[]) => Promise<{ stdout: string; stderr: string }>,
  keep: (r: { stdout: string; stderr: string }) => void,
) {
  const bearerCreated = await admin('agent', 'create', 'sam', '--name', 'Codex')
  const bearer = /bearer key:\s+(\S+)/.exec(bearerCreated.stdout)![1]!
  const bearerId = bearer.split('.')[0]!
  const oauthCreated = await admin('agent', 'create', 'sam', '--name', 'ChatGPT', '--chatgpt')
  const client = { id: /client id:\s+(\S+)/.exec(oauthCreated.stdout)![1]!, secret: /client secret:\s+(\S+)/.exec(oauthCreated.stdout)![1]! }
  keep(await admin('agent', 'list'))
  const title = 'agent-title-0c4f2e'
  const body = 'agent-body-' + 'z'.repeat(3000) + '-7a1b'
  const sent = await callTool(base, bearer, 'hand_off', { title, body, clientId: 'agent-client-id-31d9' })
  const handoffId = sent.structuredContent.id as string
  await callTool(base, bearer, 'get_handoff', { id: handoffId })
  await callTool(base, bearer, 'list_handoffs')
  // OAuth: consent, code, tokens, a refresh, and every tool with the access token.
  const { verifier, challenge } = pkce()
  const page = await consent(base, {
    response_type: 'code', client_id: client.id, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
    code_challenge: challenge, code_challenge_method: 'S256', state: 'state-5d1e',
  })
  const code = (await answerConsent(base, page.token!, 'allow')).location!.searchParams.get('code')!
  const tokens = (await tokenRequest(base, client, { grant_type: 'authorization_code', code, redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect', code_verifier: verifier })).json
  const refreshed = (await tokenRequest(base, client, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token }, true)).json
  const oauthSent = await callTool(base, refreshed.access_token, 'hand_off', { title, body: body + '2' })
  await callTool(base, refreshed.access_token, 'get_handoff', { id: oauthSent.structuredContent.id })
  await callTool(base, refreshed.access_token, 'list_handoffs')
  // The SDK's error paths, and text an attacker controls.
  const auth = { authorization: `Bearer ${bearer}` }
  await mcpPost(base, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"hand_off","arguments":{"title":"malformed-json-8e2c"', auth)
  await mcpPost(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'no-such-tool-4f1a', arguments: {} } }, auth)
  await mcpPost(base, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'hand_off', arguments: { title: 7, body: 'wrong-type-6b3e' } } }, auth)
  await mcpPost(base, JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list', params: { pad: 'oversized-body-2c7d' + 'x'.repeat(300 * 1024) } }), auth)
  await mcpPost(base, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, { authorization: 'Bearer evil-id-9f8e<script>.secret-attempt-1a2b' })
  await mcpPost(base, { jsonrpc: '2.0', id: 6, method: 'tools/list' }, { ...auth, origin: 'not a url 77a1' })
  const longOrigin = `https://${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example`
  await mcpPost(base, { jsonrpc: '2.0', id: 7, method: 'tools/list' }, { ...auth, origin: longOrigin })
  await tokenRequest(base, { id: 'client-id-text-3e9d', secret: 'x' }, { grant_type: 'refresh_token', refresh_token: 'y' })
  keep(await admin('agent', 'revoke', bearerId))
  return {
    bearerId,
    clientId: client.id,
    handoffId,
    longOrigin,
    secrets: [
      bearer.split('.')[1]!, client.secret, code, tokens.access_token, tokens.refresh_token, refreshed.access_token, refreshed.refresh_token,
      page.token!, title, 'agent-body-', 'agent-client-id-31d9', 'malformed-json-8e2c', 'no-such-tool-4f1a', 'wrong-type-6b3e',
      'oversized-body-2c7d', 'evil-id-9f8e', 'secret-attempt-1a2b', 'not a url 77a1', 'client-id-text-3e9d',
    ],
  }
}

async function exercise(t: Parameters<typeof tempDir>[0], extraEnv: Record<string, string> = {}) {
  const dir = tempDir(t)
  const env = { DATA_DIR: dir, PUBLIC_URL: 'wss://team.example.com', RELAY: 'on', AGENTS: 'on', ...extraEnv }
  const server = await spawnServer(env)
  t.after(() => server.child.kill('SIGKILL'))
  const url = `ws://127.0.0.1:${server.port}/connect`
  const cliOutput: string[] = []
  const admin = async (...args: string[]) => {
    const result = await runAdmin(args, env)
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
    return result
  }
  const keep = (r: { stdout: string; stderr: string }) => cliOutput.push(r.stdout, r.stderr)

  keep(await admin('team', 'name', 'Billing crew'))
  const created = await admin('invite', 'create')
  const [link, ...afterLink] = created.stdout.split('\n')
  cliOutput.push(afterLink.join('\n'), created.stderr)
  const code = new URL(link!).searchParams.get('c')!
  keep(await admin('invite', 'list'))

  const inspecting = await TestClient.open(url)
  assert.equal((await inspecting.request('invite.inspect', { protocol: [1], code })).ok, true)
  inspecting.close()

  const joining = await TestClient.open(url)
  const joined = await joining.request('join', { protocol: [1], code, handle: 'sam', displayName: 'Sam', deviceName: 'home desktop' })
  assert.equal(joined.ok, true)
  const { deviceId, deviceSecret } = joined.r
  joining.close()

  const helloing = await TestClient.open(url)
  assert.equal((await helloing.request('hello', { protocol: [1], deviceId, deviceSecret })).ok, true)
  assert.equal((await helloing.request('device.rename', { name: 'desk' })).ok, true)

  // Sam's phone reaches the desktop through a tunnel that carries a marker each way, then the grant is revoked.
  const granted = (await helloing.request('relay.grant', { name: 'Pixel 8' })).r
  const relayUrl = url.replace(/\/connect$/, '/relay')
  const phone = await RelayClient.open(relayUrl)
  const opening = phone.request('relay.open', { protocol: [1], grant: granted.grant.id, secret: granted.secret })
  const relayIncoming = await helloing.nextEvent('relay.incoming')
  const desktopLeg = await RelayClient.open(relayUrl)
  const accepted = await desktopLeg.request('relay.accept', { protocol: [1], deviceId, deviceSecret, tunnel: relayIncoming.d.tunnel })
  assert.equal(accepted.ok, true)
  assert.equal((await opening).ok, true)
  const relayMarker = 'relayed-marker-5e7d0b'
  phone.ws.send(Buffer.from(relayMarker))
  desktopLeg.ws.send(Buffer.from(relayMarker))
  await desktopLeg.until(relayMarker.length)
  await phone.until(relayMarker.length)
  const listed = await admin('member', 'list')
  keep(listed)
  assert.match(listed.stdout, new RegExp(`relay grant ${granted.grant.id}  "Pixel 8"  created \\S+  last used \\d{4}-`))
  assert.deepEqual((await helloing.request('relay.revoke', { id: granted.grant.id })).r, { revoked: true })
  assert.equal((await phone.closed).code, 4004)
  assert.equal((await desktopLeg.closed).code, 4010)

  // A second member hands work to sam; sam's connected device receives and acknowledges it.
  const kimInvite = await admin('invite', 'create')
  cliOutput.push(kimInvite.stdout.split('\n').slice(1).join('\n'))
  const kim = await TestClient.open(url)
  const kimJoined = await kim.request('join', {
    protocol: [1], code: new URL(kimInvite.stdout.split('\n')[0]!).searchParams.get('c'), handle: 'kim', displayName: 'Kim', deviceName: 'k',
  })
  assert.equal(kimJoined.ok, true)
  assert.equal((await kim.request('team.members')).r.members.length, 2)
  const handoffText = { title: 'secret-title-7f3a9c', body: 'secret-body-' + 'q'.repeat(5000) + '-e1d2' }
  const sent = await kim.request('handoff.send', { clientId: 'h1', to: 'sam', payload: { enc: 'none', ...handoffText } })
  assert.equal(sent.ok, true)
  const incoming = await helloing.nextEvent('handoff.incoming')
  assert.deepEqual((await helloing.request('handoff.received', { id: incoming.d.id })).r, {})
  // Kim follows the statuses; Sam takes the first and finishes it, and declines a second with a reason.
  assert.equal((await kim.request('handoff.sync', { after: 0 })).ok, true)
  const reason = 'secret-reason-4b8d21'
  const report = 'secret-report-' + 'r'.repeat(3000) + '-9c0e'
  assert.deepEqual((await helloing.request('handoff.update', { id: incoming.d.id, status: 'taken' })).r, { status: 'taken' })
  const done = await helloing.request('handoff.update', { id: incoming.d.id, status: 'done', payload: { enc: 'none', text: report } })
  assert.deepEqual(done.r, { status: 'done' })
  const declinedSend = await kim.request('handoff.send', { clientId: 'h2', to: 'sam', payload: { enc: 'none', title: 't2', body: 'b2' } })
  const offered = await helloing.nextEvent('handoff.incoming')
  assert.deepEqual((await helloing.request('handoff.received', { id: offered.d.id })).r, {})
  const declined = await helloing.request('handoff.update', { id: offered.d.id, status: 'declined', payload: { enc: 'none', text: reason } })
  assert.deepEqual(declined.r, { status: 'declined' })
  for (;;) {
    const e = await kim.nextEvent('handoff.status')
    if (e.d.id === declinedSend.r.handoff.id && e.d.status === 'declined') break
  }
  kim.close()

  const second = await admin('invite', 'create', '--member', 'sam')
  cliOutput.push(second.stdout.split('\n').slice(1).join('\n'), second.stderr)
  const secondCode = new URL(second.stdout.split('\n')[0]!).searchParams.get('c')!
  keep(await admin('member', 'list'))
  keep(await admin('member', 'rename', 'sam', 'Sam W.'))
  const laptop = await TestClient.open(url)
  const laptopJoin = await laptop.request('join', { protocol: [1], code: secondCode, deviceName: 'laptop' })
  assert.equal(laptopJoin.ok, true)
  keep(await admin('device', 'revoke', laptopJoin.r.deviceId))
  assert.equal((await laptop.closed).code, 4004)

  // Sam's agents (agent-access): a bearer key and an OAuth client, every tool, an OAuth flow and a refresh, and the
  // error paths whose text an attacker controls.
  const agents = await agentExercise(`http://127.0.0.1:${server.port}`, admin, keep)

  const left = await helloing.request('device.leave')
  assert.deepEqual(left.r, { memberRemoved: true })
  await helloing.closed

  const third = await admin('invite', 'create')
  const thirdId = /invite (i_[0-9a-f]{32})/.exec(third.stdout)![1]!
  keep(await admin('invite', 'cancel', thirdId))
  const fourth = await admin('invite', 'create')
  cliOutput.push(fourth.stdout.split('\n').slice(1).join('\n'))
  const joining2 = await TestClient.open(url)
  await joining2.request('join', { protocol: [1], code: new URL(fourth.stdout.split('\n')[0]!).searchParams.get('c'), handle: 'alex', displayName: 'Alex', deviceName: 'd' })
  joining2.close()
  keep(await admin('member', 'remove', 'alex'))

  server.child.kill('SIGTERM')
  await server.exited
  return {
    serverOutput: server.output(),
    cliOutput: cliOutput.join('\n'),
    secrets: [code, code.toLowerCase(), secondCode, deviceSecret, laptopJoin.r.deviceSecret, kimJoined.r.deviceSecret,
      handoffText.title, 'secret-body-', reason, 'secret-report-', granted.secret, relayMarker, ...agents.secrets],
    agents,
    handoffId: sent.r.handoff.id as string,
    grantId: granted.grant.id as string,
    tunnelId: relayIncoming.d.tunnel as string,
    declinedId: declinedSend.r.handoff.id as string,
  }
}

test('secrets stay out of the server log and the CLI output; joins are logged by name', async (t) => {
  const { serverOutput, cliOutput, secrets, handoffId, declinedId, grantId, tunnelId, agents } = await exercise(t)
  for (const secret of secrets) {
    assert.equal(serverOutput.includes(secret), false, 'server log contains a secret')
    assert.equal(cliOutput.includes(secret), false, 'CLI output contains a secret')
  }
  assert.match(serverOutput, new RegExp(`handoff ${handoffId} from member m_[0-9a-f]{32} to sam stored`))
  assert.match(serverOutput, new RegExp(`handoff ${handoffId} offered to device d_[0-9a-f]{32}`))
  assert.match(serverOutput, new RegExp(`handoff ${handoffId} delivered to device d_[0-9a-f]{32}`))
  assert.match(serverOutput, new RegExp(`handoff ${handoffId} done by device d_[0-9a-f]{32} \\(report 1\\)`))
  assert.match(serverOutput, new RegExp(`handoff ${declinedId} declined by device d_[0-9a-f]{32} \\(with a reason\\)`))
  assert.match(serverOutput, new RegExp(`tunnel ${tunnelId} opened: device d_[0-9a-f]{32}, grant ${grantId}`))
  assert.match(serverOutput, new RegExp(`tunnel ${tunnelId} closed after \\d+ s: 21 bytes to the desktop, 21 bytes to the phone \\(grant revoked\\)`))
  assert.match(serverOutput, /relaying phones: at most 32 tunnels, 512 KiB\/s per tunnel and direction/)
  assert.match(serverOutput, /joined: member sam \(m_[0-9a-f]{32}\), device "home desktop" \(d_[0-9a-f]{32}\)/)
  // Agents: the key id, the tool and the handoff id are logged; text an attacker controls is not.
  assert.ok(serverOutput.includes(`mcp: agent key ${agents.bearerId} called hand_off: handoff ${agents.handoffId}`))
  assert.ok(serverOutput.includes(`mcp: agent key ${agents.bearerId} called get_handoff: handoff ${agents.handoffId}`))
  assert.ok(serverOutput.includes(`mcp: agent key ${agents.bearerId} called list_handoffs`))
  assert.ok(serverOutput.includes(`oauth: tokens issued for agent key ${agents.clientId} (refresh_token)`))
  assert.ok(serverOutput.includes('mcp: refused an invalid credential\n'))
  assert.ok(serverOutput.includes('mcp: refused a request from origin invalid origin'))
  assert.ok(serverOutput.includes(`mcp: refused a request from origin ${agents.longOrigin.slice(0, 200)}\n`))
  assert.equal(serverOutput.includes(agents.longOrigin), false)
  assert.ok(serverOutput.includes('oauth: token request refused: an unknown client failed client authentication'))
})

test('neither the server nor the CLI opens an outbound socket or makes a DNS lookup', async (t) => {
  const logFile = join(tempDir(t), 'outbound.log')
  writeFileSync(logFile, '')
  await exercise(t, { NODE_OPTIONS: `--import=${PROBE}`, OUTBOUND_LOG: logFile })
  const lines = readFileSync(logFile, 'utf8').trim().split('\n')
  const loaded = lines.filter((l) => l.endsWith('probe loaded'))
  assert.ok(loaded.length >= 10, `probe loaded in ${loaded.length} processes`)
  assert.deepEqual(lines.filter((l) => !l.endsWith('probe loaded')), [])
})

test('the outbound probe records lookups and sockets', async (t) => {
  const logFile = join(tempDir(t), 'outbound.log')
  writeFileSync(logFile, '')
  const { spawnSync } = await import('node:child_process')
  const script = `const dns = require('node:dns'); const net = require('node:net');
    dns.lookup('localhost', () => { const s = net.connect(9, '127.0.0.1'); s.on('error', () => {}); setTimeout(() => process.exit(0), 50) })`
  spawnSync(process.execPath, [`--import=${PROBE}`, '-e', script], { env: { ...process.env, OUTBOUND_LOG: logFile } })
  const log = readFileSync(logFile, 'utf8')
  assert.match(log, /dns\.lookup\(localhost\)/)
  assert.match(log, /net\.client\.socket/)
  assert.match(log, /net\.connect 127\.0\.0\.1:9/)
})

test('a primary with two linked secondaries opens no socket; each secondary connects only to its primary (server-failover)', async (t) => {
  const { makeSelfSigned } = await import('./helpers/certs.ts')
  const { freePort } = await import('./helpers/process.ts')
  const { loadTls } = await import('../src/tls.ts')
  const { mkdirSync } = await import('node:fs')
  const root = tempDir(t)
  const logFile = join(root, 'outbound.log')
  writeFileSync(logFile, '')
  const nodes = await Promise.all(['primary', 'secondary1', 'secondary2'].map(async (name) => {
    const dir = join(root, name)
    mkdirSync(join(dir, 'data'), { recursive: true })
    const cert = makeSelfSigned(dir)
    return { name, dir, cert, port: await freePort(), fp: loadTls(cert).fingerprint }
  }))
  const [p, s1, s2] = nodes as [(typeof nodes)[number], (typeof nodes)[number], (typeof nodes)[number]]
  const url = (n: typeof p) => `wss://127.0.0.1:${n.port}`
  const base = (n: typeof p) => ({
    DATA_DIR: join(n.dir, 'data'), PUBLIC_URL: url(n), TLS_CERT: n.cert.certPath, TLS_KEY: n.cert.keyPath,
    NODE_OPTIONS: `--import=${PROBE}`, OUTBOUND_LOG: logFile, AGENTS: 'on',
  })
  const secrets = ['first-'.padEnd(32, '1'), 'second-'.padEnd(32, '2')]
  const primaryEnv = {
    ...base(p), PEER_ROLE: 'primary',
    PEER_1_URL: url(s1), PEER_1_FP: s1.fp, PEER_1_SECRET: secrets[0]!,
    PEER_2_URL: url(s2), PEER_2_FP: s2.fp, PEER_2_SECRET: secrets[1]!,
  }
  const primary = await spawnServer(primaryEnv, [], p.port)
  t.after(() => primary.child.kill('SIGKILL'))
  const secondaries = []
  for (const [i, n] of [s1, s2].entries()) {
    const child = await spawnServer({ ...base(n), PEER_ROLE: 'secondary', PEER_URL: url(p), PEER_FP: p.fp, PEER_SECRET: secrets[i]! }, [], n.port)
    t.after(() => child.child.kill('SIGKILL'))
    secondaries.push(child)
  }
  const deadline = Date.now() + 30_000
  while ((primary.output().match(/linked for the first time;/g) ?? []).length < 2) {
    if (Date.now() > deadline) throw new Error(`the secondaries did not link:\n${primary.output()}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  // Agents on the primary: an OAuth authorization, a token exchange and every tool (agent-access).
  const created = await runAdmin(['invite', 'create'], primaryEnv)
  const joining = await TestClient.open(`${url(p)}/connect`, { rejectUnauthorized: false })
  const joined = await joining.request('join', { protocol: [1], code: new URL(created.stdout.split('\n')[0]!).searchParams.get('c'), handle: 'sam', displayName: 'Sam', deviceName: 'desk' })
  assert.equal(joined.ok, true)
  joining.close()
  const admin = async (...args: string[]) => {
    const result = await runAdmin(args, primaryEnv)
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
    return result
  }
  const previous = process.env.NODE_TLS_REJECT_UNAUTHORIZED
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  try {
    await agentExercise(`https://127.0.0.1:${p.port}`, admin, () => {})
  } finally {
    if (previous === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = previous
  }
  assert.match(primary.output(), /mcp: agent key a_[0-9a-f]{32} called hand_off: handoff h_/)
  const lines = readFileSync(logFile, 'utf8').trim().split('\n').filter((l) => !l.endsWith('probe loaded'))
  const byPid = (pid: number | undefined) => lines.filter((l) => l.startsWith(`${pid} `)).map((l) => l.slice(String(pid).length + 1))
  assert.deepEqual(byPid(primary.child.pid), [])
  for (const s of secondaries) {
    const own = byPid(s.child.pid)
    assert.ok(own.length > 0, 'the secondary dialed')
    for (const line of own) assert.ok(line === 'net.client.socket' || line === `net.connect 127.0.0.1:${p.port}`, line)
  }
})

test('peer links keep secrets out of every server log; device ids appear (server-failover)', async (t) => {
  const { createHash } = await import('node:crypto')
  const { makeTeam, until } = await import('./helpers/peers.ts')
  const { createInvite, join: joinTeam, revokeDevice } = await import('../src/team.ts')
  const team = await makeTeam(t, 2)
  const nodes = [team.primary, ...team.secondaries]
  for (const node of nodes) await team.start(node)
  const hub = team.primary.server!.peers as unknown as { linked(n: number): boolean }
  await until(() => hub.linked(1) && hub.linked(2), 10_000, 'both links')
  await until(() => team.primary.logs.filter((l) => l.includes('linked for the first time;')).length === 2, 10_000, 'both first links')
  const { TestClient } = await import('./helpers/client.ts')
  const joining = await TestClient.open(team.primary.connectUrl, { rejectUnauthorized: false })
  const joined = await joining.request('join', { protocol: [1], code: createInvite(team.primary.db!, {}, Date.now).code, handle: 'kim', displayName: 'Kim', deviceName: 'desk' })
  joining.close()
  const kim = { device: { id: joined.r.deviceId as string }, deviceSecret: joined.r.deviceSecret as string }
  void joinTeam
  const known = (node: (typeof nodes)[number]) => node.db!.prepare('SELECT 1 FROM devices WHERE id = ?').get(kim.device.id) !== undefined
  await until(() => team.secondaries.every(known), 10_000, 'the device everywhere')
  revokeDevice(team.primary.db!, kim.device.id, Date.now)
  const gone = (node: (typeof nodes)[number]) => (node.db!.prepare('SELECT revoked_at FROM devices WHERE id = ?').get(kim.device.id) as { revoked_at: number | null }).revoked_at !== null
  await until(() => team.secondaries.every(gone), 10_000, 'the revocation everywhere')
  const output = nodes.map((n) => n.logs.join('\n')).join('\n')
  const hash = createHash('sha256').update(kim.deviceSecret).digest('hex')
  for (const secret of [...team.secondaries.map((s) => s.secret), kim.deviceSecret, hash]) {
    assert.equal(output.includes(secret), false, 'a server log contains a secret')
  }
  assert.ok(output.includes(kim.device.id))
})
