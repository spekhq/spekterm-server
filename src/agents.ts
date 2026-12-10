/**
 * Agent keys and the OAuth codes and tokens issued from them (`agent-access` spec, design D1, D2, D6, D7, D11).
 *
 * A key belongs to one member and one named agent, on the server that issued it: agent keys are not part of the
 * membership the team's servers exchange. A key is either a bearer key, presented on `/mcp` as `<id>.<secret>`, or
 * an OAuth client key, whose secret is accepted only at the token endpoint. Secrets, codes and tokens are stored
 * as SHA-256 only.
 *
 * Every function that writes runs in `writeTransaction`, because the admin command line writes the same database
 * from another process (it revokes keys while the server runs).
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { type Database, writeTransaction } from './db.ts'
import { type Clock, NotFoundError, newId, sha256, validateName } from './team.ts'

export type AgentKeyKind = 'bearer' | 'oauth'

/** ChatGPT's redirect URI when the server sends RFC 9207 `iss` (design D1, `--chatgpt`). */
export const CHATGPT_REDIRECT_URI = 'https://chatgpt.com/connector_platform_oauth_redirect'

export const ACCESS_TOKEN_LIFETIME_MS = 60 * 60 * 1000
export const REFRESH_TOKEN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000
export const CODE_LIFETIME_MS = 60 * 1000
export const SCOPE = 'handoff'

/** The form of an agent key id: what the server gives out. Only an id of this form is ever logged (design D15). */
export const KEY_ID_PATTERN = /^a_[0-9a-f]{32}$/

/** Who is calling, once a credential has been accepted. */
export interface AgentIdentity {
  keyId: string
  keyName: string
  memberId: string
}

export interface CreatedAgentKey {
  id: string
  secret: string
  kind: AgentKeyKind
  name: string
  member: { id: string; handle: string }
  redirectUris: string[]
}

export interface AgentKeyListing {
  id: string
  name: string
  kind: AgentKeyKind
  memberHandle: string
  redirectUris: string[]
  createdAt: number
  lastUsedAt: number | null
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost'])

export class RedirectUriError extends Error {}

/** An absolute `https` URI, or `http` on a loopback address, without a fragment (`admin-cli`, "Agent keys"). */
export function validateRedirectUri(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new RedirectUriError(`redirect URI "${raw}" is not an absolute URI`)
  }
  if (raw.includes('#')) throw new RedirectUriError(`redirect URI "${raw}" must not carry a fragment`)
  if (url.username !== '' || url.password !== '') throw new RedirectUriError(`redirect URI "${raw}" must not carry a user name or password`)
  const loopbackHttp = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
  if (url.protocol !== 'https:' && !loopbackHttp) {
    throw new RedirectUriError(`redirect URI "${raw}" must be https, or http on 127.0.0.1, [::1] or localhost`)
  }
  return raw
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname)
}

/**
 * Whether a requested redirect URI matches one registered for a key: exactly, or for a loopback `http` URI with only
 * the port differing (RFC 8252 §7.3, design D6).
 */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true
  let asked: URL
  try {
    asked = new URL(requested)
  } catch {
    return false
  }
  if (!isLoopbackHttp(asked) || requested.includes('#') || asked.username !== '' || asked.password !== '') return false
  return registered.some((r) => {
    const reg = new URL(r)
    return isLoopbackHttp(reg) && reg.hostname === asked.hostname && reg.pathname === asked.pathname && reg.search === asked.search
  })
}

function newSecret(): string {
  return randomBytes(32).toString('base64url')
}

/** Compares a presented secret with a stored hash in constant time; a missing hash never matches. */
function secretMatches(stored: Uint8Array | null | undefined, presented: string): boolean {
  const hash = sha256(presented)
  const against = stored == null ? Buffer.alloc(hash.length) : Buffer.from(stored)
  return against.length === hash.length && timingSafeEqual(against, hash) && stored != null
}

// ---------------------------------------------------------------------------------------------------------
// Keys

