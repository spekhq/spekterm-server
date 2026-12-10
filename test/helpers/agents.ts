/** Helpers for the agent paths (`agent-access`): a server with agents on, keys, and MCP requests. */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { createAgentKey } from '../../src/agents.ts'
import type { Database } from '../../src/db.ts'
import type { ServerOptions } from '../../src/server.ts'
import { TestClient } from './client.ts'
import { seedMember, testServer } from './server.ts'

export const PUBLIC_URL = 'wss://team.example.com'
export const ISSUER = 'https://team.example.com'
export const MCP_ADDRESS = 'https://team.example.com/mcp'
/** spekterm's `SERVER_ID` pattern, and the identifier format. */
export const ID_FORMAT = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/
export const CHATGPT_REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect'

type T = Parameters<typeof testServer>[0]

/** A server with agents on and Sam on the team. A refused credential waits 50 ms unless the test says otherwise. */
export async function agentServer(t: T, options: Partial<ServerOptions> = {}) {
  const s = await testServer(t, { agents: { publicUrl: PUBLIC_URL, refuseDelayMs: 50 }, ...options })
  const sam = seedMember(s.db, 'sam', 'sam desktop')
  const base = `http://127.0.0.1:${s.server.port}`
  return { ...s, sam, base }
}

export function bearerKey(db: Database, handle = 'sam', name = 'Codex') {
  const key = createAgentKey(db, { handle, name, kind: 'bearer', redirectUris: [] }, Date.now)
  return { ...key, bearer: `${key.id}.${key.secret}` }
}

export function oauthKey(db: Database, handle = 'sam', name = 'ChatGPT', redirectUris = [CHATGPT_REDIRECT]) {
  return createAgentKey(db, { handle, name, kind: 'oauth', redirectUris }, Date.now)
}

/** Connects a device over `/connect` and says hello. */
export async function connectDevice(url: string, cred: { device: { id: string }; deviceSecret: string }) {
  const client = await TestClient.open(url)
  const answer = await client.request('hello', { protocol: [1], deviceId: cred.device.id, deviceSecret: cred.deviceSecret })
  assert.equal(answer.ok, true, JSON.stringify(answer.e))
  return client
}

export interface McpAnswer {
  status: number
  headers: Headers
  text: string
  json: any
}

/** POSTs one JSON-RPC message to `/mcp`, 2025-era by default (no envelope). */
export async function mcpPost(base: string, body: unknown, headers: Record<string, string> = {}): Promise<McpAnswer> {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const text = await response.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, headers: response.headers, text, json }
}

let rpcId = 0

/** Calls a tool with a bearer value; returns the tool result (`isError`, `structuredContent`). */
export async function callTool(base: string, bearer: string, name: string, args: Record<string, unknown> = {}) {
  const answer = await mcpPost(
    base,
    { jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } },
    { authorization: `Bearer ${bearer}`, 'mcp-protocol-version': '2025-06-18' },
  )
  assert.equal(answer.status, 200, answer.text)
  assert.ok(answer.json?.result, answer.text)
  return answer.json.result as { isError?: boolean; structuredContent: any; content: Array<{ type: string; text: string }> }
}

/** A PKCE verifier and its S256 challenge. */
export function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/** Opens the consent page; returns its form token. */
export async function consent(base: string, params: Record<string, string>) {
  const response = await fetch(`${base}/oauth/authorize?${new URLSearchParams(params)}`, { redirect: 'manual' })
  const html = await response.text()
  const token = /name="form_token" value="([^"]+)"/.exec(html)?.[1]
  return { response, html, token }
}

/** Answers a consent form; returns the redirect location, if any. */
export async function answerConsent(base: string, formToken: string, decision: 'allow' | 'deny') {
  const response = await fetch(`${base}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ form_token: formToken, decision }),
  })
  const location = response.headers.get('location')
  return { response, location: location === null ? null : new URL(location), html: await response.text() }
}

/** POSTs to the token endpoint with client_secret_post, or Basic when `basic` is set. */
export async function tokenRequest(base: string, client: { id: string; secret: string }, form: Record<string, string>, basic = false) {
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' }
  const body = new URLSearchParams(form)
  if (basic) headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(client.id)}:${encodeURIComponent(client.secret)}`).toString('base64')}`
  else {
    body.set('client_id', client.id)
    body.set('client_secret', client.secret)
  }
  const response = await fetch(`${base}/oauth/token`, { method: 'POST', headers, body })
  return { response, json: (await response.json()) as any }
}

/** The whole authorization-code flow for a key with ChatGPT's redirect URI; returns the token answer. */
export async function authorize(base: string, client: { id: string; secret: string }, redirectUri = CHATGPT_REDIRECT) {
  const { verifier, challenge } = pkce()
  const page = await consent(base, {
    response_type: 'code',
    client_id: client.id,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'st',
    resource: MCP_ADDRESS,
  })
  assert.ok(page.token, page.html)
  const allowed = await answerConsent(base, page.token, 'allow')
  const code = allowed.location?.searchParams.get('code')
  assert.ok(code, allowed.html)
  const tokens = await tokenRequest(base, client, { grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: verifier })
  assert.equal(tokens.response.status, 200, JSON.stringify(tokens.json))
  return tokens.json as { access_token: string; refresh_token: string; expires_in: number; token_type: string; scope: string }
}
