/**
 * The server process (`server-connection`, `server-operation` and `phone-relay` specs): HTTP(S), `/healthz`, the
 * `/connect` and `/relay` WebSocket endpoints, the revocation sweep and shutdown.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { DEFAULT_CIPHERS } from 'node:tls'
import { fileURLToPath } from 'node:url'
import { WebSocketServer } from 'ws'
import { type Config, ConfigError, DEFAULT_RELAY_KIB_PER_SECOND, DEFAULT_RELAY_MAX_TUNNELS, agentAddresses, loadConfig } from './config.ts'
import { deleteExpiredGrants } from './agents.ts'
import { isAgentPath, serveAgentRequest } from './agent-http.ts'
import { McpEndpoint } from './mcp.ts'
import { OAuthServer } from './oauth.ts'
import { Connection, type ConnectionHost, DEFAULT_TIMINGS, type Timings } from './connection.ts'
import { type Database, openDataDir, truncateWal } from './db.ts'
import { Delivery } from './delivery.ts'
import { Feed } from './feed.ts'
import { deleteOldRecords, deleteOldReports, expireOverdue } from './handoffs.ts'
import { CLOSE_CODES, MAX_FRAME_BYTES } from './protocol.ts'
import { type Clock, getTeamName, revokedAmong } from './team.ts'
import { type TlsMaterial, loadTls } from './tls.ts'
import { Relay, type RelaySettings, type RelayTimings } from './tunnels.ts'
import type { PeerConfig } from './config.ts'
import { MAX_PEER_FRAME_BYTES, PEER_PATH, PeerHub, type PeerDialer, type PeerTimings, checkSecondaryStart, teamServers } from './peer.ts'

export const CONNECT_PATH = '/connect'
export const RELAY_PATH = '/relay'

export interface ServerOptions {
  db: Database
  tls?: TlsMaterial | null
  now?: Clock
  timings?: Partial<Timings>
  /** How often to look for devices revoked by another process. */
  sweepIntervalMs?: number
  /** How often to expire overdue handoffs and truncate the write-ahead log. */
  maintenanceIntervalMs?: number
  /** The most handoffs one member may send in any hour. */
  handoffRatePerHour?: number
  /** Relaying (phone-relay): off unless `enabled`. */
  relay?: Partial<RelaySettings>
  relayTimings?: Partial<RelayTimings>
  /** TLS 1.3 cipher preference for a server that serves TLS itself (phone-relay, design D8). */
  preferChaCha?: boolean
  /**
   * The team's other servers (server-failover): this server's role and peers, its own address and the pin it
   * advertises (its self-signed certificate's fingerprint, or null). Absent for a single server.
   */
  peer?: { config: PeerConfig; publicUrl: string; ownFingerprint: string | null; timings?: Partial<PeerTimings> }
  /**
   * Agents outside spekterm (agent-access): served when given, with the address the MCP and OAuth addresses are
   * derived from. `refuseDelayMs` (tests) shortens the wait before a refused credential's 401.
   */
  agents?: { publicUrl: string; refuseDelayMs?: number }
  /** How long shutdown waits for HTTP requests in flight (design D16); defaults to 5 seconds. */
  shutdownGraceMs?: number
  /** The `/healthz` check; throws when unhealthy. Defaults to a read of the team table. */
  healthCheck?: () => void
  log?: (message: string) => void
}

export interface RunningServer {
  readonly port: number
  /** Live connections of authenticated devices, by device id. */
  readonly devices: ReadonlyMap<string, Connection>
  readonly delivery: Delivery
  readonly feed: Feed
  readonly relay: Relay
  /** The primary's hub or the secondary's dialer; null for a single server. */
  readonly peers: PeerHub | PeerDialer | null
  /** The OAuth authorization server, when agents are on. */
  readonly oauth: OAuthServer | null
  /**
   * Runs the maintenance step now: expire overdue handoffs, delete old reports and records, push the changes,
   * truncate the write-ahead log.
   */
  maintain(): { expired: string[]; reportsDeleted: string[]; recordsDeleted: string[]; truncated: boolean }
  /**
   * Stops accepting, closes every connection with 1001, answers new HTTP requests 503, waits for the HTTP requests
   * in flight, and closes the database.
   */
  close(): Promise<void>
}

export function defaultLog(message: string): void {
  process.stdout.write(`${new Date().toISOString()} ${message}\n`)
}