export function createAgentKey(
  db: Database,
  options: { handle: string; name: unknown; kind: AgentKeyKind; redirectUris: readonly string[] },
  now: Clock,
): CreatedAgentKey {
  const name = validateName(options.name, 'name')
  const redirectUris = [...new Set(options.redirectUris.map(validateRedirectUri))]
  if (options.kind === 'oauth' && redirectUris.length === 0) throw new RedirectUriError('an OAuth client key needs at least one redirect URI')
  if (options.kind === 'bearer' && redirectUris.length > 0) throw new RedirectUriError('a bearer key has no redirect URIs')
  return writeTransaction(db, () => {
    const member = db
      .prepare('SELECT id, handle FROM members WHERE handle = ? AND removed_at IS NULL')
      .get(options.handle.toLowerCase()) as { id: string; handle: string } | undefined
    if (member === undefined) throw new NotFoundError(`no member "${options.handle}"`)
    const id = newId('a')
    const secret = newSecret()
    db.prepare(
      `INSERT INTO agent_keys (id, member_id, name, kind, secret_hash, redirect_uris, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, member.id, name, options.kind, sha256(secret), JSON.stringify(redirectUris), now())
    return { id, secret, kind: options.kind, name, member, redirectUris }
  })
}

export function listAgentKeys(db: Database): AgentKeyListing[] {
  const rows = db
    .prepare(
      `SELECT k.id, k.name, k.kind, k.redirect_uris, k.created_at, k.last_used_at, m.handle
       FROM agent_keys k JOIN members m ON m.id = k.member_id
       WHERE k.revoked_at IS NULL ORDER BY m.handle, k.created_at, k.id`,
    )
    .all() as Array<{
    id: string
    name: string
    kind: AgentKeyKind
    redirect_uris: string
    created_at: number
    last_used_at: number | null
    handle: string
  }>
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    memberHandle: r.handle,
    redirectUris: JSON.parse(r.redirect_uris) as string[],
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
  }))
}

/** Revokes a key: clears its secret and deletes every code and token issued from it. */
export function revokeAgentKey(db: Database, id: string, now: Clock): void {
  writeTransaction(db, () => {
    const result = db
      .prepare('UPDATE agent_keys SET revoked_at = ?, secret_hash = NULL WHERE id = ? AND revoked_at IS NULL')
      .run(now(), id)
    if (result.changes === 0) throw new NotFoundError(`no agent key "${id}"`)
    db.prepare('DELETE FROM oauth_codes WHERE key_id = ?').run(id)
    db.prepare('DELETE FROM oauth_tokens WHERE key_id = ?').run(id)
  })
}

interface UsableKeyRow {
  id: string
  name: string
  kind: AgentKeyKind
  secret_hash: Uint8Array | null
  redirect_uris: string
  member_id: string
  display_name: string
}

/** A key that is not revoked and whose member is still on the team. */
function usableKey(db: Database, id: string): UsableKeyRow | undefined {
  return db
    .prepare(
      `SELECT k.id, k.name, k.kind, k.secret_hash, k.redirect_uris, k.member_id, m.display_name
       FROM agent_keys k JOIN members m ON m.id = k.member_id
       WHERE k.id = ? AND k.revoked_at IS NULL AND m.removed_at IS NULL`,
    )
    .get(id) as UsableKeyRow | undefined
}

function touchKey(db: Database, keyId: string, now: Clock): void {
  writeTransaction(db, () => db.prepare('UPDATE agent_keys SET last_used_at = ? WHERE id = ?').run(now(), keyId))
}

/** An OAuth client key that can be used now, with what the consent page shows (design D6). */
export interface OAuthClient {
  id: string
  name: string
  memberId: string
  memberDisplayName: string
  redirectUris: string[]
}

export function oauthClient(db: Database, clientId: string): OAuthClient | undefined {
  const row = usableKey(db, clientId)
  if (row === undefined || row.kind !== 'oauth') return undefined
  return {
    id: row.id,
    name: row.name,
    memberId: row.member_id,
    memberDisplayName: row.display_name,
    redirectUris: JSON.parse(row.redirect_uris) as string[],
  }
}

/** Authenticates an OAuth client at the token endpoint: only an OAuth client key, with its secret. */
export function authenticateClient(db: Database, clientId: string, secret: string, now: Clock): OAuthClient | undefined {
  const row = usableKey(db, clientId)
  const matches = secretMatches(row?.secret_hash, secret)
  if (row === undefined || row.kind !== 'oauth' || !matches) return undefined
  touchKey(db, row.id, now)
  return oauthClient(db, row.id)
}

/**
 * Resolves the value of `Authorization: Bearer` on `/mcp` (design D7): a bearer key's `<id>.<secret>`, or an access
 * token issued for `resource`. Returns the identity, or undefined; on success the key's last use is updated.
 */
export function authenticateBearer(db: Database, value: string, resource: string, now: Clock): AgentIdentity | undefined {
  const dot = value.indexOf('.')
  if (dot > 0) {
    const row = usableKey(db, value.slice(0, dot))
    const matches = secretMatches(row?.secret_hash, value.slice(dot + 1))
    if (row === undefined || row.kind !== 'bearer' || !matches) return undefined
    touchKey(db, row.id, now)
    return { keyId: row.id, keyName: row.name, memberId: row.member_id }
  }
  const token = db
    .prepare(
      `SELECT key_id FROM oauth_tokens
       WHERE token_hash = ? AND kind = 'access' AND revoked_at IS NULL AND expires_at > ? AND resource = ?`,
    )
    .get(sha256(value), now(), resource) as { key_id: string } | undefined
  if (token === undefined) return undefined
  const row = usableKey(db, token.key_id)
  if (row === undefined || row.kind !== 'oauth') return undefined
  touchKey(db, row.id, now)
  return { keyId: row.id, keyName: row.name, memberId: row.member_id }
}

/** The key id a presented bearer value names, only when it has the server's id form (for logs, design D15). */
export function presentedKeyId(value: string): string | null {
  const dot = value.indexOf('.')
  if (dot <= 0) return null
  const id = value.slice(0, dot)
  return KEY_ID_PATTERN.test(id) ? id : null
}

// ---------------------------------------------------------------------------------------------------------
// Codes and tokens (design D6)

export interface TokenPair {
  accessToken: string
  refreshToken: string
  expiresIn: number
}

/** Inside a write transaction: issues an access token and a refresh token of one family. */
function issuePair(db: Database, keyId: string, familyId: string, resource: string, at: number): TokenPair {
  const accessToken = newSecret()
  const refreshToken = newSecret()
  const insert = db.prepare(
    `INSERT INTO oauth_tokens (token_hash, kind, key_id, family_id, resource, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  insert.run(sha256(accessToken), 'access', keyId, familyId, resource, at + ACCESS_TOKEN_LIFETIME_MS, at)
  insert.run(sha256(refreshToken), 'refresh', keyId, familyId, resource, at + REFRESH_TOKEN_LIFETIME_MS, at)
  return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_LIFETIME_MS / 1000 }
}

function revokeFamily(db: Database, familyId: string, at: number): void {
  db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL').run(at, familyId)
}

/** Creates a single-use authorization code, bound to the key, the redirect URI as requested, the challenge and the resource. */
export function createCode(
  db: Database,
  grant: { keyId: string; redirectUri: string; codeChallenge: string; resource: string },
  now: Clock,
): string {
  const code = newSecret()
  writeTransaction(db, () => {
    db.prepare(
      `INSERT INTO oauth_codes (code_hash, key_id, redirect_uri, code_challenge, resource, family_id, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(sha256(code), grant.keyId, grant.redirectUri, grant.codeChallenge, grant.resource, newId('a').slice(2), now() + CODE_LIFETIME_MS)
  })
  return code
}

export type GrantOutcome = { ok: true; tokens: TokenPair } | { ok: false; error: 'invalid_grant' | 'invalid_target'; description: string }

/** S256 of a PKCE verifier, as base64url without padding (RFC 7636 §4.6). */
export function s256(verifier: string): string {
  return sha256(verifier).toString('base64url')
}

/**
 * Redeems a code. A second use is refused and revokes every token issued from it (design D6); that revocation is
 * committed even though the answer is an error.
 */
export function redeemCode(
  db: Database,
  request: { keyId: string; code: string; redirectUri: string | undefined; codeVerifier: string | undefined; resource: string | undefined },
  now: Clock,
): GrantOutcome {
  return writeTransaction(db, (): GrantOutcome => {
    const at = now()
    const row = db
      .prepare('SELECT key_id, redirect_uri, code_challenge, resource, family_id, expires_at, used_at FROM oauth_codes WHERE code_hash = ?')
      .get(sha256(request.code)) as
      | { key_id: string; redirect_uri: string; code_challenge: string; resource: string; family_id: string; expires_at: number; used_at: number | null }
      | undefined
    const invalid = (description: string): GrantOutcome => ({ ok: false, error: 'invalid_grant', description })
    if (row === undefined || row.key_id !== request.keyId) return invalid('unknown authorization code')
    if (row.used_at !== null) {
      revokeFamily(db, row.family_id, at)
      return invalid('authorization code already used')
    }
    if (row.expires_at <= at) return invalid('authorization code expired')
    if (request.redirectUri !== row.redirect_uri) return invalid('redirect_uri does not match the authorization request')
    if (request.codeVerifier === undefined || !/^[A-Za-z0-9\-._~]{43,128}$/.test(request.codeVerifier) || s256(request.codeVerifier) !== row.code_challenge) {
      return invalid('code_verifier does not match the code challenge')
    }
    if (request.resource !== undefined && request.resource !== row.resource) {
      return { ok: false, error: 'invalid_target', description: 'resource does not match the authorization request' }
    }
    db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?').run(at, sha256(request.code))
    return { ok: true, tokens: issuePair(db, row.key_id, row.family_id, row.resource, at) }
  })
}

/** Rotates a refresh token. One used a second time is refused and revokes its whole family, with no grace period. */
export function refreshTokens(
  db: Database,
  request: { keyId: string; refreshToken: string; resource: string | undefined },
  now: Clock,
): GrantOutcome {
  return writeTransaction(db, (): GrantOutcome => {
    const at = now()
    const hash = sha256(request.refreshToken)
    const row = db
      .prepare("SELECT key_id, family_id, resource, expires_at, revoked_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'")
      .get(hash) as { key_id: string; family_id: string; resource: string; expires_at: number; revoked_at: number | null } | undefined
    const invalid = (description: string): GrantOutcome => ({ ok: false, error: 'invalid_grant', description })
    if (row === undefined || row.key_id !== request.keyId) return invalid('unknown refresh token')
    if (row.revoked_at !== null) {
      revokeFamily(db, row.family_id, at)
      return invalid('refresh token already used')
    }
    if (row.expires_at <= at) return invalid('refresh token expired')
    if (request.resource !== undefined && request.resource !== row.resource) {
      return { ok: false, error: 'invalid_target', description: 'resource does not match the authorization' }
    }
    db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?').run(at, hash)
    return { ok: true, tokens: issuePair(db, row.key_id, row.family_id, row.resource, at) }
  })
}

/**
 * Deletes expired codes and tokens (the maintenance step); returns how many. A used code is kept for as long as the
 * tokens issued from it may live, so that a second use still revokes them.
 */
export function deleteExpiredGrants(db: Database, now: Clock): { codes: number; tokens: number } {
  return writeTransaction(db, () => {
    const at = now()
    const codes = db
      .prepare(
        `DELETE FROM oauth_codes
         WHERE (used_at IS NULL AND expires_at <= ?) OR (used_at IS NOT NULL AND expires_at + ? <= ?)`,
      )
      .run(at, REFRESH_TOKEN_LIFETIME_MS, at).changes
    const tokens = db.prepare('DELETE FROM oauth_tokens WHERE expires_at <= ?').run(at).changes
    return { codes: Number(codes), tokens: Number(tokens) }
  })
}
