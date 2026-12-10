/** Agent keys, codes and tokens (`agent-access` spec, "Agent keys"; design D1, D2, D6, D7). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  ACCESS_TOKEN_LIFETIME_MS,
  CODE_LIFETIME_MS,
  REFRESH_TOKEN_LIFETIME_MS,
  authenticateBearer,
  authenticateClient,
  createAgentKey,
  createCode,
  deleteExpiredGrants,
  listAgentKeys,
  presentedKeyId,
  redeemCode,
  redirectMatches,
  refreshTokens,
  revokeAgentKey,
  s256,
  validateRedirectUri,
} from '../src/agents.ts'
import { buildSnapshot, mergeSnapshot } from '../src/peer.ts'
import { NotFoundError, createInvite, join as joinTeam, removeMember, setTeamName } from '../src/team.ts'
import { manualClock, tempDatabase } from './helpers/db.ts'

const MCP = 'https://team.example.com/mcp'
const ID_FORMAT = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/

type Db = ReturnType<typeof tempDatabase>['db']

function join(db: Db, now: () => number, handle: string) {
  return joinTeam(db, { code: createInvite(db, {}, now).code, handle, displayName: handle.toUpperCase(), deviceName: 'desk' }, now)
}

function setup(t: Parameters<typeof tempDatabase>[0]) {
  const { db } = tempDatabase(t)
  const clock = manualClock()
  join(db, clock.now, 'sam')
  return { db, clock }
}

test('a bearer key authenticates with its bearer form and updates its last use', (t) => {
  const { db, clock } = setup(t)
  const key = createAgentKey(db, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, clock.now)
  assert.match(key.id, ID_FORMAT)
  assert.match(key.id, /^a_[0-9a-f]{32}$/)
  assert.equal(listAgentKeys(db)[0]!.lastUsedAt, null)
  clock.advance(1000)
  const identity = authenticateBearer(db, `${key.id}.${key.secret}`, MCP, clock.now)
  assert.deepEqual(identity, { keyId: key.id, keyName: 'Codex', memberId: key.member.id })
  assert.equal(listAgentKeys(db)[0]!.lastUsedAt, clock.now())
})

test('a wrong secret, a revoked key and an unknown id are refused', (t) => {
  const { db, clock } = setup(t)
  const key = createAgentKey(db, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, clock.now)
  assert.equal(authenticateBearer(db, `${key.id}.wrong`, MCP, clock.now), undefined)
  assert.equal(authenticateBearer(db, `${key.id}.`, MCP, clock.now), undefined)
  assert.equal(authenticateBearer(db, `a_nope.${key.secret}`, MCP, clock.now), undefined)
  revokeAgentKey(db, key.id, clock.now)
  assert.equal(authenticateBearer(db, `${key.id}.${key.secret}`, MCP, clock.now), undefined)
  assert.throws(() => revokeAgentKey(db, key.id, clock.now), NotFoundError)
  assert.equal((db.prepare('SELECT secret_hash FROM agent_keys WHERE id = ?').get(key.id) as { secret_hash: unknown }).secret_hash, null)
  assert.deepEqual(listAgentKeys(db), [])
})

test('member removed by the admin: the key is refused', (t) => {
  const { db, clock } = setup(t)
  const key = createAgentKey(db, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, clock.now)
  removeMember(db, 'sam', clock.now)
  assert.equal(authenticateBearer(db, `${key.id}.${key.secret}`, MCP, clock.now), undefined)
})

test('member removed on another server, learned through a peer merge: the key is refused', (t) => {
  const p = tempDatabase(t).db
  const s = tempDatabase(t).db
  const clock = manualClock()
  setTeamName(p, 'Billing crew', clock.now)
  join(p, clock.now, 'sam')
  mergeSnapshot(s, buildSnapshot(p).snapshot, true)
  const key = createAgentKey(s, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, clock.now)
  assert.notEqual(authenticateBearer(s, `${key.id}.${key.secret}`, MCP, clock.now), undefined)
  removeMember(p, 'sam', clock.now)
  mergeSnapshot(s, buildSnapshot(p).snapshot)
  assert.equal(authenticateBearer(s, `${key.id}.${key.secret}`, MCP, clock.now), undefined)
  // Keys are not part of the membership the servers exchange.
  assert.equal(JSON.stringify(buildSnapshot(s).snapshot).includes(key.id), false)
})

test('the secret is never stored, only its hash', (t) => {
  const { db, clock } = setup(t)
  const key = createAgentKey(db, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, clock.now)
  const dump = JSON.stringify(db.prepare('SELECT * FROM agent_keys').all(), (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('hex') : v))
  assert.equal(dump.includes(key.secret), false)
  assert.equal(dump.includes(Buffer.from(key.secret).toString('hex')), false)
})

test('an OAuth client secret is not a bearer key, and a bearer key is not an OAuth client', (t) => {
  const { db, clock } = setup(t)
  const oauth = createAgentKey(db, { handle: 'sam', name: 'ChatGPT', kind: 'oauth', redirectUris: ['https://chatgpt.com/cb'] }, clock.now)
  const bearer = createAgentKey(db, { handle: 'sam', name: 'Codex', kind: 'bearer', redirectUris: [] }, clock.now)
  assert.equal(authenticateBearer(db, `${oauth.id}.${oauth.secret}`, MCP, clock.now), undefined)
  assert.equal(authenticateClient(db, bearer.id, bearer.secret, clock.now), undefined)
  assert.equal(authenticateClient(db, oauth.id, 'wrong', clock.now), undefined)
  assert.equal(authenticateClient(db, oauth.id, oauth.secret, clock.now)?.id, oauth.id)
})

test('names and redirect URIs are validated', (t) => {
  const { db, clock } = setup(t)
  assert.throws(() => createAgentKey(db, { handle: 'sam', name: '', kind: 'bearer', redirectUris: [] }, clock.now), /name/)
  assert.throws(() => createAgentKey(db, { handle: 'nobody', name: 'X', kind: 'bearer', redirectUris: [] }, clock.now), NotFoundError)
  assert.throws(() => createAgentKey(db, { handle: 'sam', name: 'X', kind: 'oauth', redirectUris: [] }, clock.now), /at least one redirect URI/)
  assert.throws(() => validateRedirectUri('http://example.com/cb'), /https, or http on/)
  assert.throws(() => validateRedirectUri('https://example.com/cb#x'), /fragment/)
  assert.throws(() => validateRedirectUri('/cb'), /absolute/)
  for (const ok of ['https://example.com/cb', 'http://127.0.0.1/cb', 'http://[::1]:8080/cb', 'http://localhost/cb']) {
    assert.equal(validateRedirectUri(ok), ok)
  }
})

test('redirect URIs match exactly, except loopback ports', () => {
  const registered = ['https://chatgpt.com/cb', 'http://127.0.0.1/callback']
  assert.equal(redirectMatches(registered, 'https://chatgpt.com/cb'), true)
  assert.equal(redirectMatches(registered, 'https://chatgpt.com/cb/'), false)
  assert.equal(redirectMatches(registered, 'https://chatgpt.com:8443/cb'), false)
  assert.equal(redirectMatches(registered, 'http://127.0.0.1:53121/callback'), true)
  assert.equal(redirectMatches(registered, 'http://127.0.0.1:53121/other'), false)
  assert.equal(redirectMatches(registered, 'http://localhost:53121/callback'), false)
  assert.equal(redirectMatches(registered, 'https://127.0.0.1:53121/callback'), false)
})

test('only ids in the server form are reported for logs', () => {
  assert.equal(presentedKeyId(`a_${'0'.repeat(32)}.secret`), `a_${'0'.repeat(32)}`)
  assert.equal(presentedKeyId('<script>.secret'), null)
  assert.equal(presentedKeyId('opaque-token'), null)
})

function oauthKey(db: Db, clock: ReturnType<typeof manualClock>) {
  return createAgentKey(db, { handle: 'sam', name: 'ChatGPT', kind: 'oauth', redirectUris: ['https://chatgpt.com/cb'] }, clock.now)
}

const VERIFIER = 'v'.repeat(43)

function code(db: Db, clock: ReturnType<typeof manualClock>, keyId: string) {
  return createCode(db, { keyId, redirectUri: 'https://chatgpt.com/cb', codeChallenge: s256(VERIFIER), resource: MCP }, clock.now)
}

test('a code is redeemed once; the access token works on /mcp for its resource only', (t) => {
  const { db, clock } = setup(t)
  const key = oauthKey(db, clock)
  const c = code(db, clock, key.id)
  const redeem = () => redeemCode(db, { keyId: key.id, code: c, redirectUri: 'https://chatgpt.com/cb', codeVerifier: VERIFIER, resource: MCP }, clock.now)
  const first = redeem()
  assert.equal(first.ok, true)
  if (!first.ok) return
  assert.equal(first.tokens.expiresIn, 3600)
  assert.equal(authenticateBearer(db, first.tokens.accessToken, MCP, clock.now)?.keyId, key.id)
  assert.equal(authenticateBearer(db, first.tokens.accessToken, 'https://other.example.com/mcp', clock.now), undefined)
  assert.equal(authenticateBearer(db, first.tokens.refreshToken, MCP, clock.now), undefined)
  // A second use is refused and revokes what the first issued.
  assert.deepEqual(redeem(), { ok: false, error: 'invalid_grant', description: 'authorization code already used' })
  assert.equal(authenticateBearer(db, first.tokens.accessToken, MCP, clock.now), undefined)
  assert.equal(refreshTokens(db, { keyId: key.id, refreshToken: first.tokens.refreshToken, resource: undefined }, clock.now).ok, false)
})

test('a code needs the verifier, the exact redirect URI, its own key and to be fresh', (t) => {
  const { db, clock } = setup(t)
  const key = oauthKey(db, clock)
  const other = createAgentKey(db, { handle: 'sam', name: 'Other', kind: 'oauth', redirectUris: ['https://chatgpt.com/cb'] }, clock.now)
  const base = { keyId: key.id, redirectUri: 'https://chatgpt.com/cb', codeVerifier: VERIFIER, resource: undefined }
  assert.equal(redeemCode(db, { ...base, code: code(db, clock, key.id), codeVerifier: 'w'.repeat(43) }, clock.now).ok, false)
  assert.equal(redeemCode(db, { ...base, code: code(db, clock, key.id), redirectUri: 'https://chatgpt.com/cb2' }, clock.now).ok, false)
  assert.equal(redeemCode(db, { ...base, code: code(db, clock, key.id), keyId: other.id }, clock.now).ok, false)
  const late = code(db, clock, key.id)
  clock.advance(CODE_LIFETIME_MS)
  assert.deepEqual(redeemCode(db, { ...base, code: late }, clock.now), { ok: false, error: 'invalid_grant', description: 'authorization code expired' })
  assert.equal(db.prepare('SELECT count(*) AS n FROM oauth_tokens').get()!.n, 0)
})

test('refresh rotates; a replayed refresh token revokes its family', (t) => {
  const { db, clock } = setup(t)
  const key = oauthKey(db, clock)
  const first = redeemCode(db, { keyId: key.id, code: code(db, clock, key.id), redirectUri: 'https://chatgpt.com/cb', codeVerifier: VERIFIER, resource: undefined }, clock.now)
  assert.ok(first.ok)
  const second = refreshTokens(db, { keyId: key.id, refreshToken: first.tokens.refreshToken, resource: MCP }, clock.now)
  assert.ok(second.ok)
  assert.equal(authenticateBearer(db, second.tokens.accessToken, MCP, clock.now)?.keyId, key.id)
  const replay = refreshTokens(db, { keyId: key.id, refreshToken: first.tokens.refreshToken, resource: undefined }, clock.now)
  assert.deepEqual(replay, { ok: false, error: 'invalid_grant', description: 'refresh token already used' })
  assert.equal(authenticateBearer(db, second.tokens.accessToken, MCP, clock.now), undefined)
  assert.equal(refreshTokens(db, { keyId: key.id, refreshToken: second.tokens.refreshToken, resource: undefined }, clock.now).ok, false)
})

test('access tokens last an hour, refresh tokens 30 days', (t) => {
  const { db, clock } = setup(t)
  const key = oauthKey(db, clock)
  const first = redeemCode(db, { keyId: key.id, code: code(db, clock, key.id), redirectUri: 'https://chatgpt.com/cb', codeVerifier: VERIFIER, resource: undefined }, clock.now)
  assert.ok(first.ok)
  clock.advance(ACCESS_TOKEN_LIFETIME_MS)
  assert.equal(authenticateBearer(db, first.tokens.accessToken, MCP, clock.now), undefined)
  clock.advance(REFRESH_TOKEN_LIFETIME_MS - ACCESS_TOKEN_LIFETIME_MS)
  assert.deepEqual(refreshTokens(db, { keyId: key.id, refreshToken: first.tokens.refreshToken, resource: undefined }, clock.now), {
    ok: false,
    error: 'invalid_grant',
    description: 'refresh token expired',
  })
})

test('revoking a key deletes its codes and tokens', (t) => {
  const { db, clock } = setup(t)
  const key = oauthKey(db, clock)
  code(db, clock, key.id)
  const first = redeemCode(db, { keyId: key.id, code: code(db, clock, key.id), redirectUri: 'https://chatgpt.com/cb', codeVerifier: VERIFIER, resource: undefined }, clock.now)
  assert.ok(first.ok)
  revokeAgentKey(db, key.id, clock.now)
  assert.equal(db.prepare('SELECT count(*) AS n FROM oauth_codes').get()!.n, 0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM oauth_tokens').get()!.n, 0)
  assert.equal(authenticateBearer(db, first.tokens.accessToken, MCP, clock.now), undefined)
})

test('codes and tokens are stored only as hashes', (t) => {
  const { db, clock } = setup(t)
  const key = oauthKey(db, clock)
  const c = code(db, clock, key.id)
  const first = redeemCode(db, { keyId: key.id, code: c, redirectUri: 'https://chatgpt.com/cb', codeVerifier: VERIFIER, resource: undefined }, clock.now)
  assert.ok(first.ok)
  const dump = JSON.stringify(
    [db.prepare('SELECT * FROM oauth_codes').all(), db.prepare('SELECT * FROM oauth_tokens').all()],
    (_, v) => (v instanceof Uint8Array ? Buffer.from(v).toString('base64url') : v),
  )
  for (const secret of [c, first.tokens.accessToken, first.tokens.refreshToken]) assert.equal(dump.includes(secret), false)
})

test('maintenance deletes expired codes and tokens, keeping used codes while their tokens may live', (t) => {
  const { db, clock } = setup(t)
  const key = oauthKey(db, clock)
  code(db, clock, key.id)
  const used = code(db, clock, key.id)
  const first = redeemCode(db, { keyId: key.id, code: used, redirectUri: 'https://chatgpt.com/cb', codeVerifier: VERIFIER, resource: undefined }, clock.now)
  assert.ok(first.ok)
  assert.deepEqual(deleteExpiredGrants(db, clock.now), { codes: 0, tokens: 0 })
  clock.advance(ACCESS_TOKEN_LIFETIME_MS)
  assert.deepEqual(deleteExpiredGrants(db, clock.now), { codes: 1, tokens: 1 })
  clock.advance(REFRESH_TOKEN_LIFETIME_MS)
  assert.deepEqual(deleteExpiredGrants(db, clock.now), { codes: 1, tokens: 1 })
})
