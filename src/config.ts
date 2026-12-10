/** Configuration read from the environment (`server-operation` spec). */
export interface Config {
  port: number
  dataDir: string
  /** `wss://host[:port]`, no path, no trailing slash; null when not set. */
  publicUrl: string | null
  tls: { certPath: string; keyPath: string } | null
  /** The most handoffs one member may send in any hour. */
  handoffRatePerHour: number
  /** Whether the server relays phones to their desktops (`RELAY`; phone-relay). */
  relay: boolean
  /** The most relay tunnels at once, open or pending. */
  relayMaxTunnels: number
  /** The most KiB per second each direction of a tunnel carries; 0 means no cap. */
  relayKibPerSecond: number
  /** The team's other servers (`PEER_*`; server-failover), or null for a single server. */
  peer: PeerConfig | null
  /** Whether agents outside spekterm may connect over MCP (`AGENTS`; agent-access). Requires `publicUrl`. */
  agents: boolean
}

/** The addresses agents use (agent-access, design D5): derived from `PUBLIC_URL`, never from a request. */
export interface AgentAddresses {
  /** The OAuth issuer and the server's own origin: `PUBLIC_URL` with `wss` replaced by `https`. */
  issuer: string
  /** The MCP endpoint, which is also the OAuth resource: the issuer followed by `/mcp`. */
  mcp: string
}

export function agentAddresses(publicUrl: string): AgentAddresses {
  const issuer = `https://${publicUrl.slice('wss://'.length)}`
  return { issuer, mcp: `${issuer}/mcp` }
}

/** A server this one links to: its address, its certificate pin (upper case) and the secret for the link. */
export interface PeerEndpoint {
  url: string
  fp: string | null
  secret: string
}

export type PeerConfig =
  | { role: 'primary'; secondaries: Array<PeerEndpoint & { number: number }> }
  | { role: 'secondary'; primary: PeerEndpoint }

/** The most secondaries a primary may have (server-failover, design D2). */
export const MAX_SECONDARIES = 8

/** Defaults measured on a Synology DS218j (phone-relay, design D8). */
export const DEFAULT_RELAY_MAX_TUNNELS = 32
export const DEFAULT_RELAY_KIB_PER_SECOND = 512

export class ConfigError extends Error {
  readonly variable: string
  constructor(variable: string, message: string) {
    super(`${variable}: ${message}`)
    this.variable = variable
  }
}

type Env = Record<string, string | undefined>

function nonEmpty(env: Env, name: string): string | undefined {
  const value = env[name]
  return value === undefined || value.trim() === '' ? undefined : value.trim()
}

export function parsePort(raw: string | undefined): number {
  if (raw === undefined) return 8080
  if (!/^\d+$/.test(raw)) throw new ConfigError('PORT', `must be a port number, got "${raw}"`)
  const port = Number(raw)
  if (port < 1 || port > 65535) throw new ConfigError('PORT', `must be between 1 and 65535, got ${port}`)
  return port
}

export function parseRate(raw: string | undefined): number {
  if (raw === undefined) return 30
  if (!/^\d+$/.test(raw)) throw new ConfigError('HANDOFF_RATE_PER_HOUR', `must be a whole number, got "${raw}"`)
  const rate = Number(raw)
  if (rate < 1 || rate > 10000) {
    throw new ConfigError('HANDOFF_RATE_PER_HOUR', `must be between 1 and 10000, got ${rate}`)
  }
  return rate
}

function parseWhole(variable: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw)) throw new ConfigError(variable, `must be a whole number, got "${raw}"`)
  const value = Number(raw)
  if (value < min || value > max) throw new ConfigError(variable, `must be between ${min} and ${max}, got ${value}`)
  return value
}

export function parseRelay(raw: string | undefined): boolean {
  if (raw === undefined) return false
  if (raw === 'on') return true
  if (raw === 'off') return false
  throw new ConfigError('RELAY', `must be "on" or "off", got "${raw}"`)
}

export function parseAgents(raw: string | undefined, publicUrl: string | null): boolean {
  if (raw === undefined || raw === 'off') return false
  if (raw !== 'on') throw new ConfigError('AGENTS', `must be "on" or "off", got "${raw}"`)
  if (publicUrl === null) throw new ConfigError('PUBLIC_URL', 'must be set when AGENTS is on, so agents are given the right addresses')
  return true
}

export function parsePublicUrl(raw: string | undefined, variable = 'PUBLIC_URL'): string | null {
  if (raw === undefined) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new ConfigError(variable, `is not a valid address: "${raw}"`)
  }
  if (url.protocol !== 'wss:') {
    throw new ConfigError(variable, `must start with wss://, got "${raw}"`)
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigError(variable, 'must not carry a user name or password')
  }
  if (url.pathname !== '/' && url.pathname !== '') {
    throw new ConfigError(variable, `must not carry a path, got "${url.pathname}"`)
  }
  if (url.search !== '' || url.hash !== '') {
    throw new ConfigError(variable, 'must not carry a query or fragment')
  }
  return `wss://${url.host}`
}

function parseFingerprint(variable: string, raw: string | undefined): string | null {
  if (raw === undefined) return null
  if (!/^[0-9A-Fa-f]{64}$/.test(raw)) throw new ConfigError(variable, 'must be 64 hexadecimal digits')
  return raw.toUpperCase()
}

function parseSecret(variable: string, raw: string | undefined): string {
  if (raw === undefined) throw new ConfigError(variable, 'must be set')
  if (raw.length < 32 || /\s/.test(raw)) throw new ConfigError(variable, 'must be at least 32 characters without white space')
  return raw
}

const NUMBERED = /^PEER_(\d+)_(URL|FP|SECRET)$/