export async function startServer(port: number, options: ServerOptions): Promise<RunningServer> {
  const { db } = options
  const now = options.now ?? Date.now
  const log = options.log ?? defaultLog
  const timings: Timings = { ...DEFAULT_TIMINGS, ...options.timings }
  const sweepIntervalMs = options.sweepIntervalMs ?? 5_000
  const maintenanceIntervalMs = options.maintenanceIntervalMs ?? 60_000
  const healthCheck = options.healthCheck ?? (() => void getTeamName(db))
  const delivery = new Delivery(db, now, log)
  const feed = new Feed(db, log)

  const devices = new Map<string, Connection>()
  const connections = new Set<Connection>()
  if (options.peer?.config.role === 'secondary') checkSecondaryStart(db)
  const peers =
    options.peer === undefined
      ? null
      : teamServers(
          {
            db,
            now,
            log,
            closeClients(reason) {
              for (const connection of connections) connection.close(CLOSE_CODES.GOING_AWAY, reason)
            },
          },
          options.peer.config,
          { url: options.peer.publicUrl, fp: options.peer.ownFingerprint },
          options.peer.timings,
        )
  const relay = new Relay(
    { db, now, log, desktopConnection: (deviceId) => devices.get(deviceId), unknownDevice: () => peers?.unknownDevice() ?? 'AUTH_FAILED' },
    {
      enabled: options.relay?.enabled ?? false,
      maxTunnels: options.relay?.maxTunnels ?? DEFAULT_RELAY_MAX_TUNNELS,
      kibPerSecond: options.relay?.kibPerSecond ?? DEFAULT_RELAY_KIB_PER_SECOND,
    },
    { pingIntervalMs: timings.pingIntervalMs, authTimeoutMs: timings.authTimeoutMs, refuseDelayMs: timings.refuseDelayMs, ...options.relayTimings },
  )

  const host: ConnectionHost = {
    db,
    now,
    timings,
    log,
    register(deviceId, connection) {
      const older = devices.get(deviceId)
      devices.set(deviceId, connection)
      if (older !== undefined && older !== connection) {
        older.close(CLOSE_CODES.REPLACED, 'replaced by a newer connection of this device')
      }
    },
    unregister(deviceId, connection, reason) {
      if (devices.get(deviceId) === connection) devices.delete(deviceId)
      delivery.onClosed(connection, reason)
      feed.onClosed(connection)
      relay.desktopClosed(connection)
    },
    ready(connection) {
      delivery.onReady(connection)
    },
    handoffRatePerHour: options.handoffRatePerHour ?? 30,
    handoffSent(handoffId, recipientMemberId) {
      delivery.onSent(handoffId, recipientMemberId)
    },
    handoffAcknowledged(handoffId) {
      delivery.onAcknowledged(handoffId)
    },
    subscribeStatus(connection, cursor) {
      if (cursor === null) feed.unsubscribe(connection)
      else feed.subscribe(connection, cursor)
    },
    afterRequest() {
      feed.publish()
    },
    relayEnabled: relay.settings.enabled,
    grantRevoked(grantId) {
      relay.grantRevoked(grantId)
    },
    refuseTunnel(deviceId, tunnelId) {
      relay.refuse(deviceId, tunnelId)
    },
    deviceRevoked(deviceId) {
      relay.deviceRevoked(deviceId)
    },
    servers: () => peers?.servers() ?? null,
    unknownDevice: () => peers?.unknownDevice() ?? 'AUTH_FAILED',
  }

  const agents =
    options.agents === undefined
      ? null
      : (() => {
          const addresses = agentAddresses(options.agents.publicUrl)
          const oauth = new OAuthServer({ db, now, log, addresses })
          const mcp = new McpEndpoint({
            db,
            now,
            log,
            handoffRatePerHour: options.handoffRatePerHour ?? 30,
            handoffSent: (handoffId, recipientMemberId) => delivery.onSent(handoffId, recipientMemberId),
          })
          return {
            oauth,
            host: {
              db,
              now,
              log,
              addresses,
              mcp: (request: Request, identity: Parameters<McpEndpoint['serve']>[1]) => mcp.serve(request, identity),
              oauth: (path: string, request: Request) => oauth.serve(path, request),
              ...(options.agents.refuseDelayMs === undefined ? {} : { refuseDelayMs: options.agents.refuseDelayMs }),
            },
          }
        })()

  // HTTP requests being served, so shutdown can wait for them (design D16).
  const inFlight = new Set<Promise<void>>()
  let stopping = false

  const handleRequest = (req: IncomingMessage, res: ServerResponse) => {
    if (stopping) {
      res.writeHead(503, { 'content-type': 'text/plain', connection: 'close' })
      res.end('shutting down\n')
      return
    }
    const path = new URL(req.url ?? '/', 'http://x').pathname
    if (agents !== null && isAgentPath(path)) {
      const served = serveAgentRequest(agents.host, req, res, path)
      inFlight.add(served)
      void served.finally(() => inFlight.delete(served))
      return
    }
    if (req.method === 'GET' && path === '/healthz') {
      let healthy = true
      try {
        healthCheck()
      } catch (error) {
        healthy = false
        log(`health check failed: ${(error as Error).message}`)
      }
      res.writeHead(healthy ? 200 : 503, { 'content-type': 'text/plain' })
      res.end(healthy ? 'ok\n' : 'unavailable\n')
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found\n')
  }

  const http: HttpServer =
    options.tls != null
      ? createHttpsServer(
          {
            cert: options.tls.cert,
            key: options.tls.key,
            minVersion: 'TLSv1.2',
            ...(options.preferChaCha === true
              ? { ciphers: `TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:${DEFAULT_CIPHERS}`, honorCipherOrder: true }
              : {}),
          },
          handleRequest,
        )
      : createHttpServer(handleRequest)

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES })
  // The peer links carry whole membership snapshots (server-failover, design D5).
  const peerWss = peers instanceof PeerHub ? new WebSocketServer({ noServer: true, maxPayload: MAX_PEER_FRAME_BYTES }) : null

  http.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => {})
    const path = new URL(req.url ?? '/', 'http://x').pathname
    if (path === RELAY_PATH) {
      wss.handleUpgrade(req, socket, head, (ws) => relay.attach(ws))
      return
    }
    if (path === PEER_PATH && peerWss !== null && peers instanceof PeerHub) {
      peerWss.handleUpgrade(req, socket, head, (ws) => peers.attach(ws))
      return
    }
    if (path !== CONNECT_PATH) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const connection = new Connection(ws, host)
      connections.add(connection)
      ws.on('close', () => connections.delete(connection))
    })
  })

  // Revocations written by the admin command line (another process) reach live connections here, and so do the
  // status changes it made (expiry on removing a member).
  // Tunnels outlive their desktop's /connect connection, so their devices are checked too (phone-relay, D6).
  const sweep = setInterval(() => {
    const watched = new Set([...devices.keys(), ...relay.deviceIds()])
    if (watched.size === 0) return
    try {
      for (const deviceId of revokedAmong(db, [...watched])) {
        log(`device ${deviceId} was revoked; closing its connection and tunnels`)
        // Pending tunnels of its (deleted) grants are answered GRANT_INVALID before /connect closes.
        relay.deviceRevoked(deviceId)
        devices.get(deviceId)?.close(CLOSE_CODES.REVOKED, 'device revoked')
      }
    } catch (error) {
      log(`revocation sweep failed: ${(error as Error).message}`)
    }
    feed.publish()
  }, sweepIntervalMs)

  // Expire overdue handoffs, delete old reports and records, push the changes, then truncate the WAL so cleared
  // text leaves the files (handoff-delivery design D7, handoff-return design D8).
  const step = (what: string, fn: () => string[], each: (id: string) => string): string[] => {
    try {
      const ids = fn()
      for (const id of ids) log(each(id))
      return ids
    } catch (error) {
      log(`${what} failed: ${(error as Error).message}`)
      return []
    }
  }
  const maintain = () => {
    const expired = step('expiring handoffs', () => expireOverdue(db, now), (id) => `handoff ${id} expired`)
    const reportsDeleted = step('deleting old reports', () => deleteOldReports(db, now), (id) => `report of handoff ${id} deleted`)
    const recordsDeleted = step('deleting old records', () => deleteOldRecords(db, now), (id) => `record of handoff ${id} deleted`)
    if (agents !== null) {
      try {
        deleteExpiredGrants(db, now)
      } catch (error) {
        log(`deleting expired OAuth codes and tokens failed: ${(error as Error).message}`)
      }
    }
    feed.publish()
    const truncated = truncateWal(db)
    return { expired, reportsDeleted, recordsDeleted, truncated }
  }
  const maintenance = setInterval(maintain, maintenanceIntervalMs)

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(port, () => {
      http.off('error', reject)
      resolve()
    })
  })

  if (peers !== null && 'start' in peers) peers.start()

  let closing: Promise<void> | null = null
  return {
    port: (http.address() as AddressInfo).port,
    devices,
    delivery,
    feed,
    relay,
    peers,
    oauth: agents?.oauth ?? null,
    maintain,
    close() {
      closing ??= (async () => {
        stopping = true
        delivery.closing = true
        feed.closing = true
        clearInterval(sweep)
        clearInterval(maintenance)
        const closed = new Promise<void>((resolve) => http.close(() => resolve()))
        // The relay first: pending phones are closed with 1001 and no answer, not told their desktop left.
        relay.close()
        peers?.close()
        for (const connection of connections) connection.close(CLOSE_CODES.GOING_AWAY, 'server shutting down')
        // Give peers a moment to complete the closing handshake, then drop whatever is left.
        await new Promise((resolve) => setTimeout(resolve, 200))
        for (const ws of wss.clients) ws.terminate()
        for (const ws of peerWss?.clients ?? []) ws.terminate()
        // HTTP requests in flight (an agent's tool call, a 401 held for a second) finish before the database closes.
        if (inFlight.size > 0) {
          let timer: NodeJS.Timeout | undefined
          await Promise.race([
            Promise.allSettled([...inFlight]),
            new Promise((resolve) => (timer = setTimeout(resolve, options.shutdownGraceMs ?? 5_000))),
          ])
          clearTimeout(timer)
        }
        http.closeAllConnections()
        await closed
        wss.close()
        peerWss?.close()
        if (db.isOpen) db.close()
      })()
      return closing
    },
  }
}

