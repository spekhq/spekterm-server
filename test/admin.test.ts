import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDataDir } from '../src/db.ts'
import { loadTls } from '../src/tls.ts'
import { identityOf, inspectInvite, join as joinTeam, listInvites, listMembers } from '../src/team.ts'
import { ProtocolError } from '../src/errors.ts'
import { makeCaIssued, makeSelfSigned } from './helpers/certs.ts'
import { tempDir } from './helpers/db.ts'
import { runAdmin, spawnServer } from './helpers/process.ts'
import { seedMember } from './helpers/server.ts'
import { TestClient } from './helpers/client.ts'

const PUBLIC_URL = 'wss://team.example.com'

function linkOf(stdout: string): URL {
  const line = stdout.split('\n').find((l) => l.startsWith('spekterm://join?'))
  assert.ok(line, `no link in:\n${stdout}`)
  return new URL(line)
}

function setup(t: Parameters<typeof tempDir>[0]) {
  const dir = tempDir(t)
  const env = { DATA_DIR: dir, PUBLIC_URL }
  const db = () => {
    const handle = openDataDir(dir)
    t.after(() => {
      if (handle.isOpen) handle.close()
    })
    return handle
  }
  return { dir, env, db }
}

test('unknown command and unknown member exit non-zero with a message', async (t) => {
  const { env } = setup(t)
  const unknown = await runAdmin(['frobnicate'], env)
  assert.notEqual(unknown.status, 0)
  assert.match(unknown.stderr, /unknown command/)
  const nobody = await runAdmin(['member', 'remove', 'nobody'], env)
  assert.notEqual(nobody.status, 0)
  assert.match(nobody.stderr, /no member "nobody"/)
  assert.equal(nobody.stderr.trim().split('\n').length, 1)
})

test('team name shows and sets the name', async (t) => {
  const { env, db } = setup(t)
  assert.equal((await runAdmin(['team', 'name'], env)).stdout.trim(), 'Team')
  const set = await runAdmin(['team', 'name', 'Billing crew'], env)
  assert.equal(set.status, 0)
  const cred = seedMember(db())
  assert.equal(identityOf(db(), cred.device.id)!.team.name, 'Billing crew')
  const bad = await runAdmin(['team', 'name', 'x'.repeat(65)], env)
  assert.notEqual(bad.status, 0)
})

test('invite create prints a join link with the public address and a 7-day expiry', async (t) => {
  const { env, db } = setup(t)
  const before = Date.now()
  const result = await runAdmin(['invite', 'create'], env)
  assert.equal(result.status, 0, result.stderr)
  const link = linkOf(result.stdout)
  assert.equal(link.protocol, 'spekterm:')
  assert.equal(link.host, 'join')
  assert.equal(link.searchParams.get('v'), '1')
  assert.equal(link.searchParams.get('s'), PUBLIC_URL)
  assert.match(link.searchParams.get('c')!, /^[A-Z2-7]{26}$/)
  assert.equal(link.searchParams.has('fp'), false)
  const inspected = inspectInvite(db(), link.searchParams.get('c'), Date.now)
  assert.equal(inspected.kind, 'member')
  assert.ok(Math.abs(inspected.expiresAt - before - 7 * 24 * 3600_000) < 60_000)
  assert.match(result.stdout, /expires 20\d\d-/)
})

test('invite create --member and --expires', async (t) => {
  const { env, db } = setup(t)
  seedMember(db(), 'sam')
  const result = await runAdmin(['invite', 'create', '--member', 'sam', '--expires', '12h'], env)
  assert.equal(result.status, 0, result.stderr)
  const inspected = inspectInvite(db(), linkOf(result.stdout).searchParams.get('c'), Date.now)
  assert.equal(inspected.kind, 'device')
  assert.equal(inspected.member?.handle, 'sam')
  assert.ok(Math.abs(inspected.expiresAt - Date.now() - 12 * 3600_000) < 60_000)
  assert.notEqual((await runAdmin(['invite', 'create', '--expires', '30m'], env)).status, 0)
  assert.notEqual((await runAdmin(['invite', 'create', '--expires', '31d'], env)).status, 0)
  assert.notEqual((await runAdmin(['invite', 'create', '--member', 'nobody'], env)).status, 0)
})

