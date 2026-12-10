/**
 * `spekterm-server-admin` (`admin-cli` spec): the team's only management interface in v1. It works on the
 * data directory directly and may run while the server runs.
 */
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ConfigError, agentAddresses, loadConfig } from './config.ts'
import { CHATGPT_REDIRECT_URI, RedirectUriError, createAgentKey, listAgentKeys, revokeAgentKey } from './agents.ts'
import { grantsByDevice } from './relay.ts'
import { type Database, SchemaTooNewError, openDataDir } from './db.ts'
import { ProtocolError } from './errors.ts'
import {
  NotFoundError,
  cancelInvite,
  createInvite,
  getTeamName,
  listInvites,
  listMembers,
  removeMember,
  renameMember,
  revokeDevice,
  setTeamName,
} from './team.ts'
import { loadTls } from './tls.ts'
import { hasAdopted, peerLinkState } from './peer.ts'

const USAGE = `usage: spekterm-server-admin <command>

  team name [<name>]                     show or set the team name
  invite create [--member <handle>] [--expires <12h|7d>] [--pin]
                                         create an invite (for a new member, or a new device of <handle>)
  invite list                            list invites that can still be redeemed
  invite cancel <invite-id>              cancel an invite
  member list                            list members and their devices
  member rename <handle> <display name>  change a member's display name
  member remove <handle>                 remove a member and revoke all of their devices
  device revoke <device-id>              revoke one device
  agent create <handle> --name <name> [--oauth --redirect-uri <uri>... | --chatgpt [--redirect-uri <uri>]...]
                                         create a key for one of <handle>'s agents: a bearer key, or an OAuth client
  agent list                             list agent keys
  agent revoke <agent-key-id>            revoke an agent key and every token issued from it
  peer status                            show this server's role and its links to the team's other servers
  peer secret                            print a new random secret for one secondary's link

Configuration comes from the environment: DATA_DIR, PUBLIC_URL, TLS_CERT, TLS_KEY, AGENTS, PEER_*.`

class UsageError extends Error {}

export interface Io {
  out(line: string): void
  err(line: string): void
}

const HOUR = 60 * 60 * 1000

export function parseDuration(text: string): number {
  const match = /^(\d+)([hd])$/.exec(text)
  if (match === null) throw new UsageError(`--expires takes a number of hours or days, such as 12h or 7d; got "${text}"`)
  return Number(match[1]) * (match[2] === 'h' ? HOUR : 24 * HOUR)
}

function iso(ms: number | null): string {
  return ms === null ? 'never' : new Date(ms).toISOString()
}

export function inviteLink(publicUrl: string, code: string, fingerprint: string | null): string {
  const params = new URLSearchParams({ v: '1', s: publicUrl, c: code })
  if (fingerprint !== null) params.set('fp', fingerprint)
  return `spekterm://join?${params.toString()}`
}

/** How old the last exchange with a linked-to server may be before a change is said not to have reached it. */
export const STALE_EXCHANGE_MS = 2 * 60 * 1000

/**
 * The note printed after a membership change while some of the servers this one links to have not exchanged lately
 * (`admin-cli` spec, "Changes other servers have not heard of yet"; server-failover, design D14).
 */
export function peerNote(env: Record<string, string | undefined>, db: Database, now: () => number): string[] {
  const peer = loadConfig(env).peer
  if (peer === null) return []
  const stale = (address: string) => {
    const at = peerLinkState(db, address).lastExchangeAt
    return at === null || now() - at > STALE_EXCHANGE_MS
  }
  if (peer.role === 'primary') {
    const behind = peer.secondaries.filter((s) => stale(s.url)).map((s) => `secondary ${s.number} (${s.url})`)
    if (behind.length === 0) return []
    return [
      `note: ${behind.join(', ')} ${behind.length === 1 ? 'has' : 'have'} not heard of this change yet; ` +
        `${behind.length === 1 ? 'it learns' : 'they learn'} of it when ${behind.length === 1 ? 'it next reaches' : 'they next reach'} this server. ` +
        'Running the same command there applies it now.',
    ]
  }
  if (!stale(peer.primary.url)) return []
  return [
    `note: the primary (${peer.primary.url}) has not heard of this change yet, and the other secondaries learn of it ` +
      'through the primary; they learn of it when the primary next reaches this server. ' +
      'Running the same command on the primary and on each other secondary applies it now.',
  ]
}

