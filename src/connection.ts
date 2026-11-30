/**
 * One WebSocket connection's state machine (`server-connection` spec): the authentication window, dispatch
 * through the operation registry, refusal before authentication, keepalive.
 */
import type { WebSocket } from 'ws'
import type { Database } from './db.ts'
import { type ErrorCode, ProtocolError } from './errors.ts'
import { CLOSE_CODES, OPERATIONS, type OperationContext, parseFrame } from './protocol.ts'
import type { CloseReason, DeliveryTarget } from './delivery.ts'
import type { FeedTarget } from './feed.ts'
import { type Clock, type Identity, type UnknownDeviceCode, isDeviceActive, touchDevice } from './team.ts'
import type { ServerEntry } from './peer.ts'

export interface Timings {
  /** How long a connection may stay unauthenticated. */
  authTimeoutMs: number
  /** How long after an error answer before authentication the connection is closed. */
  refuseDelayMs: number
  /** Interval between pings. */
  pingIntervalMs: number
  /** Minimum time between two writes of a device's last-seen time on pong. */
  lastSeenWriteMs: number
}

export const DEFAULT_TIMINGS: Timings = {
  authTimeoutMs: 10_000,
  refuseDelayMs: 1_000,
  pingIntervalMs: 30_000,
  lastSeenWriteMs: 25_000,
}

export interface ConnectionHost {
  db: Database
  now: Clock
  timings: Timings
  log(message: string): void
  /** The connection authenticated as a device; the host closes any older connection of that device. */
  register(deviceId: string, connection: Connection): void
  /** The connection closed; the host forgets it if it is still the device's current connection. */
  unregister(deviceId: string, connection: Connection, reason: CloseReason): void
  /** The answer to the connection's successful join or hello has been sent. */
  ready(connection: Connection): void
  /** Settings and hooks operations use. */
  handoffRatePerHour: number
  relayEnabled: boolean
  grantRevoked(grantId: string): void
  refuseTunnel(deviceId: string, tunnelId: string): void
  deviceRevoked(deviceId: string): void
  handoffSent(handoffId: string, recipientMemberId: string): void
  handoffAcknowledged(handoffId: string): void
  /** Subscribes the connection to its member's status events from `cursor`, or ends it (null). */
  subscribeStatus(connection: Connection, cursor: number | null): void
  /** An authenticated request was answered (successfully or not); push the status changes it may have made. */
  afterRequest(): void
  /** The team's servers, or null for a single server (server-failover). */
  servers(): ServerEntry[] | null
  unknownDevice(): UnknownDeviceCode
}

type State = 'pending' | 'refusing' | 'authenticated' | 'closed'

export class Connection implements DeliveryTarget, FeedTarget {
  readonly #ws: WebSocket
  readonly #host: ConnectionHost
  #state: State = 'pending'
  #deviceId: string | null = null
  #memberId: string | null = null
  readonly offered = new Set<string>()
  #authTimer: NodeJS.Timeout | undefined
  #pingTimer: NodeJS.Timeout | undefined
  #refuseTimer: NodeJS.Timeout | undefined
  #awaitingPong = false
  #lastSeenWrite = 0
  #ready = false