test('invite create refuses without a public address and creates nothing', async (t) => {
  const { dir, db } = setup(t)
  const result = await runAdmin(['invite', 'create'], { DATA_DIR: dir, PUBLIC_URL: '' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /PUBLIC_URL/)
  assert.equal(listInvites(db(), Date.now).length, 0)
})

test('a self-signed certificate puts its fingerprint in the link', async (t) => {
  const { env, dir } = setup(t)
  const cert = makeSelfSigned(dir)
  const result = await runAdmin(['invite', 'create'], { ...env, TLS_CERT: cert.certPath, TLS_KEY: cert.keyPath })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(linkOf(result.stdout).searchParams.get('fp'), loadTls(cert).fingerprint)
})

test('a certificate from an authority is not pinned unless --pin', async (t) => {
  const { env, dir } = setup(t)
  const cert = makeCaIssued(dir)
  const tlsEnv = { ...env, TLS_CERT: cert.certPath, TLS_KEY: cert.keyPath }
  const plain = await runAdmin(['invite', 'create'], tlsEnv)
  assert.equal(linkOf(plain.stdout).searchParams.has('fp'), false)
  const pinned = await runAdmin(['invite', 'create', '--pin'], tlsEnv)
  assert.equal(linkOf(pinned.stdout).searchParams.get('fp'), loadTls(cert).fingerprint)
  const noTls = await runAdmin(['invite', 'create', '--pin'], env)
  assert.notEqual(noTls.status, 0)
  assert.match(noTls.stderr, /--pin needs the server to serve TLS itself/)
})

test('invite list never shows codes; invite cancel makes an invite unredeemable', async (t) => {
  const { env, db } = setup(t)
  const created = await runAdmin(['invite', 'create'], env)
  const code = linkOf(created.stdout).searchParams.get('c')!
  const listed = await runAdmin(['invite', 'list'], env)
  assert.equal(listed.status, 0)
  assert.match(listed.stdout, /new member/)
  assert.equal(listed.stdout.includes(code), false)
  const id = /^(i_[0-9a-f]{32})/m.exec(listed.stdout)![1]!
  assert.equal((await runAdmin(['invite', 'cancel', id], env)).status, 0)
  assert.throws(
    () => joinTeam(db(), { code, handle: 'sam', displayName: 'Sam', deviceName: 'd' }, Date.now),
    (e: unknown) => e instanceof ProtocolError && e.code === 'INVITE_UNKNOWN',
  )
  assert.match((await runAdmin(['invite', 'list'], env)).stdout, /no open invites/)
})

test('member list shows members with their devices and last-seen times', async (t) => {
  const { env, db } = setup(t)
  const sam = seedMember(db(), 'sam', 'home desktop')
  const invite = (await runAdmin(['invite', 'create', '--member', 'sam'], env)).stdout
  joinTeam(db(), { code: linkOf(invite).searchParams.get('c'), deviceName: 'work laptop' }, Date.now)
  const listed = await runAdmin(['member', 'list'], env)
  assert.equal(listed.status, 0)
  assert.match(listed.stdout, /^sam {2}"SAM" {2}m_/m)
  assert.match(listed.stdout, new RegExp(`${sam.device.id} {2}"home desktop" {2}joined \\S+ {2}last seen 20`))
  assert.match(listed.stdout, /"work laptop"/)
})

test('member rename keeps the id and handle', async (t) => {
  const { env, db } = setup(t)
  const sam = seedMember(db(), 'sam')
  const result = await runAdmin(['member', 'rename', 'sam', 'Sam W.'], env)
  assert.equal(result.status, 0, result.stderr)
  const identity = identityOf(db(), sam.device.id)!
  assert.deepEqual([identity.member.id, identity.member.handle, identity.member.displayName], [sam.member.id, 'sam', 'Sam W.'])
})

test('device revoke takes an id copied from member list', async (t) => {
  const { env, db } = setup(t)
  const sam = seedMember(db(), 'sam')
  const listed = (await runAdmin(['member', 'list'], env)).stdout
  const id = /(d_[0-9a-f]{32})/.exec(listed)![1]!
  assert.equal(id, sam.device.id)
  assert.equal((await runAdmin(['device', 'revoke', id], env)).status, 0)
  assert.deepEqual(listMembers(db())[0]!.devices, [])
  assert.notEqual((await runAdmin(['device', 'revoke', id], env)).status, 0)
})

test('with the server running: a new invite is redeemable at once, and member remove closes connections', async (t) => {
  const { env, dir } = setup(t)
  const server = await spawnServer({ DATA_DIR: dir })
  t.after(() => server.child.kill('SIGKILL'))
  const url = `ws://127.0.0.1:${server.port}/connect`
  const created = await runAdmin(['invite', 'create'], env)
  const client = await TestClient.open(url)
  const joined = await client.request('join', {
    protocol: [1],
    code: linkOf(created.stdout).searchParams.get('c'),
    handle: 'sam',
    displayName: 'Sam',
    deviceName: 'desk',
  })
  assert.equal(joined.ok, true, JSON.stringify(joined.e))
  const started = Date.now()
  assert.equal((await runAdmin(['member', 'remove', 'sam'], env)).status, 0)
  assert.equal((await client.closed).code, 4004)
  assert.ok(Date.now() - started < 10_000)
})

test('member list shows a desktop\'s relay grants, never their secrets', async (t) => {
  const { env, db } = setup(t)
  const handle = db()
  const sam = seedMember(handle, 'sam', 'home desktop')
  const { createGrant, touchGrant } = await import('../src/relay.ts')
  const yesterday = Date.UTC(2026, 10, 5, 9, 0, 0)
  const { grant, secret } = createGrant(handle, sam.device.id, 'Pixel 8', () => yesterday - 3_600_000)
  touchGrant(handle, grant.id, () => yesterday)
  handle.close()
  const listed = await runAdmin(['member', 'list'], env)
  assert.equal(listed.status, 0, listed.stderr)
  assert.match(
    listed.stdout,
    new RegExp(`${sam.device.id}  "home desktop"[^\\n]*\\n        relay grant ${grant.id}  "Pixel 8"  created 2026-11-05T08:00:00.000Z  last used 2026-11-05T09:00:00.000Z`),
  )
  assert.equal(listed.stdout.includes(secret), false)
})

// --- more than one server (server-failover) -------------------------------------------------------------

async function adminRun(args: string[], env: Record<string, string>, now = Date.now) {
  const { run } = await import('../src/admin.ts')
  const out: string[] = []
  const err: string[] = []
  const status = run(args, env, { out: (l) => out.push(l), err: (l) => err.push(l) }, now)
  return { status, stdout: out.join('\n'), stderr: err.join('\n') }
}

const S1 = 'one-'.padEnd(32, '1')
const S2 = 'two-'.padEnd(32, '2')

function primaryEnv(dir: string) {
  return {
    DATA_DIR: dir, PUBLIC_URL: 'wss://a.example', PEER_ROLE: 'primary',
    PEER_1_URL: 'wss://b.example', PEER_1_SECRET: S1, PEER_2_URL: 'wss://c.example', PEER_2_SECRET: S2,
  }
}

function secondaryEnv(dir: string) {
  return { DATA_DIR: dir, PUBLIC_URL: 'wss://b.example', PEER_ROLE: 'secondary', PEER_URL: 'wss://a.example', PEER_SECRET: S1 }
}

function recordExchange(dir: string, address: string, at: number, linked = 1) {
  const db = openDataDir(dir)
  db.prepare('INSERT INTO peer_links (address, linked, last_exchange_at) VALUES (?, ?, ?) ON CONFLICT (address) DO UPDATE SET linked = excluded.linked, last_exchange_at = excluded.last_exchange_at').run(address, linked, at)
  db.close()
}

test('peer status without peers', async (t) => {
  const { env } = setup(t)
  const result = await adminRun(['peer', 'status'], env)
  assert.equal(result.status, 0)
  assert.match(result.stdout, /no peers/)
})

test('peer status on a linked secondary shows the primary, the team, the last exchange and the pending handoffs', async (t) => {
  const { dir } = setup(t)
  const at = Date.UTC(2026, 10, 30, 10, 0, 0)
  const db = openDataDir(dir)
  db.prepare("UPDATE team SET linked = 1, team_id = 'team_0123456789abcdef0123456789abcdef'").run()
  db.close()
  recordExchange(dir, 'wss://a.example', at)
  const result = await adminRun(['peer', 'status'], secondaryEnv(dir), () => at + 20_000)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /role secondary; team team_0123456789abcdef0123456789abcdef/)
  assert.match(result.stdout, /primary wss:\/\/a\.example: linked/)
  assert.match(result.stdout, /last exchange 2026-11-30T10:00:00\.000Z/)
  assert.match(result.stdout, /0 handoff\(s\) pending on this server/)
  assert.equal(result.stdout.includes(S1), false)
})