/** `PEER_*` (`server-operation` spec; server-failover, design D4). */
export function parsePeer(env: Env, publicUrl: string | null): PeerConfig | null {
  const role = nonEmpty(env, 'PEER_ROLE')
  const set = (name: string) => nonEmpty(env, name) !== undefined
  const numbered = Object.keys(env)
    .filter((name) => NUMBERED.test(name) && set(name))
    .sort((a, b) => {
      const [, na, ka] = NUMBERED.exec(a)!
      const [, nb, kb] = NUMBERED.exec(b)!
      const kinds = ['URL', 'FP', 'SECRET']
      return Number(na) - Number(nb) || kinds.indexOf(ka!) - kinds.indexOf(kb!)
    })
  const single = ['PEER_URL', 'PEER_FP', 'PEER_SECRET'].filter(set)
  if (role === undefined) {
    const stray = [...single, ...numbered][0]
    if (stray !== undefined) throw new ConfigError('PEER_ROLE', `must be set when ${stray} is set`)
    return null
  }
  if (role !== 'primary' && role !== 'secondary') {
    throw new ConfigError('PEER_ROLE', `must be "primary" or "secondary", got "${role}"`)
  }
  if (publicUrl === null) throw new ConfigError('PUBLIC_URL', 'must be set when PEER_ROLE is set')
  if (role === 'secondary') {
    if (numbered.length > 0) throw new ConfigError(numbered[0]!, 'is for a primary; a secondary takes PEER_URL')
    const url = parsePublicUrl(nonEmpty(env, 'PEER_URL'), 'PEER_URL')
    if (url === null) throw new ConfigError('PEER_URL', 'must be set on a secondary')
    if (url === publicUrl) throw new ConfigError('PEER_URL', 'must be the primary\'s address, not this server\'s')
    return {
      role,
      primary: { url, fp: parseFingerprint('PEER_FP', nonEmpty(env, 'PEER_FP')), secret: parseSecret('PEER_SECRET', nonEmpty(env, 'PEER_SECRET')) },
    }
  }
  if (single.length > 0) throw new ConfigError(single[0]!, 'is for a secondary; a primary takes PEER_1_URL and so on')
  const numbers = new Set<number>()
  for (const name of numbered) {
    const n = Number(NUMBERED.exec(name)![1])
    if (!Number.isInteger(n) || n < 1 || n > MAX_SECONDARIES || String(n) !== NUMBERED.exec(name)![1]) {
      throw new ConfigError(name, `secondaries are numbered from 1 to ${MAX_SECONDARIES}`)
    }
    numbers.add(n)
  }
  const sorted = [...numbers].sort((a, b) => a - b)
  if (sorted.length === 0) throw new ConfigError('PEER_1_URL', 'must be set on a primary')
  const secondaries: Array<PeerEndpoint & { number: number }> = []
  for (let i = 0; i < sorted.length; i++) {
    const n = sorted[i]!
    if (n !== i + 1) throw new ConfigError(`PEER_${n}_URL`, `secondaries are numbered without gaps; PEER_${i + 1}_URL is missing`)
    const url = parsePublicUrl(nonEmpty(env, `PEER_${n}_URL`), `PEER_${n}_URL`)
    if (url === null) throw new ConfigError(`PEER_${n}_URL`, `must be set with PEER_${n}_SECRET and PEER_${n}_FP`)
    const secret = parseSecret(`PEER_${n}_SECRET`, nonEmpty(env, `PEER_${n}_SECRET`))
    if (url === publicUrl) throw new ConfigError(`PEER_${n}_URL`, 'must be a secondary\'s address, not this server\'s')
    if (secondaries.some((s) => s.url === url)) throw new ConfigError(`PEER_${n}_URL`, 'is the address of another secondary')
    if (secondaries.some((s) => s.secret === secret)) throw new ConfigError(`PEER_${n}_SECRET`, 'is the secret of another secondary')
    secondaries.push({ number: n, url, fp: parseFingerprint(`PEER_${n}_FP`, nonEmpty(env, `PEER_${n}_FP`)), secret })
  }
  return { role, secondaries }
}

export function loadConfig(env: Env = process.env): Config {
  const certPath = nonEmpty(env, 'TLS_CERT')
  const keyPath = nonEmpty(env, 'TLS_KEY')
  if (certPath !== undefined && keyPath === undefined) {
    throw new ConfigError('TLS_KEY', 'must be set when TLS_CERT is set')
  }
  if (keyPath !== undefined && certPath === undefined) {
    throw new ConfigError('TLS_CERT', 'must be set when TLS_KEY is set')
  }
  const publicUrl = parsePublicUrl(nonEmpty(env, 'PUBLIC_URL'))
  return {
    port: parsePort(nonEmpty(env, 'PORT')),
    dataDir: nonEmpty(env, 'DATA_DIR') ?? '/data',
    publicUrl,
    tls: certPath !== undefined && keyPath !== undefined ? { certPath, keyPath } : null,
    handoffRatePerHour: parseRate(nonEmpty(env, 'HANDOFF_RATE_PER_HOUR')),
    relay: parseRelay(nonEmpty(env, 'RELAY')),
    relayMaxTunnels: parseWhole('RELAY_MAX_TUNNELS', nonEmpty(env, 'RELAY_MAX_TUNNELS'), DEFAULT_RELAY_MAX_TUNNELS, 1, 1000),
    relayKibPerSecond: parseWhole('RELAY_KIB_PER_SECOND', nonEmpty(env, 'RELAY_KIB_PER_SECOND'), DEFAULT_RELAY_KIB_PER_SECOND, 0, 1048576),
    peer: parsePeer(env, publicUrl),
    agents: parseAgents(nonEmpty(env, 'AGENTS'), publicUrl),
  }
}
