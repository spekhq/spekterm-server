/**
 * The HTTP paths of `agent-access` (design D4): `/mcp`, `/oauth/authorize`, `/oauth/token` and the `/.well-known/`
 * metadata documents, and the adapter between Node's request and response and the standard `Request`/`Response`
 * that the MCP SDK and the OAuth endpoints work on. Nothing here streams: every answer is a whole body.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { type AgentIdentity, authenticateBearer, presentedKeyId } from './agents.ts'
import type { AgentAddresses } from './config.ts'
import type { Database } from './db.ts'
import type { Clock } from './team.ts'

/** The largest request body read, as a `/connect` frame (design D4). */
export const MAX_AGENT_BODY_BYTES = 256 * 1024
/** How long a refused credential waits before its 401, as a failed `/connect` authentication does (design D7). */
export const AUTH_REFUSE_DELAY_MS = 1000

export const MCP_PATH = '/mcp'
export const AUTHORIZE_PATH = '/oauth/authorize'
export const TOKEN_PATH = '/oauth/token'
export const PROTECTED_RESOURCE_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']
export const AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server'

export interface AgentHttpHost {
  db: Database
  now: Clock
  log: (message: string) => void
  addresses: AgentAddresses
  /** Serves an authenticated MCP request. */
  mcp(request: Request, identity: AgentIdentity): Promise<Response>
  /** Serves an OAuth path or a metadata document; undefined for a path that is not one. */
  oauth(path: string, request: Request): Promise<Response> | undefined
  /** How long a refused credential waits; defaults to one second. */
  refuseDelayMs?: number
}

function text(status: number, body: string, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } })
}

/** Whether an `Accept` header lets the answer be JSON: absent, or naming `application/json`, `application/*` or `*\/*`. */
export function acceptsJson(accept: string | null): boolean {
  if (accept === null) return true
  return accept
    .split(',')
    .map((part) => part.split(';')[0]!.trim().toLowerCase())
    .some((type) => type === 'application/json' || type === 'application/*' || type === '*/*')
}

/** The origin for the log: only a value that parses as a URL and is its own origin, cut to 200 characters (design D8). */
export function loggableOrigin(origin: string): string {
  try {
    if (new URL(origin).origin === origin) return origin.slice(0, 200)
  } catch {}
  return 'invalid origin'
}

/** Reads a whole body up to a limit; null when it is larger (the rest is not read). */
function readBody(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > limit) {
    req.pause()
    return Promise.resolve(null)
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    const onData = (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        req.off('data', onData)
        req.pause()
        resolve(null)
        return
      }
      chunks.push(chunk)
    }
    req.on('data', onData)
    req.once('end', () => resolve(Buffer.concat(chunks)))
    req.once('error', reject)
  })
}

function toRequest(req: IncomingMessage, url: string, body: Buffer | null): Request {
  const headers = new Headers()
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) for (const v of value) headers.append(name, v)
    else headers.set(name, value)
  }
  return new Request(url, {
    method: req.method ?? 'GET',
    headers,
    ...(body === null || req.method === 'GET' || req.method === 'HEAD' ? {} : { body: new Uint8Array(body) }),
  })
}

async function send(res: ServerResponse, response: Response, close = false): Promise<void> {
  const body = Buffer.from(await response.arrayBuffer())
  const headers: Record<string, string | string[]> = {}
  response.headers.forEach((value, name) => {
    if (name === 'set-cookie') return
    headers[name] = value
  })
  headers['content-length'] = String(body.length)
  if (close) headers.connection = 'close'
  res.writeHead(response.status, headers)
  res.end(body)
}

export function isAgentPath(path: string): boolean {
  return (
    path === MCP_PATH ||
    path === AUTHORIZE_PATH ||
    path === TOKEN_PATH ||
    path === AUTHORIZATION_SERVER_PATH ||
    PROTECTED_RESOURCE_PATHS.includes(path)
  )
}

/**
 * Serves one request on an agent path (`isAgentPath`). Resolves once the answer is written. Never throws: a failure
 * is logged with a fixed message and answered 500.
 */
export async function serveAgentRequest(host: AgentHttpHost, req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const arrived = Date.now()
  const url = `${host.addresses.issuer}${req.url ?? '/'}`
  try {
    if (path !== MCP_PATH) {
      const hasBody = req.method === 'POST'
      const body = hasBody ? await readBody(req, MAX_AGENT_BODY_BYTES) : null
      if (hasBody && body === null) return await send(res, text(413, 'request body too large\n'), true)
      const answer = host.oauth(path, toRequest(req, url, body))
      return await send(res, answer === undefined ? text(404, 'not found\n') : await answer)
    }
    if (req.method !== 'POST') return await send(res, text(405, 'method not allowed\n', { allow: 'POST' }))
    if (!acceptsJson(req.headers.accept ?? null)) return await send(res, text(406, 'this endpoint answers application/json\n'))
    const origin = req.headers.origin
    if (origin !== undefined && origin !== new URL(host.addresses.issuer).origin) {
      host.log(`mcp: refused a request from origin ${loggableOrigin(origin)}`)
      return await send(res, text(403, 'origin not allowed\n'))
    }
    const body = await readBody(req, MAX_AGENT_BODY_BYTES)
    if (body === null) return await send(res, text(413, 'request body too large\n'), true)
    const identity = authenticate(host, req.headers.authorization)
    if (identity === undefined) {
      const wait = arrived + (host.refuseDelayMs ?? AUTH_REFUSE_DELAY_MS) - Date.now()
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      return await send(
        res,
        text(401, 'a bearer key or an access token is required\n', {
          'www-authenticate': `Bearer resource_metadata="${host.addresses.issuer}${PROTECTED_RESOURCE_PATHS[1]}"`,
        }),
      )
    }
    return await send(res, await host.mcp(toRequest(req, url, body), identity))
  } catch (error) {
    host.log(`agent request on ${path} failed: ${(error as Error).name}`)
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' })
      res.end('internal error\n')
    } else {
      res.destroy()
    }
  }
}

function authenticate(host: AgentHttpHost, authorization: string | undefined): AgentIdentity | undefined {
  const match = authorization === undefined ? null : /^Bearer +(\S+) *$/i.exec(authorization)
  if (match === null) {
    host.log('mcp: refused a request without a bearer credential')
    return undefined
  }
  const value = match[1]!
  const identity = authenticateBearer(host.db, value, host.addresses.mcp, host.now)
  if (identity === undefined) {
    const id = presentedKeyId(value)
    host.log(id === null ? 'mcp: refused an invalid credential' : `mcp: refused an invalid credential for agent key ${id}`)
  }
  return identity
}
