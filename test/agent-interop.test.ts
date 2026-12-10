/**
 * Interoperability with the official MCP client over HTTPS, in both protocol eras, with a bearer key and through the
 * whole OAuth flow (`agent-access`, "The MCP endpoint": "Current protocol", "Earlier protocol", "Earlier protocol
 * accepting JSON only"; design D3).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpsRequest } from 'node:https'
import { Client, StreamableHTTPClientTransport, type OAuthClientProvider } from '@modelcontextprotocol/client'
import { createAgentKey } from '../src/agents.ts'
import { loadTls } from '../src/tls.ts'
import { makeSelfSigned } from './helpers/certs.ts'
import { tempDir } from './helpers/db.ts'
import { freePort } from './helpers/process.ts'
import { FAST, seedMember } from './helpers/server.ts'
import { openDataDir } from '../src/db.ts'
import { startServer } from '../src/server.ts'

interface Seen {
  method: string
  status: number
  contentType: string | null
  sessionId: string | null
  body: string
}

/** A fetch over node:https that trusts the test certificate and records every answer from the server. */
function recordingFetch(ca: string | Buffer, seen: Seen[]) {
  return (input: string | URL | Request, init: RequestInit = {}): Promise<Response> =>
    new Promise((resolve, reject) => {
      const url = new URL(input instanceof Request ? input.url : input)
      const headers = new Headers(input instanceof Request ? input.headers : undefined)
      new Headers(init.headers).forEach((value, name) => headers.set(name, value))
      const method = init.method ?? (input instanceof Request ? input.method : 'GET')
      const req = httpsRequest(url, { method, ca, headers: Object.fromEntries(headers) }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          const responseHeaders = new Headers()
          for (const [name, value] of Object.entries(res.headers)) {
            if (value === undefined) continue
            responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value)
          }
          if (url.pathname === '/mcp') {
            seen.push({ method, status: res.statusCode!, contentType: res.headers['content-type'] ?? null, sessionId: (res.headers['mcp-session-id'] as string | undefined) ?? null, body: body.toString('utf8') })
          }
          const status = res.statusCode!
          resolve(new Response(status === 204 || status === 304 || body.length === 0 && status >= 300 && status < 400 ? null : body, { status, headers: responseHeaders }))
        })
        res.on('error', reject)
      })
      req.on('error', reject)
      const body = init.body
      if (body != null) req.end(typeof body === 'string' || body instanceof URLSearchParams ? String(body) : Buffer.from(body as ArrayBuffer))
      else req.end()
    })
}

async function httpsServer(t: { after: (fn: () => Promise<void> | void) => void }) {
  const tls = loadTls(makeSelfSigned(tempDir(t)))
  const port = await freePort()
  const db = openDataDir(tempDir(t))
  const logs: string[] = []
  const server = await startServer(port, { db, tls, ...FAST, agents: { publicUrl: `wss://127.0.0.1:${port}`, refuseDelayMs: 50 }, log: (m) => logs.push(m) })
  t.after(() => server.close())
  seedMember(db, 'sam')
  return { db, server, tls, mcpUrl: new URL(`https://127.0.0.1:${port}/mcp`), logs }
}

/** Every POST is answered whole in JSON (or 202 for a notification); a GET for a stream is 405; no session id. */
function assertJsonOnly(seen: Seen[]): void {
  assert.ok(seen.length > 0)
  for (const answer of seen) {
    if (answer.method === 'GET') {
      assert.equal(answer.status, 405)
      continue
    }
    if (answer.status === 202) continue
    assert.equal(answer.status, 200, `${answer.status} ${answer.body}`)
    assert.equal(answer.contentType, 'application/json', answer.body)
  }
  for (const answer of seen) assert.equal(answer.sessionId, null)
}

async function exercise(client: Client): Promise<void> {
  const capabilities = client.getServerCapabilities()
  assert.notEqual(capabilities?.tools?.listChanged, true)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map((tool) => tool.name), ['hand_off', 'get_handoff', 'list_handoffs'])
  const sent = await client.callTool({ name: 'hand_off', arguments: { title: 'Interop', body: 'Hello from the official client.' } })
  assert.equal(sent.isError, undefined)
  const id = (sent.structuredContent as { id: string }).id
  const got = await client.callTool({ name: 'get_handoff', arguments: { id } })
  assert.equal((got.structuredContent as { status: string }).status, 'pending')
  const listed = await client.callTool({ name: 'list_handoffs', arguments: {} })
  assert.deepEqual((listed.structuredContent as { handoffs: Array<{ id: string }> }).handoffs.map((h) => h.id), [id])
}