test('peer status on a primary: one secondary linked, one never heard from', async (t) => {
  const { dir } = setup(t)
  const at = Date.UTC(2026, 10, 30, 10, 0, 0)
  recordExchange(dir, 'wss://b.example', at)
  const result = await adminRun(['peer', 'status'], primaryEnv(dir), () => at + 60_000)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /secondary 1 wss:\/\/b\.example: linked\n    last exchange 2026-11-30T10:00:00\.000Z/)
  assert.match(result.stdout, /secondary 2 wss:\/\/c\.example: not linked\n    last exchange none/)
  for (const secret of [S1, S2]) assert.equal(result.stdout.includes(secret), false)
})

test('peer secret prints a new 43-character base64url secret each time', async () => {
  const a = await adminRun(['peer', 'secret'], {})
  const b = await adminRun(['peer', 'secret'], {})
  assert.match(a.stdout, /^[A-Za-z0-9_-]{43}$/)
  assert.match(b.stdout, /^[A-Za-z0-9_-]{43}$/)
  assert.notEqual(a.stdout, b.stdout)
})

test('invite create is refused on a secondary', async (t) => {
  const { dir } = setup(t)
  const result = await adminRun(['invite', 'create'], secondaryEnv(dir))
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /invites are created on the primary/)
  const db = openDataDir(dir)
  assert.equal((db.prepare('SELECT count(*) AS n FROM invites').get() as { n: number }).n, 0)
  db.close()
})

