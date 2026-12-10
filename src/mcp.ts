/**
 * The MCP endpoint's protocol layer and its three tools (`agent-access` spec, design D3, D9). The only module that
 * imports the MCP SDK.
 *
 * Each request is served by a fresh server instance. A 2025-era request (one that opens with `initialize`, or carries
 * no 2026-07-28 envelope) goes to a stateless `WebStandardStreamableHTTPServerTransport` that answers JSON; a
 * 2026-07-28 request goes to `createMcpHandler` with `legacy: 'reject'` and `responseMode: 'json'`. Nothing streams:
 * `subscriptions/listen`, which would, is refused before the handler.
 */
import {
  type AuthInfo,
  type CallToolResult,
  McpServer,
  type McpHttpHandler,
  type SdkLogger,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
} from '@modelcontextprotocol/server'
import * as z from 'zod/v4'
import type { AgentIdentity } from './agents.ts'
import type { Database } from './db.ts'
import { type ErrorCode, ProtocolError } from './errors.ts'
import { AGENT_LIST_LIMIT, agentHandoff, agentHandoffs, sendAgentHandoff, validateAgentSend } from './handoffs.ts'
import type { Clock } from './team.ts'
import { SERVER_NAME, SERVER_VERSION } from './version.ts'

/** The tools, in the order they are listed (compared with `docs/agents.md` by a test). */
export const AGENT_TOOLS = ['hand_off', 'get_handoff', 'list_handoffs'] as const

/** Every code a tool error can carry (compared with `docs/agents.md` by a test). */
export const AGENT_TOOL_ERROR_CODES = ['BAD_PARAMS', 'RATE_LIMITED', 'HANDOFF_ID_REUSED', 'RECIPIENT_UNKNOWN', 'HANDOFF_UNKNOWN', 'INTERNAL'] as const satisfies readonly ErrorCode[]

type ToolErrorCode = (typeof AGENT_TOOL_ERROR_CODES)[number]

export interface McpHost {
  db: Database
  now: Clock
  log: (message: string) => void
  handoffRatePerHour: number
  /** A handoff was stored: offer it to the member's devices. */
  handoffSent(handoffId: string, recipientMemberId: string): void
}

const HAND_OFF_DESCRIPTION = [
  "Hands a piece of work to your user's own spekterm: it appears in their spekterm inbox on their computer.",
  'Nothing runs until they read it and accept it there; they then give it to a coding agent working in one of their',
  'repositories. Write the body as a brief for that coding agent: the goal, what is known, what was decided and',
  'what to do next, self-contained, since it will not see this conversation. Give a clientId to make a retry safe:',
  'the same clientId with the same title and body answers the same handoff. Use get_handoff with the returned id',
  'later to learn whether it was accepted and to read the report once the work is done.',
].join(' ')

const GET_HANDOFF_DESCRIPTION = [
  'The status of a handoff you sent with hand_off: pending (not yet on any of their devices), delivered, taken',
  '(accepted), declined (with a reason, if they gave one), done (with the report of the work) or expired.',
].join(' ')

const LIST_HANDOFFS_DESCRIPTION = `The ${AGENT_LIST_LIMIT} most recent handoffs you sent, newest first, with their status.`

const silentLogger = (log: (message: string) => void): SdkLogger => ({
  // The SDK's diagnostics may quote request content; only fixed messages reach the log (design D15).
  debug() {},
  warn() {
    log('mcp: the protocol layer reported a warning')
  },
})

function result(value: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
}

function toolError(code: ToolErrorCode, message: string, detail?: Record<string, unknown>): CallToolResult {
  const value = { code, message, ...(detail === undefined ? {} : { detail }) }
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value }
}

function identityOf(authInfo: AuthInfo | undefined): AgentIdentity {
  const identity = authInfo?.extra?.identity as AgentIdentity | undefined
  if (identity === undefined) throw new Error('no identity')
  return identity
}

export class McpEndpoint {
  readonly #host: McpHost
  readonly #modern: McpHttpHandler
  readonly #logger: SdkLogger
  readonly #onerror: (error: Error) => void

