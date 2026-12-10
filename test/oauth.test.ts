/** The OAuth authorization server (`agent-access`, "Discovery metadata", "Authorization endpoint", "Token endpoint"; design D6). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MAX_FORM_TOKENS } from '../src/oauth.ts'
import { runAdmin, spawnServer } from './helpers/process.ts'
import {
  CHATGPT_REDIRECT,
  ISSUER,
  MCP_ADDRESS,
  PUBLIC_URL,
  agentServer,
  answerConsent,
  authorize,
  bearerKey,
  callTool,
  consent,
  mcpPost,
  oauthKey,
  pkce,
  tokenRequest,
} from './helpers/agents.ts'
import { seedMember, testServer } from './helpers/server.ts'
import { openDataDir } from '../src/db.ts'
import { createAgentKey } from '../src/agents.ts'
import { tempDir } from './helpers/db.ts'

const LIST = { jsonrpc: '2.0', id: 1, method: 'tools/list' }

function authParams(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CHATGPT_REDIRECT,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: MCP_ADDRESS,
    ...extra,
  }
}

// ---------------------------------------------------------------------------------------------------------
// Discovery

test('behind a reverse proxy the metadata names PUBLIC_URL, not the address the request came to', async (t) => {
  const s = await agentServer(t)
  const as = await (await fetch(`${s.base}/.well-known/oauth-authorization-server`)).json()
  assert.deepEqual(as, {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/oauth/authorize`,
    token_endpoint: `${ISSUER}/oauth/token`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
    scopes_supported: ['handoff'],
    authorization_response_iss_parameter_supported: true,
  })
  assert.equal('registration_endpoint' in as, false)
})

test('both protected resource metadata paths answer the same document naming the MCP address', async (t) => {
  const s = await agentServer(t)
  const expected = { resource: MCP_ADDRESS, authorization_servers: [ISSUER], scopes_supported: ['handoff'], bearer_methods_supported: ['header'] }
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
    assert.deepEqual(await (await fetch(`${s.base}${path}`)).json(), expected, path)
  }
})

// ---------------------------------------------------------------------------------------------------------
// Authorization endpoint

test('ChatGPT connects: Allow redirects with a code, the same state and iss', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const { challenge } = pkce()
  const page = await consent(s.base, authParams(key.id, challenge))
  assert.equal(page.response.status, 200)
  assert.equal(page.response.headers.get('x-frame-options'), 'DENY')
  assert.match(page.response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
  assert.equal(page.response.headers.get('cache-control'), 'no-store')
  assert.match(page.html, /ChatGPT/)
  assert.match(page.html, /SAM/)
  assert.match(page.html, /chatgpt\.com/)
  const allowed = await answerConsent(s.base, page.token!, 'allow')
  assert.equal(allowed.response.status, 302)
  assert.equal(`${allowed.location!.origin}${allowed.location!.pathname}`, CHATGPT_REDIRECT)
  assert.match(allowed.location!.searchParams.get('code') ?? '', /^[A-Za-z0-9_-]{43}$/)
  assert.equal(allowed.location!.searchParams.get('state'), 'xyz')
  assert.equal(allowed.location!.searchParams.get('iss'), ISSUER)
})

test('Deny redirects with access_denied, state and iss', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const page = await consent(s.base, authParams(key.id, pkce().challenge))
  const denied = await answerConsent(s.base, page.token!, 'deny')
  assert.equal(denied.location!.searchParams.get('error'), 'access_denied')
  assert.equal(denied.location!.searchParams.get('state'), 'xyz')
  assert.equal(denied.location!.searchParams.get('iss'), ISSUER)
  assert.equal(denied.location!.searchParams.get('code'), null)
})

test('an unregistered redirect, an unknown client and a bearer key as client_id get an error page and no redirect', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const bearer = bearerKey(s.db)
  const { challenge } = pkce()
  for (const params of [
    authParams(key.id, challenge, { redirect_uri: 'https://evil.example/cb' }),
    authParams('a_00000000000000000000000000000000', challenge),
    authParams(bearer.id, challenge),
  ]) {
    const page = await consent(s.base, params)
    assert.equal(page.response.status, 400)
    assert.equal(page.response.headers.get('location'), null)
    assert.equal(page.token, undefined)
  }
})

test('a plain challenge, a foreign resource and an unknown scope are redirected with the OAuth error', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const { challenge } = pkce()
  const cases: Array<[Record<string, string>, string]> = [
    [{ code_challenge_method: 'plain' }, 'invalid_request'],
    [{ resource: 'https://other.example.com/mcp' }, 'invalid_target'],
    [{ scope: 'admin' }, 'invalid_scope'],
    [{ response_type: 'token' }, 'unsupported_response_type'],
  ]
  for (const [extra, error] of cases) {
    const page = await consent(s.base, authParams(key.id, challenge, extra))
    assert.equal(page.response.status, 302, JSON.stringify(extra))
    const location = new URL(page.response.headers.get('location')!)
    assert.equal(location.searchParams.get('error'), error)
    assert.equal(location.searchParams.get('state'), 'xyz')
    assert.equal(location.searchParams.get('iss'), ISSUER)
  }
})

test('a loopback redirect URI on another port is accepted, and the code is bound to it with its port', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db, 'sam', 'Codex', ['http://127.0.0.1/callback'])
  const { verifier, challenge } = pkce()
  const asked = 'http://127.0.0.1:53121/callback'
  const page = await consent(s.base, authParams(key.id, challenge, { redirect_uri: asked }))
  assert.equal(page.response.status, 200, page.html)
  const allowed = await answerConsent(s.base, page.token!, 'allow')
  assert.equal(allowed.location!.port, '53121')
  const code = allowed.location!.searchParams.get('code')!
  const otherPort = await tokenRequest(s.base, key, { grant_type: 'authorization_code', code, redirect_uri: 'http://127.0.0.1:53122/callback', code_verifier: verifier })
  assert.equal(otherPort.json.error, 'invalid_grant')
  // That code was not used: the failed attempt did not consume it.
  const exact = await tokenRequest(s.base, key, { grant_type: 'authorization_code', code, redirect_uri: asked, code_verifier: verifier })
  assert.equal(exact.response.status, 200, JSON.stringify(exact.json))
})

test('a form token is single use', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const page = await consent(s.base, authParams(key.id, pkce().challenge))
  assert.equal((await answerConsent(s.base, page.token!, 'allow')).response.status, 302)
  const again = await answerConsent(s.base, page.token!, 'allow')
  assert.equal(again.response.status, 400)
  assert.equal(again.location, null)
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM oauth_codes').get()!.n, 1)
})

test('the agent name and the member name are shown as text', async (t) => {
  const s = await agentServer(t)
  seedMember(s.db, 'eve', 'eve desk')
  s.db.prepare("UPDATE members SET display_name = '<b>Eve</b>' WHERE handle = 'eve'").run()
  const key = createAgentKey(s.db, { handle: 'eve', name: '<script>alert(1)</script>', kind: 'oauth', redirectUris: [CHATGPT_REDIRECT] }, Date.now)
  const page = await consent(s.base, authParams(key.id, pkce().challenge))
  assert.equal(page.html.includes('<script>'), false)
  assert.equal(page.html.includes('<b>Eve'), false)
  assert.match(page.html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.match(page.html, /&lt;b&gt;Eve&lt;\/b&gt;/)
})

test('at most 1,000 form tokens are outstanding, the oldest dropped first', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const { challenge } = pkce()
  const first = await consent(s.base, authParams(key.id, challenge))
  for (let i = 0; i < MAX_FORM_TOKENS; i++) await consent(s.base, authParams(key.id, challenge))
  assert.equal(s.server.oauth!.outstandingForms, MAX_FORM_TOKENS)
  assert.equal((await answerConsent(s.base, first.token!, 'allow')).response.status, 400)
})

// ---------------------------------------------------------------------------------------------------------
// Token endpoint

test('exchanging a code gives tokens with no-store, and /mcp accepts the access token', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const { verifier, challenge } = pkce()
  const page = await consent(s.base, authParams(key.id, challenge))
  const code = (await answerConsent(s.base, page.token!, 'allow')).location!.searchParams.get('code')!
  for (const basic of [false]) {
    const tokens = await tokenRequest(s.base, key, { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier, resource: MCP_ADDRESS }, basic)
    assert.equal(tokens.response.status, 200, JSON.stringify(tokens.json))
    assert.equal(tokens.response.headers.get('cache-control'), 'no-store')
    assert.equal(tokens.response.headers.get('pragma'), 'no-cache')
    assert.deepEqual(Object.keys(tokens.json).sort(), ['access_token', 'expires_in', 'refresh_token', 'scope', 'token_type'])
    assert.equal(tokens.json.token_type, 'Bearer')
    assert.equal(tokens.json.expires_in, 3600)
    assert.equal(tokens.json.scope, 'handoff')
    assert.equal((await mcpPost(s.base, LIST, { authorization: `Bearer ${tokens.json.access_token}` })).status, 200)
    const sent = await callTool(s.base, tokens.json.access_token, 'hand_off', { title: 'T', body: 'B' })
    assert.equal(sent.isError, undefined)
  }
})

test('client_secret_basic works too', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const { verifier, challenge } = pkce()
  const page = await consent(s.base, authParams(key.id, challenge))
  const code = (await answerConsent(s.base, page.token!, 'allow')).location!.searchParams.get('code')!
  const tokens = await tokenRequest(s.base, key, { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier }, true)
  assert.equal(tokens.response.status, 200, JSON.stringify(tokens.json))
})

test('a wrong verifier is invalid_grant and issues nothing; an expired code is refused', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const { challenge } = pkce()
  const page = await consent(s.base, authParams(key.id, challenge))
  const code = (await answerConsent(s.base, page.token!, 'allow')).location!.searchParams.get('code')!
  const wrong = await tokenRequest(s.base, key, { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: pkce().verifier })
  assert.equal(wrong.response.status, 400)
  assert.equal(wrong.json.error, 'invalid_grant')
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM oauth_tokens').get()!.n, 0)
  s.db.prepare('UPDATE oauth_codes SET expires_at = 0').run()
  const { verifier: v2, challenge: c2 } = pkce()
  const page2 = await consent(s.base, authParams(key.id, c2))
  const code2 = (await answerConsent(s.base, page2.token!, 'allow')).location!.searchParams.get('code')!
  s.db.prepare('UPDATE oauth_codes SET expires_at = 0').run()
  const expired = await tokenRequest(s.base, key, { grant_type: 'authorization_code', code: code2, redirect_uri: CHATGPT_REDIRECT, code_verifier: v2 })
  assert.equal(expired.json.error, 'invalid_grant')
})

test('refresh rotates; a replayed refresh token revokes the access and refresh tokens of its family', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const first = await authorize(s.base, key)
  const second = await tokenRequest(s.base, key, { grant_type: 'refresh_token', refresh_token: first.refresh_token })
  assert.equal(second.response.status, 200, JSON.stringify(second.json))
  assert.notEqual(second.json.refresh_token, first.refresh_token)
  assert.equal((await mcpPost(s.base, LIST, { authorization: `Bearer ${second.json.access_token}` })).status, 200)
  const replay = await tokenRequest(s.base, key, { grant_type: 'refresh_token', refresh_token: first.refresh_token })
  assert.equal(replay.json.error, 'invalid_grant')
  assert.equal((await mcpPost(s.base, LIST, { authorization: `Bearer ${second.json.access_token}` })).status, 401)
  assert.equal((await mcpPost(s.base, LIST, { authorization: `Bearer ${first.access_token}` })).status, 401)
  assert.equal((await tokenRequest(s.base, key, { grant_type: 'refresh_token', refresh_token: second.json.refresh_token })).json.error, 'invalid_grant')
})

test('a second use of a code revokes the tokens issued from it', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const { verifier, challenge } = pkce()
  const page = await consent(s.base, authParams(key.id, challenge))
  const code = (await answerConsent(s.base, page.token!, 'allow')).location!.searchParams.get('code')!
  const form = { grant_type: 'authorization_code', code, redirect_uri: CHATGPT_REDIRECT, code_verifier: verifier }
  const first = await tokenRequest(s.base, key, form)
  const second = await tokenRequest(s.base, key, form)
  assert.equal(second.json.error, 'invalid_grant')
  assert.equal((await mcpPost(s.base, LIST, { authorization: `Bearer ${first.json.access_token}` })).status, 401)
})

test('invalid_client for a wrong secret and for a bearer key; Basic gets WWW-Authenticate', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const bearer = bearerKey(s.db)
  const form = { grant_type: 'refresh_token', refresh_token: 'x' }
  for (const [client, basic] of [
    [{ id: key.id, secret: 'wrong' }, false],
    [{ id: key.id, secret: 'wrong' }, true],
    [{ id: bearer.id, secret: bearer.secret }, false],
    [{ id: bearer.id, secret: bearer.secret }, true],
  ] as const) {
    const answer = await tokenRequest(s.base, client, form, basic)
    assert.equal(answer.response.status, 401)
    assert.equal(answer.json.error, 'invalid_client')
    assert.equal(answer.response.headers.get('cache-control'), 'no-store')
    assert.equal(answer.response.headers.get('www-authenticate') !== null, basic)
  }
})

test("an OAuth client key's secret is not a bearer key; a token issued for another resource is refused", async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  assert.equal((await mcpPost(s.base, LIST, { authorization: `Bearer ${key.id}.${key.secret}` })).status, 401)
  const tokens = await authorize(s.base, key)
  s.db.prepare("UPDATE oauth_tokens SET resource = 'https://other.example.com/mcp'").run()
  assert.equal((await mcpPost(s.base, LIST, { authorization: `Bearer ${tokens.access_token}` })).status, 401)
})

test('a token in the query string is ignored', async (t) => {
  const s = await agentServer(t)
  const key = oauthKey(s.db)
  const tokens = await authorize(s.base, key)
  const response = await fetch(`${s.base}/mcp?access_token=${tokens.access_token}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify(LIST),
  })
  assert.equal(response.status, 401)
})

test('the maintenance step deletes expired codes and tokens', async (t) => {
  const s = await testServer(t, { agents: { publicUrl: PUBLIC_URL, refuseDelayMs: 50 }, maintenanceIntervalMs: 60_000 })
  seedMember(s.db, 'sam')
  const key = oauthKey(s.db)
  const base = `http://127.0.0.1:${s.server.port}`
  await authorize(base, key)
  s.db.prepare('UPDATE oauth_tokens SET expires_at = 0').run()
  s.db.prepare('UPDATE oauth_codes SET expires_at = 0, used_at = NULL').run()
  s.server.maintain()
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM oauth_tokens').get()!.n, 0)
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM oauth_codes').get()!.n, 0)
})

test('revoking an OAuth key with the admin command line ends its access token on the next request', async (t) => {
  const dir = tempDir(t)
  const db = openDataDir(dir)
  seedMember(db, 'sam')
  db.close()
  const env = { DATA_DIR: dir, PUBLIC_URL, AGENTS: 'on' }
  const server = await spawnServer(env)
  t.after(() => server.child.kill('SIGKILL'))
  const base = `http://127.0.0.1:${server.port}`
  const created = await runAdmin(['agent', 'create', 'sam', '--name', 'ChatGPT', '--chatgpt'], env)
  assert.equal(created.status, 0, created.stderr)
  const id = /client id:\s+(\S+)/.exec(created.stdout)![1]!
  const secret = /client secret:\s+(\S+)/.exec(created.stdout)![1]!
  const tokens = await authorize(base, { id, secret })
  assert.equal((await mcpPost(base, LIST, { authorization: `Bearer ${tokens.access_token}` })).status, 200)
  assert.equal((await runAdmin(['agent', 'revoke', id], env)).status, 0)
  assert.equal((await mcpPost(base, LIST, { authorization: `Bearer ${tokens.access_token}` })).status, 401)
})