for (const era of ['2026-07-28', '2025'] as const) {
  test(`the official client with a bearer key, ${era === '2025' ? 'opening with initialize (2025)' : 'speaking 2026-07-28'}`, async (t) => {
    const s = await httpsServer(t)
    const key = createAgentKey(s.db, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, Date.now)
    const seen: Seen[] = []
    const transport = new StreamableHTTPClientTransport(s.mcpUrl, {
      fetch: recordingFetch(s.tls.cert, seen),
      requestInit: { headers: { authorization: `Bearer ${key.id}.${key.secret}` } },
    })
    const client = new Client(
      { name: 'interop', version: '1' },
      era === '2025' ? {} : { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    )
    await client.connect(transport)
    t.after(() => client.close())
    await exercise(client)
    assertJsonOnly(seen)
    if (era === '2025') assert.ok(seen.some((a) => a.body.includes('"protocolVersion"')), 'an initialize answer')
    else assert.ok(seen.some((a) => a.body.includes('"supportedVersions"')), 'a server/discover answer')
  })
}

test('the official client through the whole OAuth flow, pressing Allow with a plain HTTP request', async (t) => {
  const s = await httpsServer(t)
  const redirectUri = 'http://127.0.0.1/callback'
  const key = createAgentKey(s.db, { handle: 'sam', name: 'Codex', kind: 'oauth', redirectUris: [redirectUri] }, Date.now)
  const seen: Seen[] = []
  const fetchFn = recordingFetch(s.tls.cert, seen)
  let verifier = ''
  let tokens: Awaited<ReturnType<OAuthClientProvider['tokens']>>
  let callback: URL | null = null
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return 'http://127.0.0.1:53121/callback'
    },
    get clientMetadata() {
      return { redirect_uris: ['http://127.0.0.1:53121/callback'], client_name: 'interop', token_endpoint_auth_method: 'client_secret_post' }
    },
    clientInformation: () => ({ client_id: key.id, client_secret: key.secret }),
    tokens: () => tokens,
    saveTokens: (t) => void (tokens = t),
    saveCodeVerifier: (v) => void (verifier = v),
    codeVerifier: () => verifier,
    async redirectToAuthorization(url) {
      // The browser: open the consent page, press Allow, and catch the redirect.
      const page = await (await fetchFn(url)).text()
      const formToken = /name="form_token" value="([^"]+)"/.exec(page)?.[1]
      assert.ok(formToken, page)
      const answer = await fetchFn(new URL('/oauth/authorize', url), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ form_token: formToken, decision: 'allow' }).toString(),
      })
      assert.equal(answer.status, 302)
      callback = new URL(answer.headers.get('location')!)
    },
  }
  const connect = async () => {
    const transport = new StreamableHTTPClientTransport(s.mcpUrl, { fetch: fetchFn, authProvider: provider })
    const client = new Client({ name: 'interop', version: '1' })
    return { transport, client }
  }
  const first = await connect()
  await assert.rejects(first.client.connect(first.transport), /nauthorized/)
  assert.ok(callback, 'the consent page redirected')
  const cb = callback as URL
  assert.equal(cb.searchParams.get('iss'), `https://127.0.0.1:${s.mcpUrl.port}`)
  await first.transport.finishAuth(cb.searchParams)
  const second = await connect()
  await second.client.connect(second.transport)
  t.after(() => second.client.close())
  await exercise(second.client)
  assertJsonOnly(seen.filter((a) => a.status !== 401))
  assert.ok(tokens?.refresh_token)
})

test('an earlier-protocol client that accepts only JSON is answered JSON', async (t) => {
  const s = await httpsServer(t)
  const key = createAgentKey(s.db, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, Date.now)
  const seen: Seen[] = []
  const answer = await recordingFetch(s.tls.cert, seen)(s.mcpUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${key.id}.${key.secret}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } } }),
  })
  assert.equal(answer.status, 200)
  assert.equal(answer.headers.get('content-type'), 'application/json')
  const body = (await answer.json()) as { result: { capabilities: { tools: { listChanged?: boolean } } } }
  assert.notEqual(body.result.capabilities.tools.listChanged, true)
  assert.equal(seen[0]!.sessionId, null)
})