  constructor(host: McpHost) {
    this.#host = host
    this.#logger = silentLogger(host.log)
    this.#onerror = (error) => host.log(`mcp: protocol error (${error.name})`)
    this.#modern = createMcpHandler((ctx) => this.#server(identityOf(ctx.authInfo)), {
      legacy: 'reject',
      responseMode: 'json',
      logger: this.#logger,
      onerror: this.#onerror,
    })
  }

  /** Serves one authenticated request. */
  async serve(request: Request, identity: AgentIdentity): Promise<Response> {
    const authInfo: AuthInfo = { token: '', clientId: identity.keyId, scopes: ['handoff'], extra: { identity } }
    const raw = await request.text()
    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(raw)
    } catch {
      parsedBody = undefined
    }
    const refused = refuseListen(parsedBody)
    if (refused !== null) return refused
    const rebuilt = (headers: Headers) => new Request(request.url, { method: 'POST', headers, body: raw })
    const options = parsedBody === undefined ? { authInfo } : { authInfo, parsedBody }
    if (await isLegacyRequest(rebuilt(request.headers), parsedBody)) {
      // The 2025 transport insists on both types in Accept; it never streams with enableJsonResponse (design D3).
      const headers = new Headers(request.headers)
      headers.set('accept', 'application/json, text/event-stream')
      const server = this.#server(identity)
      const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      transport.onerror = this.#onerror
      try {
        await server.connect(transport)
        return await whole(await transport.handleRequest(rebuilt(headers), options))
      } finally {
        await server.close().catch(() => {})
      }
    }
    // The Accept check was made already (design D4); the handler is told the answer is JSON, also when Accept was absent.
    const headers = new Headers(request.headers)
    headers.set('accept', 'application/json')
    return whole(await this.#modern.fetch(rebuilt(headers), options))
  }

  #server(identity: AgentIdentity): McpServer {
    const server = new McpServer(
      { name: SERVER_NAME, version: SERVER_VERSION },
      { capabilities: { tools: { listChanged: false } }, logger: this.#logger },
    )
    server.server.onerror = this.#onerror
    const run = (tool: string, fn: () => CallToolResult): CallToolResult => {
      try {
        return fn()
      } catch (error) {
        if (error instanceof ProtocolError && (AGENT_TOOL_ERROR_CODES as readonly string[]).includes(error.code)) {
          this.#host.log(`mcp: agent key ${identity.keyId} called ${tool}: ${error.code}`)
          return toolError(error.code as ToolErrorCode, error.message, error.detail)
        }
        this.#host.log(`mcp: agent key ${identity.keyId} called ${tool}: failed (${(error as Error).name})`)
        return toolError('INTERNAL', 'the server failed to answer')
      }
    }

    server.registerTool(
      'hand_off',
      {
        title: 'Hand off to my spekterm',
        description: HAND_OFF_DESCRIPTION,
        inputSchema: z.object({
          title: z.string().describe('One line naming the work (at most 200 characters).'),
          body: z.string().describe('The brief for the coding agent (at most 20,000 characters).'),
          clientId: z.string().optional().describe('Your own id for this handoff, 1–64 of A–Z a–z 0–9 _ -, to make a retry safe.'),
        }),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      },
      async (args) =>
        run('hand_off', () => {
          const request = validateAgentSend(args)
          const sent = sendAgentHandoff(this.#host.db, identity, request, this.#host.handoffRatePerHour, this.#host.now)
          this.#host.log(
            `mcp: agent key ${identity.keyId} called hand_off: handoff ${sent.handoff.id}${sent.duplicate ? ' (resend)' : ''}`,
          )
          if (!sent.duplicate) this.#host.handoffSent(sent.handoff.id, sent.recipientMemberId)
          const { id, status, sentAt, expiresAt } = sent.handoff
          return result({ id, status, sentAt, expiresAt, duplicate: sent.duplicate })
        }),
    )

    server.registerTool(
      'get_handoff',
      {
        title: 'Status of a handoff',
        description: GET_HANDOFF_DESCRIPTION,
        inputSchema: z.object({ id: z.string().describe('The id hand_off answered.') }),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args) =>
        run('get_handoff', () => {
          const view = agentHandoff(this.#host.db, identity.keyId, args.id)
          this.#host.log(`mcp: agent key ${identity.keyId} called get_handoff${view === undefined ? ': unknown handoff' : `: handoff ${view.id}`}`)
          if (view === undefined) throw new ProtocolError('HANDOFF_UNKNOWN', 'no handoff with this id was sent through this key')
          return result({ ...view })
        }),
    )

    server.registerTool(
      'list_handoffs',
      {
        title: 'Recent handoffs',
        description: LIST_HANDOFFS_DESCRIPTION,
        inputSchema: z.object({}),
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async () =>
        run('list_handoffs', () => {
          const handoffs = agentHandoffs(this.#host.db, identity.keyId)
          this.#host.log(`mcp: agent key ${identity.keyId} called list_handoffs: ${handoffs.length} handoff(s)`)
          return result({ handoffs })
        }),
    )
    return server
  }
}

/** A JSON-RPC "method not found" for `subscriptions/listen`, which would hold a stream open (design D3); else null. */
function refuseListen(body: unknown): Response | null {
  const isListen = (m: unknown) =>
    typeof m === 'object' && m !== null && (m as { method?: unknown }).method === 'subscriptions/listen'
  if (Array.isArray(body) ? !body.some(isListen) : !isListen(body)) return null
  const error = (m: unknown) => ({
    jsonrpc: '2.0',
    id: (m as { id?: unknown }).id ?? null,
    error: { code: -32601, message: 'Method not found: this server sends no notifications' },
  })
  return Response.json(Array.isArray(body) ? body.filter(isListen).map(error) : error(body))
}

/** Reads a response whole, so the server instance can be closed and nothing is streamed. */
async function whole(response: Response): Promise<Response> {
  const body = response.status === 202 || response.status === 204 ? null : await response.arrayBuffer()
  return new Response(body, { status: response.status, headers: response.headers })
}
