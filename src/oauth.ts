/**
 * The OAuth authorization server for agents that speak only MCP's OAuth (`agent-access` spec, design D6): the
 * discovery documents, the authorization endpoint with its consent page, and the token endpoint. Only
 * pre-registered clients (OAuth client keys); no dynamic registration and no client metadata fetch, so the server
 * still opens no connection of its own.
 */
import { randomBytes } from 'node:crypto'
import {
  KEY_ID_PATTERN,
  type OAuthClient,
  type GrantOutcome,
  SCOPE,
  authenticateClient,
  createCode,
  oauthClient,
  redeemCode,
  redirectMatches,
  refreshTokens,
} from './agents.ts'
import { AUTHORIZATION_SERVER_PATH, AUTHORIZE_PATH, PROTECTED_RESOURCE_PATHS, TOKEN_PATH } from './agent-http.ts'
import type { AgentAddresses } from './config.ts'
import type { Database } from './db.ts'
import type { Clock } from './team.ts'

export const FORM_TOKEN_LIFETIME_MS = 10 * 60 * 1000
export const MAX_FORM_TOKENS = 1000

export interface OAuthHost {
  db: Database
  now: Clock
  log: (message: string) => void
  addresses: AgentAddresses
}

/** What a consent form was shown for; held in memory only (design D6). */
interface PendingConsent {
  clientId: string
  redirectUri: string
  codeChallenge: string
  state: string | null
  expiresAt: number
}

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "frame-ancestors 'none'; default-src 'none'; style-src 'unsafe-inline'",
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
}

const TOKEN_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  pragma: 'no-cache',
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)
}

