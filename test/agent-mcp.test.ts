/** The MCP endpoint, bearer keys and the tools (`agent-access`, "The MCP endpoint", "Authenticating", "Handing off", "What an agent sees"). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpsRequest } from 'node:https'
import { createInvite, join as joinTeam } from '../src/team.ts'
import { createAgentKey } from '../src/agents.ts'
import { agentServer, bearerKey, callTool, connectDevice, mcpPost, PUBLIC_URL } from './helpers/agents.ts'
import { makeTeam, until } from './helpers/peers.ts'
import { seedMember, testServer } from './helpers/server.ts'

const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
}

test('a bearer key lists the tools, with hand_off not read-only and the others read-only', async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const answer = await mcpPost(s.base, LIST, { authorization: `Bearer ${key.bearer}` })
  assert.equal(answer.status, 200, answer.text)
  const tools = answer.json.result.tools as Array<{ name: string; annotations?: { readOnlyHint?: boolean }; description: string; inputSchema: any }>
  assert.deepEqual(tools.map((tool) => tool.name), ['hand_off', 'get_handoff', 'list_handoffs'])
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]))
  assert.equal(byName.hand_off!.annotations?.readOnlyHint, false)
  assert.equal(byName.get_handoff!.annotations?.readOnlyHint, true)
  assert.equal(byName.list_handoffs!.annotations?.readOnlyHint, true)
  assert.match(byName.hand_off!.description, /spekterm inbox/)
  assert.match(byName.hand_off!.description, /accept/)
  assert.match(byName.hand_off!.description, /brief for that coding agent/)
  // Types only: limits are the tool's own checks (design D9).
  assert.equal(byName.hand_off!.inputSchema.properties.body.maxLength, undefined)
  assert.notEqual(s.db.prepare('SELECT last_used_at FROM agent_keys').get()!.last_used_at, null)
})

test('a wrong secret is answered 401 with WWW-Authenticate, after at least one second, and logged with the key id', async (t) => {
  const s = await testServer(t, { agents: { publicUrl: PUBLIC_URL } })
  seedMember(s.db, 'sam')
  const key = createAgentKey(s.db, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, Date.now)
  const base = `http://127.0.0.1:${s.server.port}`
  const started = Date.now()
  const answer = await mcpPost(base, LIST, { authorization: `Bearer ${key.id}.wrong` })
  assert.equal(answer.status, 401)
  assert.ok(Date.now() - started >= 1000, `answered after ${Date.now() - started} ms`)
  assert.match(answer.headers.get('www-authenticate') ?? '', /^Bearer resource_metadata="/)
  assert.ok(s.logs.includes(`mcp: refused an invalid credential for agent key ${key.id}`))
})

test('credentials in the query string are ignored', async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const response = await fetch(`${s.base}/mcp?access_token=${encodeURIComponent(key.bearer)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(LIST),
  })
  assert.equal(response.status, 401)
})

test('a foreign origin is answered 403, nothing is called, and the origin is logged', async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'hand_off', arguments: { title: 'T', body: 'B' } } }
  const answer = await mcpPost(s.base, call, { authorization: `Bearer ${key.bearer}`, origin: 'https://evil.example' })
  assert.equal(answer.status, 403)
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM handoffs').get()!.n, 0)
  assert.ok(s.logs.includes('mcp: refused a request from origin https://evil.example'))
  // The server's own origin is allowed.
  assert.equal((await mcpPost(s.base, LIST, { authorization: `Bearer ${key.bearer}`, origin: 'https://team.example.com' })).status, 200)
})

test('subscriptions/listen is answered "method not found" in JSON at once', async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const answer = await mcpPost(
    s.base,
    { jsonrpc: '2.0', id: 7, method: 'subscriptions/listen', params: { notifications: { toolsListChanged: true }, _meta: META } },
    { authorization: `Bearer ${key.bearer}`, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' },
  )
  assert.equal(answer.status, 200)
  assert.equal(answer.headers.get('content-type'), 'application/json')
  assert.equal(answer.json.id, 7)
  assert.equal(answer.json.error.code, -32601)
})

test('hand_off checks its own limits and formats, under its own field names', async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const tooLong = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'x'.repeat(20_001) })
  assert.equal(tooLong.isError, true)
  assert.deepEqual(tooLong.structuredContent, {
    code: 'BAD_PARAMS',
    message: 'body must be at most 20000 UTF-16 code units',
    detail: { field: 'body', limit: 20000 },
  })
  const longTitle = await callTool(s.base, key.bearer, 'hand_off', { title: 'x'.repeat(201), body: 'B' })
  assert.deepEqual(longTitle.structuredContent.detail, { field: 'title', limit: 200 })
  const badClientId = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B', clientId: '-x' })
  assert.equal(badClientId.structuredContent.code, 'BAD_PARAMS')
  assert.equal(badClientId.structuredContent.detail.field, 'clientId')
  const lone = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: '\ud800' })
  assert.equal(lone.structuredContent.detail.field, 'body')
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM handoffs').get()!.n, 0)
})

test('a resend with the same clientId answers the same handoff; a different text is refused', async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const first = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B', clientId: 'fix-42' })
  const second = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B', clientId: 'fix-42' })
  assert.equal(second.structuredContent.id, first.structuredContent.id)
  assert.equal(first.structuredContent.duplicate, false)
  assert.equal(second.structuredContent.duplicate, true)
  const changed = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'other', clientId: 'fix-42' })
  assert.equal(changed.structuredContent.code, 'HANDOFF_ID_REUSED')
  // Another key with the same clientId sends a new handoff.
  const other = bearerKey(s.db, 'sam', 'Grok')
  const fromOther = await callTool(s.base, other.bearer, 'hand_off', { title: 'T', body: 'B', clientId: 'fix-42' })
  assert.notEqual(fromOther.structuredContent.id, first.structuredContent.id)
  // Without a clientId every call is a new handoff.
  const a = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B' })
  const b = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B' })
  assert.notEqual(a.structuredContent.id, b.structuredContent.id)
})

test("an agent cannot see a desktop's handoff by guessing its clientId", async (t) => {
  const s = await agentServer(t)
  seedMember(s.db, 'alex', 'alex desk')
  const key = bearerKey(s.db)
  const desktop = await connectDevice(s.url, s.sam)
  t.after(() => desktop.close())
  const fromDesktop = await desktop.request('handoff.send', { clientId: 'c1', to: 'alex', payload: { enc: 'none', title: 'T', body: 'B' } })
  assert.equal(fromDesktop.ok, true)
  const guessed = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B', clientId: 'c1' })
  assert.equal(guessed.isError, undefined)
  assert.equal(guessed.structuredContent.duplicate, false)
  assert.notEqual(guessed.structuredContent.id, fromDesktop.r.handoff.id)
  const probed = await callTool(s.base, key.bearer, 'get_handoff', { id: fromDesktop.r.handoff.id })
  assert.equal(probed.structuredContent.code, 'HANDOFF_UNKNOWN')
})

test("another key's handoff is unknown, exactly as a missing one", async (t) => {
  const s = await agentServer(t)
  const chatgpt = bearerKey(s.db, 'sam', 'ChatGPT')
  const codex = bearerKey(s.db, 'sam', 'Codex')
  const id = (await callTool(s.base, chatgpt.bearer, 'hand_off', { title: 'T', body: 'B' })).structuredContent.id as string
  const other = await callTool(s.base, codex.bearer, 'get_handoff', { id })
  const missing = await callTool(s.base, codex.bearer, 'get_handoff', { id: 'h_00000000000000000000000000000000' })
  assert.equal(other.isError, true)
  assert.deepEqual(other.structuredContent, missing.structuredContent)
  assert.equal(other.structuredContent.code, 'HANDOFF_UNKNOWN')
  assert.equal((await callTool(s.base, chatgpt.bearer, 'get_handoff', { id })).structuredContent.status, 'pending')
})

test('list_handoffs answers the 20 latest sent through this key, newest first, without titles', async (t) => {
  const s = await agentServer(t, { handoffRatePerHour: 100 })
  const key = bearerKey(s.db)
  const other = bearerKey(s.db, 'sam', 'Other')
  await callTool(s.base, other.bearer, 'hand_off', { title: 'T', body: 'other' })
  const ids: string[] = []
  for (let i = 0; i < 25; i++) ids.push((await callTool(s.base, key.bearer, 'hand_off', { title: `T${i}`, body: `B${i}` })).structuredContent.id)
  const listed = (await callTool(s.base, key.bearer, 'list_handoffs')).structuredContent.handoffs as Array<Record<string, unknown>>
  assert.deepEqual(listed.map((h) => h.id), ids.slice(5).reverse())
  for (const h of listed) assert.deepEqual(Object.keys(h).sort(), ['changedAt', 'id', 'sentAt', 'status'])
})

/** POSTs to a node's `/mcp` over HTTPS with its self-signed certificate. */
function httpsPost(port: number, body: unknown, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      { host: '127.0.0.1', port, path: '/mcp', method: 'POST', rejectUnauthorized: false, headers: { 'content-type': 'application/json', accept: 'application/json', ...headers } },
      (res) => {
        res.resume()
        resolve(res.statusCode!)
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

test('a key from the primary is refused by a secondary of the same team', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [(typeof team.secondaries)[number]]
  await team.start(team.primary, { agents: { publicUrl: team.primary.url, refuseDelayMs: 50 } })
  await team.start(s1, { agents: { publicUrl: s1.url, refuseDelayMs: 50 } })
  const p = team.primary.db!
  const invite = createInvite(p, {}, Date.now)
  const sam = joinTeam(p, { code: invite.code, handle: 'sam', displayName: 'Sam', deviceName: 'desk' }, Date.now)
  await until(() => s1.db!.prepare('SELECT 1 AS ok FROM devices WHERE id = ?').get(sam.device.id) !== undefined, 10_000, 'the secondary to learn of Sam')
  const key = createAgentKey(p, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, Date.now)
  const auth = { authorization: `Bearer ${key.id}.${key.secret}` }
  assert.equal(await httpsPost(team.primary.port, LIST, auth), 200)
  assert.equal(await httpsPost(s1.port, LIST, auth), 401)
})
