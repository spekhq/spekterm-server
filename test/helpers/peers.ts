/** A primary and its secondaries, each a server on its own data directory and certificate, linked over TLS. */
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
import type { PeerConfig } from '../../src/config.ts'
import { DATABASE_FILE, type Database, openDataDir } from '../../src/db.ts'
import type { PeerTimings } from '../../src/peer.ts'
import { type RunningServer, type ServerOptions, startServer } from '../../src/server.ts'
import { type TlsMaterial, loadTls } from '../../src/tls.ts'
import { makeSelfSigned } from './certs.ts'
import { tempDir } from './db.ts'
import { freePort } from './process.ts'
import { FAST } from './server.ts'

export const FAST_PEER: Partial<PeerTimings> = {
  authTimeoutMs: 500,
  refuseDelayMs: 50,
  changeCheckMs: 100,
  periodicMs: 2_000,
  answerTimeoutMs: 1_000,
  dialTimeoutMs: 1_000,
  backoffStartMs: 50,
  backoffMaxMs: 300,
  stableMs: 1_000,
  refusedRetryMs: 300,
}

export interface Node {
  name: string
  dir: string
  dbPath: string
  port: number
  url: string
  connectUrl: string
  tls: TlsMaterial
  secret: string
  logs: string[]
  db: Database | null
  server: RunningServer | null
}

export interface Team {
  primary: Node
  secondaries: Node[]
  /** Starts (or restarts) a node with its peer configuration; `peer` in `extra` replaces the configuration. */
  start(node: Node, extra?: Partial<ServerOptions>, timings?: Partial<PeerTimings>): Promise<RunningServer>
  stop(node: Node): Promise<void>
  configOf(node: Node): PeerConfig
}

/** Makes the nodes; starts nothing. Secondary n's secret is `secret-n` padded to 32 characters. */
export async function makeTeam(t: { after: (fn: () => Promise<void> | void) => void }, secondaries = 1): Promise<Team> {
  const root = tempDir(t)
  const node = async (name: string, secret: string): Promise<Node> => {
    const dir = join(root, name)
    mkdirSync(dir)
    const port = await freePort()
    const tls = loadTls(makeSelfSigned(dir))
    return {
      name,
      dir,
      dbPath: join(dir, DATABASE_FILE),
      port,
      url: `wss://127.0.0.1:${port}`,
      connectUrl: `wss://127.0.0.1:${port}/connect`,
      tls,
      secret,
      logs: [],
      db: null,
      server: null,
    }
  }
  const primary = await node('primary', '')
  const seconds: Node[] = []
  for (let n = 1; n <= secondaries; n++) seconds.push(await node(`secondary${n}`, `secret-${n}`.padEnd(32, '-')))
  const configOf = (n: Node): PeerConfig =>
    n === primary
      ? { role: 'primary', secondaries: seconds.map((s, i) => ({ number: i + 1, url: s.url, fp: s.tls.fingerprint, secret: s.secret })) }
      : { role: 'secondary', primary: { url: primary.url, fp: primary.tls.fingerprint, secret: n.secret } }
  const team: Team = {
    primary,
    secondaries: seconds,
    configOf,
    async start(n, extra = {}, timings = {}) {
      if (n.server !== null) throw new Error(`${n.name} is running`)
      n.db = openDataDir(n.dir)
      try {
        n.server = await startServer(n.port, {
          db: n.db,
          tls: n.tls,
          ...FAST,
          log: (m) => n.logs.push(m),
          peer: { config: configOf(n), publicUrl: n.url, ownFingerprint: n.tls.fingerprint, timings: { ...FAST_PEER, ...timings } },
          ...extra,
        })
      } catch (error) {
        n.db.close()
        n.db = null
        throw error
      }
      return n.server
    },
    async stop(n) {
      const server = n.server
      n.server = null
      n.db = null
      await server?.close()
    },
  }
  t.after(async () => {
    for (const n of [primary, ...seconds]) await team.stop(n)
  })
  return team
}

/** Waits until `check` returns true, polling every 25 ms, or fails after `ms`. */
export async function until(check: () => boolean, ms = 5_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

/** TLS options for a test client of a node's self-signed certificate. */
export const TLS_CLIENT = { rejectUnauthorized: false }