function page(status: number, title: string, body: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#222}
button{font:inherit;padding:.5rem 1.25rem;margin-right:.5rem}h1{font-size:1.25rem}</style></head>
<body><h1>${escapeHtml(title)}</h1>${body}</body></html>
`
  return new Response(html, { status, headers: PAGE_HEADERS })
}

function errorPage(message: string): Response {
  return page(400, 'Cannot connect this agent', `<p>${escapeHtml(message)}</p>`)
}

function redirect(location: URL): Response {
  return new Response(null, { status: 302, headers: { ...PAGE_HEADERS, location: location.href } })
}

function tokenAnswer(status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...TOKEN_HEADERS, ...extra } })
}

function tokenError(error: string, description: string, status = 400, extra: Record<string, string> = {}): Response {
  return tokenAnswer(status, { error, error_description: description }, extra)
}

function methodNotAllowed(allow: string): Response {
  return new Response('method not allowed\n', { status: 405, headers: { allow, 'content-type': 'text/plain; charset=utf-8' } })
}

function loggableId(id: string | null | undefined): string {
  return id != null && KEY_ID_PATTERN.test(id) ? `agent key ${id}` : 'an unknown client'
}

export class OAuthServer {
  readonly #host: OAuthHost
  /** Consent forms shown and not yet answered, oldest first (a Map keeps insertion order). */
  readonly #consents = new Map<string, PendingConsent>()

  constructor(host: OAuthHost) {
    this.#host = host
  }

  /** How many consent forms are outstanding (for tests). */
  get outstandingForms(): number {
    return this.#consents.size
  }

  /** Serves a path, or undefined when it is not one of the OAuth paths. */
  serve(path: string, request: Request): Promise<Response> | undefined {
    if (PROTECTED_RESOURCE_PATHS.includes(path)) return Promise.resolve(this.#protectedResource(request))
    if (path === AUTHORIZATION_SERVER_PATH) return Promise.resolve(this.#authorizationServer(request))
    if (path === AUTHORIZE_PATH) return this.#authorize(request)
    if (path === TOKEN_PATH) return this.#token(request)
    return undefined
  }

  #protectedResource(request: Request): Response {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    const { issuer, mcp } = this.#host.addresses
    return Response.json({
      resource: mcp,
      authorization_servers: [issuer],
      scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'],
    })
  }

  #authorizationServer(request: Request): Response {
    if (request.method !== 'GET') return methodNotAllowed('GET')
    const { issuer } = this.#host.addresses
    return Response.json({
      issuer,
      authorization_endpoint: `${issuer}${AUTHORIZE_PATH}`,
      token_endpoint: `${issuer}${TOKEN_PATH}`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    })
  }

  // -------------------------------------------------------------------------------------------------------
  // Authorization endpoint

  async #authorize(request: Request): Promise<Response> {
    if (request.method === 'GET') return this.#consentPage(new URL(request.url).searchParams)
    if (request.method === 'POST') return this.#consentAnswer(new URLSearchParams(await request.text()))
    return methodNotAllowed('GET, POST')
  }

  #redirectWith(redirectUri: string, params: Record<string, string | null>): Response {
    const location = new URL(redirectUri)
    for (const [name, value] of Object.entries(params)) if (value !== null) location.searchParams.set(name, value)
    location.searchParams.set('iss', this.#host.addresses.issuer)
    return redirect(location)
  }

  #consentPage(params: URLSearchParams): Response {
    const clientId = params.get('client_id')
    const client = clientId === null ? undefined : oauthClient(this.#host.db, clientId)
    if (client === undefined) {
      this.#host.log(`oauth: authorization refused: ${loggableId(clientId)} is not a usable OAuth client`)
      return errorPage('This agent is not known to the server, or its key was revoked. Ask the team\'s admin for a new key.')
    }
    const redirectUri = params.get('redirect_uri')
    if (redirectUri === null || !redirectMatches(client.redirectUris, redirectUri)) {
      this.#host.log(`oauth: authorization refused for agent key ${client.id}: redirect URI not registered`)
      return errorPage('The address this agent asked to return to is not registered for its key.')
    }
    const state = params.get('state')
    const fail = (error: string, description: string) => {
      this.#host.log(`oauth: authorization refused for agent key ${client.id}: ${error}`)
      return this.#redirectWith(redirectUri, { error, error_description: description, state })
    }
    if (params.get('response_type') !== 'code') return fail('unsupported_response_type', 'response_type must be code')
    const challenge = params.get('code_challenge')
    if (challenge === null || params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return fail('invalid_request', 'a code_challenge with code_challenge_method S256 is required')
    }
    const resource = params.get('resource')
    if (resource !== null && resource !== this.#host.addresses.mcp) return fail('invalid_target', 'resource must be this server\'s MCP address')
    const scope = params.get('scope')
    if (scope !== null && scope !== SCOPE) return fail('invalid_scope', `the only scope is ${SCOPE}`)

    const formToken = this.#remember({ clientId: client.id, redirectUri, codeChallenge: challenge, state, expiresAt: this.#host.now() + FORM_TOKEN_LIFETIME_MS })
    return this.#consentForm(client, redirectUri, formToken)
  }

  #consentForm(client: OAuthClient, redirectUri: string, formToken: string): Response {
    const host = new URL(redirectUri).host
    return page(
      200,
      `Connect ${client.name} to spekterm`,
      `<p>The agent <strong>${escapeHtml(client.name)}</strong> asks to hand work to the spekterm of
<strong>${escapeHtml(client.memberDisplayName)}</strong> through this server, and to read the status and report of the
handoffs it sends.</p>
<p>After you answer, your browser goes back to <strong>${escapeHtml(host)}</strong>.</p>
<form method="post" action="${AUTHORIZE_PATH}">
<input type="hidden" name="form_token" value="${escapeHtml(formToken)}">
<button type="submit" name="decision" value="allow">Allow</button>
<button type="submit" name="decision" value="deny">Deny</button>
</form>`,
    )
  }

  #remember(consent: PendingConsent): string {
    const now = this.#host.now()
    for (const [token, c] of this.#consents) {
      if (c.expiresAt > now) break
      this.#consents.delete(token)
    }
    while (this.#consents.size >= MAX_FORM_TOKENS) this.#consents.delete(this.#consents.keys().next().value!)
    const token = randomBytes(32).toString('base64url')
    this.#consents.set(token, consent)
    return token
  }

  #consentAnswer(form: URLSearchParams): Response {
    const token = form.get('form_token')
    const consent = token === null ? undefined : this.#consents.get(token)
    if (token !== null) this.#consents.delete(token)
    if (consent === undefined || consent.expiresAt <= this.#host.now()) {
      return errorPage('This form was already answered or has expired. Start connecting the agent again.')
    }
    const client = oauthClient(this.#host.db, consent.clientId)
    if (client === undefined) return errorPage('This agent\'s key was revoked.')
    if (form.get('decision') !== 'allow') {
      this.#host.log(`oauth: access denied for agent key ${client.id}`)
      return this.#redirectWith(consent.redirectUri, { error: 'access_denied', state: consent.state })
    }
    const code = createCode(
      this.#host.db,
      { keyId: client.id, redirectUri: consent.redirectUri, codeChallenge: consent.codeChallenge, resource: this.#host.addresses.mcp },
      this.#host.now,
    )
    this.#host.log(`oauth: authorization code issued for agent key ${client.id}`)
    return this.#redirectWith(consent.redirectUri, { code, state: consent.state })
  }

  // -------------------------------------------------------------------------------------------------------
  // Token endpoint

  async #token(request: Request): Promise<Response> {
    if (request.method !== 'POST') return methodNotAllowed('POST')
    const form = new URLSearchParams(await request.text())
    const basic = /^Basic +(\S+) *$/i.exec(request.headers.get('authorization') ?? '')
    let clientId: string | null
    let secret: string | null
    if (basic !== null) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString('utf8')
      const colon = decoded.indexOf(':')
      const part = (s: string) => {
        try {
          return decodeURIComponent(s.replace(/\+/g, ' '))
        } catch {
          return null
        }
      }
      clientId = colon < 0 ? null : part(decoded.slice(0, colon))
      secret = colon < 0 ? null : part(decoded.slice(colon + 1))
    } else {
      clientId = form.get('client_id')
      secret = form.get('client_secret')
    }
    const client = clientId === null || secret === null ? undefined : authenticateClient(this.#host.db, clientId, secret, this.#host.now)
    if (client === undefined) {
      this.#host.log(`oauth: token request refused: ${loggableId(clientId)} failed client authentication`)
      return tokenError('invalid_client', 'client authentication failed', 401, basic !== null ? { 'www-authenticate': 'Basic realm="spekterm-server"' } : {})
    }
    const grantType = form.get('grant_type')
    const resource = form.get('resource') ?? undefined
    let outcome: GrantOutcome
    if (grantType === 'authorization_code') {
      const code = form.get('code')
      if (code === null) return tokenError('invalid_request', 'code is required')
      outcome = redeemCode(
        this.#host.db,
        { keyId: client.id, code, redirectUri: form.get('redirect_uri') ?? undefined, codeVerifier: form.get('code_verifier') ?? undefined, resource },
        this.#host.now,
      )
    } else if (grantType === 'refresh_token') {
      const refreshToken = form.get('refresh_token')
      if (refreshToken === null) return tokenError('invalid_request', 'refresh_token is required')
      outcome = refreshTokens(this.#host.db, { keyId: client.id, refreshToken, resource }, this.#host.now)
    } else {
      return tokenError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token')
    }
    if (!outcome.ok) {
      this.#host.log(`oauth: ${grantType} refused for agent key ${client.id}: ${outcome.description}`)
      return tokenError(outcome.error, outcome.description)
    }
    this.#host.log(`oauth: tokens issued for agent key ${client.id} (${grantType})`)
    return tokenAnswer(200, {
      access_token: outcome.tokens.accessToken,
      token_type: 'Bearer',
      expires_in: outcome.tokens.expiresIn,
      refresh_token: outcome.tokens.refreshToken,
      scope: SCOPE,
    })
  }
}