test('a revocation while a secondary cannot be reached names it; with every link fresh there is no note', async (t) => {
  const { dir, db } = setup(t)
  const sam = seedMember(db(), 'sam')
  const kim = seedMember(db(), 'kim')
  const now = Date.now()
  recordExchange(dir, 'wss://b.example', now - 1_000)
  recordExchange(dir, 'wss://c.example', now - 60 * 60 * 1000)
  const stale = await adminRun(['device', 'revoke', sam.device.id], primaryEnv(dir), () => now)
  assert.equal(stale.status, 0, stale.stderr)
  assert.match(stale.stdout, /secondary 2 \(wss:\/\/c\.example\) has not heard of this change yet/)
  assert.match(stale.stdout, /Running the same command there applies it now/)
  assert.equal(stale.stdout.includes('secondary 1'), false)
  recordExchange(dir, 'wss://c.example', now - 10_000)
  const fresh = await adminRun(['device', 'revoke', kim.device.id], primaryEnv(dir), () => now)
  assert.equal(fresh.stdout.includes('note:'), false)
  const rename = await adminRun(['member', 'rename', 'sam', 'Sam W.'], primaryEnv(dir), () => now + 3 * 60 * 1000)
  assert.match(rename.stdout, /note: secondary 1 \(wss:\/\/b\.example\), secondary 2 \(wss:\/\/c\.example\) have not heard/)
})

test('a revocation on a secondary while the primary is down names the primary and the other secondaries', async (t) => {
  const { dir, db } = setup(t)
  const sam = seedMember(db(), 'sam')
  const now = Date.now()
  recordExchange(dir, 'wss://a.example', now - 60 * 60 * 1000)
  const result = await adminRun(['device', 'revoke', sam.device.id], secondaryEnv(dir), () => now)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /the primary \(wss:\/\/a\.example\) has not heard of this change yet/)
  assert.match(result.stdout, /the other secondaries learn of it through the primary/)
  assert.match(result.stdout, /on the primary and on each other secondary applies it now/)
  const removed = await adminRun(['member', 'remove', 'sam'], secondaryEnv(dir), () => now)
  assert.match(removed.stdout, /note:/)
  const named = await adminRun(['team', 'name', 'Crew'], secondaryEnv(dir), () => now)
  assert.match(named.stdout, /note:/)
})

// ---------------------------------------------------------------------------------------------------------
// Agent keys (`admin-cli` spec, "Agent keys")

test('agent create --chatgpt prints a client id and secret, the addresses and ChatGPT\'s redirect URI', async (t) => {
  const { env, db } = setup(t)
  seedMember(db(), 'sam')
  const result = await runAdmin(['agent', 'create', 'sam', '--name', 'ChatGPT', '--chatgpt'], env)
  assert.equal(result.status, 0, result.stderr)
  const id = /client id:\s+(a_[0-9a-f]{32})/.exec(result.stdout)?.[1]
  assert.ok(id, result.stdout)
  assert.match(result.stdout, /client secret:\s+[A-Za-z0-9_-]{43}\n/)
  assert.match(result.stdout, /MCP address:\s+https:\/\/team\.example\.com\/mcp\n/)
  assert.match(result.stdout, /authorization endpoint:\s+https:\/\/team\.example\.com\/oauth\/authorize\n/)
  assert.match(result.stdout, /token endpoint:\s+https:\/\/team\.example\.com\/oauth\/token\n/)
  assert.match(result.stdout, /redirect URI:\s+https:\/\/chatgpt\.com\/connector_platform_oauth_redirect\n/)
  assert.doesNotMatch(result.stdout, /bearer key:/)
})