function withDatabase<T>(env: Record<string, string | undefined>, fn: (db: Database) => T): T {
  const db = openDataDir(loadConfig(env).dataDir)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function positional(args: string[], count: number, names: string): string[] {
  if (args.length !== count) throw new UsageError(`expected ${names}`)
  return args
}

export function run(argv: string[], env: Record<string, string | undefined>, io: Io, now = Date.now): number {
  try {
    const [group, command, ...rest] = argv
    const key = `${group ?? ''} ${command ?? ''}`.trim()
    switch (key) {
      case 'team name': {
        if (rest.length === 0) {
          io.out(withDatabase(env, getTeamName))
        } else {
          const [name] = positional(rest, 1, 'one team name (quote it if it has spaces)')
          const [set, note] = withDatabase(env, (db) => [setTeamName(db, name, now), peerNote(env, db, now)] as const)
          io.out(`team name set to "${set}"`)
          for (const line of note) io.out(line)
        }
        return 0
      }
      case 'invite create': {
        const { values, positionals } = parseArgs({
          args: rest,
          options: { member: { type: 'string' }, expires: { type: 'string' }, pin: { type: 'boolean' } },
          allowPositionals: true,
        })
        if (positionals.length > 0) throw new UsageError(`unexpected argument "${positionals[0]}"`)
        const config = loadConfig(env)
        if (config.peer?.role === 'secondary') {
          throw new ConfigError('PEER_ROLE', 'invites are created on the primary; this server is a secondary')
        }
        if (config.publicUrl === null) {
          throw new ConfigError('PUBLIC_URL', 'must be set to the wss:// address clients use, so the invite can tell them where to connect')
        }
        let fingerprint: string | null = null
        if (config.tls !== null) {
          const tls = loadTls(config.tls)
          if (tls.selfSigned || values.pin === true) fingerprint = tls.fingerprint
        } else if (values.pin === true) {
          throw new UsageError('--pin needs the server to serve TLS itself (TLS_CERT and TLS_KEY)')
        }
        const lifetimeMs = values.expires === undefined ? undefined : parseDuration(values.expires)
        const options: { memberHandle?: string; lifetimeMs?: number } = {}
        if (values.member !== undefined) options.memberHandle = values.member
        if (lifetimeMs !== undefined) options.lifetimeMs = lifetimeMs
        const invite = withDatabase(env, (db) => createInvite(db, options, now))
        const what = invite.member === null ? 'a new member' : `a new device of ${invite.member.handle}`
        io.out(inviteLink(config.publicUrl, invite.code, fingerprint))
        io.out(`invite ${invite.id} for ${what}; single use; expires ${iso(invite.expiresAt)}`)
        return 0
      }
      case 'invite list': {
        positional(rest, 0, 'no arguments')
        const invites = withDatabase(env, (db) => listInvites(db, now))
        if (invites.length === 0) io.out('no open invites')
        for (const i of invites) {
          const what = i.kind === 'member' ? 'new member' : `device of ${i.memberHandle}`
          io.out(`${i.id}  ${what}  created ${iso(i.createdAt)}  expires ${iso(i.expiresAt)}`)
        }
        return 0
      }
      case 'invite cancel': {
        const [id] = positional(rest, 1, 'an invite id')
        withDatabase(env, (db) => cancelInvite(db, id!, now))
        io.out(`invite ${id} cancelled`)
        return 0
      }
      case 'member list': {
        positional(rest, 0, 'no arguments')
        const { members, grants } = withDatabase(env, (db) => ({ members: listMembers(db), grants: grantsByDevice(db) }))
        if (members.length === 0) io.out('no members')
        for (const m of members) {
          io.out(`${m.handle}  "${m.displayName}"  ${m.id}  joined ${iso(m.createdAt)}`)
          if (m.devices.length === 0) io.out('    (no devices)')
          for (const d of m.devices) {
            io.out(`    ${d.id}  "${d.name}"  joined ${iso(d.createdAt)}  last seen ${iso(d.lastSeenAt)}`)
            for (const g of grants.get(d.id) ?? []) {
              io.out(`        relay grant ${g.id}  "${g.name}"  created ${iso(g.createdAt)}  last used ${iso(g.lastUsedAt ?? null)}`)
            }
          }
        }
        return 0
      }
      case 'member rename': {
        const [handle, displayName] = positional(rest, 2, 'a handle and a display name')
        const [member, note] = withDatabase(env, (db) => [renameMember(db, handle!, displayName, now), peerNote(env, db, now)] as const)
        io.out(`${member.handle} is now "${member.displayName}"`)
        for (const line of note) io.out(line)
        return 0
      }
      case 'member remove': {
        const [handle] = positional(rest, 1, 'a handle')
        const [revoked, note] = withDatabase(env, (db) => [removeMember(db, handle!, now), peerNote(env, db, now)] as const)
        io.out(`${handle} removed; ${revoked.length} device(s) revoked`)
        for (const line of note) io.out(line)
        return 0
      }
      case 'device revoke': {
        const [id] = positional(rest, 1, 'a device id')
        const note = withDatabase(env, (db) => {
          revokeDevice(db, id!, now)
          return peerNote(env, db, now)
        })
        io.out(`device ${id} revoked`)
        for (const line of note) io.out(line)
        return 0
      }
      case 'agent create': {
        const { values, positionals } = parseArgs({
          args: rest,
          options: {
            name: { type: 'string' },
            oauth: { type: 'boolean' },
            chatgpt: { type: 'boolean' },
            'redirect-uri': { type: 'string', multiple: true },
          },
          allowPositionals: true,
        })
        const [handle] = positional(positionals, 1, 'a handle')
        if (values.name === undefined) throw new UsageError('--name is required: the agent\'s name, such as ChatGPT or Codex')
        const oauth = values.oauth === true || values.chatgpt === true
        const redirectUris = [...(values.chatgpt === true ? [CHATGPT_REDIRECT_URI] : []), ...(values['redirect-uri'] ?? [])]
        if (!oauth && redirectUris.length > 0) {
          throw new UsageError('--redirect-uri needs --oauth or --chatgpt: a bearer key has no redirect URIs')
        }
        if (oauth && redirectUris.length === 0) throw new UsageError('--oauth needs at least one --redirect-uri')
        const config = loadConfig(env)
        if (config.publicUrl === null) {
          throw new ConfigError('PUBLIC_URL', 'must be set to the wss:// address clients use, so the agent can be told where to connect')
        }
        const addresses = agentAddresses(config.publicUrl)
        let key
        try {
          key = withDatabase(env, (db) =>
            createAgentKey(db, { handle: handle!, name: values.name, kind: oauth ? 'oauth' : 'bearer', redirectUris }, now),
          )
        } catch (error) {
          if (error instanceof ProtocolError && error.detail?.field === 'name') throw new UsageError(`--${error.message}`)
          throw error
        }
        io.out(`agent key ${key.id} for ${key.member.handle}'s agent "${key.name}" (${oauth ? 'OAuth client' : 'bearer key'})`)
        if (oauth) {
          io.out(`client id:              ${key.id}`)
          io.out(`client secret:          ${key.secret}`)
          io.out(`MCP address:            ${addresses.mcp}`)
          io.out(`authorization endpoint: ${addresses.issuer}/oauth/authorize`)
          io.out(`token endpoint:         ${addresses.issuer}/oauth/token`)
          for (const uri of key.redirectUris) io.out(`redirect URI:           ${uri}`)
        } else {
          io.out(`id:          ${key.id}`)
          io.out(`secret:      ${key.secret}`)
          io.out(`bearer key:  ${key.id}.${key.secret}`)
          io.out(`MCP address: ${addresses.mcp}`)
        }
        io.out('The secret is shown only now. Give it to the agent and keep no other copy.')
        if (!config.agents) io.out('note: AGENTS is not on; the server does not serve agents until it is set to on.')
        return 0
      }
      case 'agent list': {
        positional(rest, 0, 'no arguments')
        const keys = withDatabase(env, listAgentKeys)
        if (keys.length === 0) io.out('no agent keys')
        for (const k of keys) {
          io.out(`${k.id}  ${k.memberHandle}  "${k.name}"  ${k.kind}  created ${iso(k.createdAt)}  last used ${iso(k.lastUsedAt)}`)
          for (const uri of k.redirectUris) io.out(`    redirect URI ${uri}`)
        }
        return 0
      }
      case 'agent revoke': {
        const [id] = positional(rest, 1, 'an agent key id')
        withDatabase(env, (db) => revokeAgentKey(db, id!, now))
        io.out(`agent key ${id} revoked`)
        return 0
      }
      case 'peer secret': {
        positional(rest, 0, 'no arguments')
        io.out(randomBytes(32).toString('base64url'))
        return 0
      }
      case 'peer status': {
        positional(rest, 0, 'no arguments')
        const peer = loadConfig(env).peer
        if (peer === null) {
          io.out('this server has no peers (PEER_ROLE is not set)')
          return 0
        }
        withDatabase(env, (db) => {
          const teamId = (db.prepare('SELECT team_id FROM team WHERE id = 1').get() as { team_id: string }).team_id
          const pending = (db.prepare("SELECT count(*) AS n FROM handoffs WHERE status = 'pending'").get() as { n: number }).n
          io.out(`role ${peer.role}; team ${teamId}`)
          const describe = (label: string, address: string, linked: boolean) => {
            const state = peerLinkState(db, address)
            io.out(`${label} ${address}: ${linked ? 'linked' : 'not linked'}`)
            io.out(`    last exchange ${state.lastExchangeAt === null ? 'none' : iso(state.lastExchangeAt)}`)
            io.out(`    last error ${state.lastError === null ? 'none' : `${iso(state.lastErrorAt)} ${state.lastError}`}`)
          }
          if (peer.role === 'primary') {
            for (const s of peer.secondaries) describe(`secondary ${s.number}`, s.url, peerLinkState(db, s.url).linked)
          } else {
            describe('primary', peer.primary.url, hasAdopted(db))
          }
          io.out(`${pending} handoff(s) pending on this server`)
        })
        return 0
      }
      case 'help':
      case '':
        io.out(USAGE)
        return group === 'help' ? 0 : 2
      default:
        throw new UsageError(`unknown command "${argv.join(' ')}"`)
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`spekterm-server-admin: ${error.message}`)
      io.err(USAGE)
      return 2
    }
    if (
      error instanceof NotFoundError ||
      error instanceof ProtocolError ||
      error instanceof ConfigError ||
      error instanceof SchemaTooNewError ||
      error instanceof RedirectUriError ||
      error instanceof RangeError ||
      (error instanceof TypeError && (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS') === true)
    ) {
      io.err(`spekterm-server-admin: ${error.message}`)
      return 1
    }
    io.err(`spekterm-server-admin: ${(error as Error).message ?? String(error)}`)
    return 1
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = run(process.argv.slice(2), process.env, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  })
}