/** Starts the server from the environment; used by `npm start` and the container. */
export async function main(env: Record<string, string | undefined> = process.env): Promise<void> {
  let config: Config
  let tls: TlsMaterial | null = null
  try {
    config = loadConfig(env)
    if (config.tls !== null) tls = loadTls(config.tls)
  } catch (error) {
    const message = error instanceof ConfigError ? error.message : `could not load TLS certificate: ${(error as Error).message}`
    process.stderr.write(`spekterm-server: ${message}\n`)
    process.exit(1)
  }
  let db: Database
  try {
    db = openDataDir(config.dataDir)
  } catch (error) {
    process.stderr.write(`spekterm-server: ${(error as Error).message}\n`)
    process.exit(1)
  }
  let server: RunningServer
  try {
    server = await startServer(config.port, {
      db,
      tls,
      ...(config.peer === null
        ? {}
        : { peer: { config: config.peer, publicUrl: config.publicUrl!, ownFingerprint: tls?.selfSigned === true ? tls.fingerprint : null } }),
      handoffRatePerHour: config.handoffRatePerHour,
      relay: { enabled: config.relay, maxTunnels: config.relayMaxTunnels, kibPerSecond: config.relayKibPerSecond },
      ...(config.agents ? { agents: { publicUrl: config.publicUrl! } } : {}),
      preferChaCha: true,
    })
  } catch (error) {
    process.stderr.write(`spekterm-server: ${(error as Error).message}\n`)
    process.exit(1)
  }
  if (config.peer !== null) {
    defaultLog(
      config.peer.role === 'primary'
        ? `primary of ${config.peer.secondaries.length} secondar${config.peer.secondaries.length === 1 ? 'y' : 'ies'}: ${config.peer.secondaries.map((s) => s.url).join(', ')}`
        : `secondary of the primary ${config.peer.primary.url}`,
    )
  }
  if (config.relay) {
    defaultLog(
      `relaying phones: at most ${config.relayMaxTunnels} tunnels, ` +
        (config.relayKibPerSecond === 0 ? 'no throughput cap' : `${config.relayKibPerSecond} KiB/s per tunnel and direction`),
    )
  }
  if (config.agents) defaultLog(`serving agents at ${agentAddresses(config.publicUrl!).mcp}`)
  if (tls === null) {
    defaultLog(`listening on port ${server.port} without TLS; a TLS terminator (reverse proxy) is expected in front`)
  } else {
    defaultLog(`listening on port ${server.port} with TLS (${tls.selfSigned ? 'self-signed' : 'issued'} certificate ${tls.fingerprint})`)
  }
  const stop = (signal: string) => {
    defaultLog(`${signal} received; shutting down`)
    server.close().then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(`spekterm-server: shutdown failed: ${String(error)}\n`)
        process.exit(1)
      },
    )
  }
  process.once('SIGTERM', () => stop('SIGTERM'))
  process.once('SIGINT', () => stop('SIGINT'))
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main()
}