test('agent create without --oauth makes a bearer key and prints no OAuth endpoints', async (t) => {
  const { env, db } = setup(t)
  seedMember(db(), 'sam')
  const result = await runAdmin(['agent', 'create', 'sam', '--name', 'Codex'], env)
  assert.equal(result.status, 0, result.stderr)
  const match = /bearer key:\s+(a_[0-9a-f]{32})\.([A-Za-z0-9_-]{43})\n/.exec(result.stdout)
  assert.ok(match, result.stdout)
  assert.match(result.stdout, new RegExp(`id:\\s+${match[1]}\\n`))
  assert.match(result.stdout, new RegExp(`secret:\\s+${match[2]}\\n`))
  assert.match(result.stdout, /MCP address:\s+https:\/\/team\.example\.com\/mcp\n/)
  assert.doesNotMatch(result.stdout, /oauth|redirect URI/i)
})

test('agent create refuses a redirect URI on a bearer key, a disallowed one, an invalid name and an unknown member', async (t) => {
  const { env, db } = setup(t)
  seedMember(db(), 'sam')
  const bearerRedirect = await runAdmin(['agent', 'create', 'sam', '--name', 'X', '--redirect-uri', 'https://example.com/cb'], env)
  assert.notEqual(bearerRedirect.status, 0)
  assert.match(bearerRedirect.stderr, /--redirect-uri needs --oauth or --chatgpt/)
  const plainHttp = await runAdmin(['agent', 'create', 'sam', '--name', 'X', '--oauth', '--redirect-uri', 'http://example.com/cb'], env)
  assert.notEqual(plainHttp.status, 0)
  assert.match(plainHttp.stderr, /must be https, or http on 127\.0\.0\.1/)
  const empty = await runAdmin(['agent', 'create', 'sam', '--name', ''], env)
  assert.notEqual(empty.status, 0)
  assert.match(empty.stderr, /--name/)
  const nobody = await runAdmin(['agent', 'create', 'nobody', '--name', 'Codex'], env)
  assert.notEqual(nobody.status, 0)
  assert.match(nobody.stderr, /no member "nobody"/)
  const noAddress = await runAdmin(['agent', 'create', 'sam', '--name', 'Codex'], { DATA_DIR: env.DATA_DIR })
  assert.notEqual(noAddress.status, 0)
  assert.match(noAddress.stderr, /PUBLIC_URL/)
  assert.equal((await runAdmin(['agent', 'list'], env)).stdout.trim(), 'no agent keys')
})

test('agent list shows keys without their secrets; agent revoke takes an id copied from it', async (t) => {
  const { env, db } = setup(t)
  seedMember(db(), 'sam')
  const created = await runAdmin(
    ['agent', 'create', 'sam', '--name', 'Codex CLI', '--oauth', '--redirect-uri', 'http://127.0.0.1/callback', '--redirect-uri', 'https://example.com/cb'],
    env,
  )
  assert.equal(created.status, 0, created.stderr)
  const secret = /client secret:\s+(\S+)/.exec(created.stdout)![1]!
  const listed = (await runAdmin(['agent', 'list'], env)).stdout
  const id = /(a_[0-9a-f]{32})/.exec(listed)![1]!
  assert.match(listed, new RegExp(`${id}  sam  "Codex CLI"  oauth  created \\S+  last used never`))
  assert.match(listed, /redirect URI http:\/\/127\.0\.0\.1\/callback/)
  assert.match(listed, /redirect URI https:\/\/example\.com\/cb/)
  assert.equal(listed.includes(secret), false)
  assert.equal((await runAdmin(['agent', 'revoke', id], env)).status, 0)
  assert.equal((await runAdmin(['agent', 'list'], env)).stdout.trim(), 'no agent keys')
  const again = await runAdmin(['agent', 'revoke', id], env)
  assert.notEqual(again.status, 0)
  assert.match(again.stderr, /no agent key/)
})