  constructor(ws: WebSocket, host: ConnectionHost) {
    this.#ws = ws
    this.#host = host
    ws.on('error', (error) => host.log(`connection error: ${error.message}`))
    ws.on('message', (data, isBinary) => this.#onMessage(data, isBinary))
    ws.on('pong', () => this.#onPong())
    ws.on('close', () => this.#onClose())
    this.#authTimer = setTimeout(() => this.close(CLOSE_CODES.AUTH_TIMEOUT, 'not authenticated in time'), host.timings.authTimeoutMs)
    this.#pingTimer = setInterval(() => this.#ping(), host.timings.pingIntervalMs)
  }

  get deviceId(): string | null {
    return this.#deviceId
  }

  get memberId(): string | null {
    return this.#memberId
  }

  /** The answer to its join or hello has been sent and it is still open: events may be sent to it. */
  get ready(): boolean {
    return this.#ready && this.#state === 'authenticated'
  }

  sendEvent(kind: string, data: unknown): void {
    this.#send({ t: 'evt', k: kind, d: data })
  }

  /** Closes the connection because its device was found revoked. */
  closeRevoked(): void {
    this.close(CLOSE_CODES.REVOKED, 'device revoked')
  }

  /** Closes the connection because the server could not bring its status events up to date. */
  closeInternal(): void {
    this.close(CLOSE_CODES.INTERNAL_ERROR, 'internal error')
  }

  #stillActive(): boolean {
    if (this.#deviceId === null) return false
    try {
      return isDeviceActive(this.#host.db, this.#deviceId)
    } catch (error) {
      this.#host.log(`could not check device ${this.#deviceId}: ${(error as Error).message}`)
      return true
    }
  }

  close(code: number, reason = ''): void {
    if (this.#state === 'closed') return
    this.#stopTimers()
    this.#ws.close(code, reason)
    this.#markClosed(code === CLOSE_CODES.REPLACED ? 'replaced' : 'other')
  }

  /** Ends the connection without a closing handshake (shutdown of a dead peer). */
  terminate(): void {
    this.#stopTimers()
    this.#ws.terminate()
    this.#markClosed('other')
  }

  #markClosed(reason: CloseReason): void {
    if (this.#state === 'closed') return
    this.#state = 'closed'
    if (this.#deviceId !== null) this.#host.unregister(this.#deviceId, this, reason)
  }

  #stopTimers(): void {
    clearTimeout(this.#authTimer)
    clearInterval(this.#pingTimer)
    clearTimeout(this.#refuseTimer)
  }

  #onClose(): void {
    this.#stopTimers()
    this.#markClosed('other')
  }

  #ping(): void {
    if (this.#awaitingPong) {
      this.terminate()
      return
    }
    this.#awaitingPong = true
    this.#ws.ping()
  }

  #onPong(): void {
    this.#awaitingPong = false
    if (this.#state !== 'authenticated' || this.#deviceId === null) return
    const now = this.#host.now()
    if (now - this.#lastSeenWrite < this.#host.timings.lastSeenWriteMs) return
    try {
      touchDevice(this.#host.db, this.#deviceId, this.#host.now)
      this.#lastSeenWrite = now
    } catch (error) {
      this.#host.log(`could not record last seen: ${(error as Error).message}`)
    }
  }

  #send(frame: unknown): void {
    if (this.#ws.readyState === this.#ws.OPEN) this.#ws.send(JSON.stringify(frame))
  }

  #answerError(id: number | string | null, code: ErrorCode, message: string, detail?: Record<string, unknown>): void {
    const e: Record<string, unknown> = { code, message }
    if (detail !== undefined) e.detail = detail
    this.#send({ t: 'res', id, ok: false, e })
    if (this.#state === 'pending') this.#refuse()
  }

  /** Before authentication every error ends the connection, one second later; frames meanwhile are ignored. */
  #refuse(): void {
    this.#state = 'refusing'
    clearTimeout(this.#authTimer)
    this.#refuseTimer = setTimeout(() => this.close(CLOSE_CODES.REFUSED, 'refused'), this.#host.timings.refuseDelayMs)
  }

  #onMessage(data: unknown, isBinary: boolean): void {
    if (this.#state === 'refusing' || this.#state === 'closed') return
    if (isBinary) {
      this.close(CLOSE_CODES.UNSUPPORTED_DATA, 'text frames only')
      return
    }
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : Array.isArray(data) ? Buffer.concat(data).toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8')
    const parsed = parseFrame(text)
    if (!parsed.ok) {
      this.#answerError(parsed.id, 'BAD_FRAME', 'not a request frame')
      return
    }
    const { id, m, p } = parsed.request
    const known = Object.hasOwn(OPERATIONS, m) ? OPERATIONS[m] : undefined
    // The relay operations exist only while relaying is on (phone-relay, design D7).
    const operation = known?.relay === true && !this.#host.relayEnabled ? undefined : known
    if (operation === undefined) {
      this.#answerError(id, 'UNKNOWN_OPERATION', `unknown operation "${m}"`)
      return
    }
    if (operation.auth === 'device' && this.#state !== 'authenticated') {
      this.#answerError(id, 'NOT_AUTHENTICATED', 'send join or hello first')
      return
    }
    if (operation.auth === 'none' && this.#state === 'authenticated') {
      this.#answerError(id, 'ALREADY_AUTHENTICATED', 'this connection is already authenticated')
      return
    }
    // A device revoked by another process is caught here, before the sweep notices (protocol-clarifications D1).
    if (operation.auth === 'device' && !this.#stillActive()) {
      this.#answerError(id, 'AUTH_FAILED', 'this device is not on the team')
      this.close(CLOSE_CODES.REVOKED, 'device revoked')
      return
    }
    let closeCode: number | null = null
    const wasAuthenticated = this.#state === 'authenticated'
    const ctx: OperationContext = {
      db: this.#host.db,
      now: this.#host.now,
      deviceId: this.#deviceId,
      memberId: this.#memberId,
      handoffRatePerHour: this.#host.handoffRatePerHour,
      handoffSent: (id, recipient) => this.#host.handoffSent(id, recipient),
      handoffAcknowledged: (id) => this.#host.handoffAcknowledged(id),
      subscribeStatus: (cursor) => this.#host.subscribeStatus(this, cursor),
      authenticateAs: (identity: Identity) => this.#authenticated(identity),
      closeAfterAnswer: (code) => {
        closeCode = code
      },
      log: (message) => this.#host.log(message),
      relayEnabled: this.#host.relayEnabled,
      grantRevoked: (grantId) => this.#host.grantRevoked(grantId),
      refuseTunnel: (tunnelId) => this.#host.refuseTunnel(this.#deviceId!, tunnelId),
      deviceRevoked: () => this.#host.deviceRevoked(this.#deviceId!),
      servers: () => this.#host.servers(),
      unknownDevice: () => this.#host.unknownDevice(),
    }
    let result: unknown
    try {
      result = operation.handler(p, ctx)
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.#answerError(id, error.code, error.message, error.detail)
      } else {
        this.#host.log(`operation ${m} failed: ${(error as Error).stack ?? String(error)}`)
        this.#answerError(id, 'INTERNAL', 'the server could not carry out the request')
      }
      // A refused acknowledgement or report may have committed an expiry (handoff-return, design D5).
      if (operation.auth === 'device') this.#host.afterRequest()
      return
    }
    this.#send({ t: 'res', id, ok: true, r: result })
    // After the answer, so a sender's own change reaches it behind the answer that caused it.
    if (operation.auth === 'device') this.#host.afterRequest()
    // Ready only now, after the answer: events must not reach the device before its join / hello answer.
    // Called unconditionally and synchronously, so no other connection can become ready in between.
    if (!wasAuthenticated && this.#state === 'authenticated') {
      this.#ready = true
      this.#host.ready(this)
    }
    if (closeCode !== null) this.close(closeCode)
  }

  #authenticated(identity: Identity): void {
    clearTimeout(this.#authTimer)
    this.#state = 'authenticated'
    this.#deviceId = identity.device.id
    this.#memberId = identity.member.id
    this.#lastSeenWrite = this.#host.now()
    this.#host.register(identity.device.id, this)
  }
}
