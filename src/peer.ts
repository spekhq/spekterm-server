/**
 * More than one server per team (`team-servers` spec; server-failover design D2–D9): the membership snapshot and its
 * merge, the primary's `/peer` endpoint with one link per secondary, and a secondary's dialer. Only the membership
 * crosses; handoffs, invites, relay grants and last-seen times stay on each server.
 */
import { createHash, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import { WebSocket } from 'ws'
import type { PeerConfig, PeerEndpoint } from './config.ts'
import { type Database, bumpMembership, membershipVersion, readTransaction, writeTransaction } from './db.ts'
import { type ErrorCode, ProtocolError, badParams } from './errors.ts'
import { CLOSE_CODES, negotiate, parseFrame } from './protocol.ts'
import { type Clock, type UnknownDeviceCode, deleteGrantsOf, removeMemberById } from './team.ts'

export const PEER_PATH = '/peer'
/** Operations of `/peer`; the protocol document test compares them with the document. */
export const PEER_OPERATIONS = ['peer.hello', 'peer.state'] as const
/** The largest frame on `/peer` (design D5). */
export const MAX_PEER_FRAME_BYTES = 16 * 1024 * 1024

export interface PeerTimings {
  /** How long a new link may take to complete `peer.hello` on the primary. */
  authTimeoutMs: number
  /** How long after an error answer before the link is closed with 4003. */
  refuseDelayMs: number
  pingIntervalMs: number
  /** How often each link checks whether the membership moved since it last sent. */
  changeCheckMs: number
  /** How often each link sends its snapshot regardless. */
  periodicMs: number
  /** How long a `peer.state` may go unanswered before the link is ended. */
  answerTimeoutMs: number
  /** How long a secondary's attempt may take from dialing until `peer.hello` is answered. */
  dialTimeoutMs: number
  backoffStartMs: number
  backoffMaxMs: number
  /** How long a link must stay up before the secondary's backoff starts over. */
  stableMs: number
  /** The wait after a refusal only the operator can fix. */
  refusedRetryMs: number
}

export const DEFAULT_PEER_TIMINGS: PeerTimings = {
  authTimeoutMs: 10_000,
  refuseDelayMs: 1_000,
  pingIntervalMs: 30_000,
  changeCheckMs: 5_000,
  periodicMs: 60_000,
  answerTimeoutMs: 15_000,
  dialTimeoutMs: 20_000,
  backoffStartMs: 1_000,
  backoffMaxMs: 60_000,
  stableMs: 60_000,
  refusedRetryMs: 60_000,
}

// ---------------------------------------------------------------------------------------------------------
// The team's servers

export interface ServerEntry {
  url: string
  role: 'primary' | 'secondary'
  fp?: string
}

function entry(url: string, role: ServerEntry['role'], fp: string | null): ServerEntry {
  return fp === null ? { url, role } : { url, role, fp: fp.toUpperCase() }
}

function parseServers(value: unknown): ServerEntry[] | null {
  if (!Array.isArray(value)) return null
  const out: ServerEntry[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) return null
    const { url, role, fp } = item as Record<string, unknown>
    if (typeof url !== 'string' || !url.startsWith('wss://')) return null
    if (role !== 'primary' && role !== 'secondary') return null
    if (fp !== undefined && (typeof fp !== 'string' || !/^[0-9A-F]{64}$/.test(fp))) return null
    out.push(entry(url, role, typeof fp === 'string' ? fp : null))
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------
// Snapshot and merge (design D5)

export interface SnapshotMember {
  id: string
  handle: string
  displayName: string
  displayNameAt: number
  createdAt: number
  removedAt: number | null
}

export interface SnapshotDevice {
  id: string
  memberId: string
  name: string
  nameAt: number
  secretHash: string
  createdAt: number
  revokedAt: number | null
}

export interface Snapshot {
  team: { id: string; name: string; nameAt: number }
  members: SnapshotMember[]
  devices: SnapshotDevice[]
}

/** The whole membership, and the change counter it was read at, in one snapshot of the database. */
export function buildSnapshot(db: Database): { snapshot: Snapshot; version: number } {
  return readTransaction(db, () => {
    const team = db.prepare('SELECT team_id, name, name_at FROM team WHERE id = 1').get() as {
      team_id: string
      name: string
      name_at: number
    }
    const members = (
      db
        .prepare('SELECT id, handle, display_name, display_name_at, created_at, removed_at FROM members ORDER BY id')
        .all() as Array<{ id: string; handle: string; display_name: string; display_name_at: number; created_at: number; removed_at: number | null }>
    ).map((m) => ({
      id: m.id,
      handle: m.handle,
      displayName: m.display_name,
      displayNameAt: m.display_name_at,
      createdAt: m.created_at,
      removedAt: m.removed_at,
    }))
    const devices = (
      db
        .prepare('SELECT id, member_id, name, name_at, secret_hash, created_at, revoked_at FROM devices ORDER BY id')
        .all() as Array<{ id: string; member_id: string; name: string; name_at: number; secret_hash: Uint8Array; created_at: number; revoked_at: number | null }>
    ).map((d) => ({
      id: d.id,
      memberId: d.member_id,
      name: d.name,
      nameAt: d.name_at,
      secretHash: Buffer.from(d.secret_hash).toString('hex'),
      createdAt: d.created_at,
      revokedAt: d.revoked_at,
    }))
    return { snapshot: { team: { id: team.team_id, name: team.name, nameAt: team.name_at }, members, devices }, version: membershipVersion(db) }
  })
}

const ID = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/
const isTime = (v: unknown): v is number => Number.isSafeInteger(v)
const isTimeOrNull = (v: unknown): v is number | null => v === null || isTime(v)

/** Checks a received snapshot's shape; `BAD_PARAMS` when it is not one. */
export function parseSnapshot(value: unknown): Snapshot {
  const bad = (what: string) => badParams('snapshot', `snapshot: ${what}`)
  if (typeof value !== 'object' || value === null) throw bad('not an object')
  const { team, members, devices } = value as Record<string, unknown>
  if (typeof team !== 'object' || team === null) throw bad('no team')
  const t = team as Record<string, unknown>
  if (typeof t.id !== 'string' || !ID.test(t.id) || typeof t.name !== 'string' || !isTime(t.nameAt)) throw bad('team')
  if (!Array.isArray(members) || !Array.isArray(devices)) throw bad('members and devices must be lists')
  for (const m of members as Array<Record<string, unknown>>) {
    if (
      typeof m !== 'object' || m === null || typeof m.id !== 'string' || !ID.test(m.id) || typeof m.handle !== 'string' ||
      typeof m.displayName !== 'string' || !isTime(m.displayNameAt) || !isTime(m.createdAt) || !isTimeOrNull(m.removedAt)
    ) {
      throw bad('a member')
    }
  }
  for (const d of devices as Array<Record<string, unknown>>) {
    if (
      typeof d !== 'object' || d === null || typeof d.id !== 'string' || !ID.test(d.id) || typeof d.memberId !== 'string' ||
      typeof d.name !== 'string' || !isTime(d.nameAt) || typeof d.secretHash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(d.secretHash) || !isTime(d.createdAt) || !isTimeOrNull(d.revokedAt)
    ) {
      throw bad('a device')
    }
  }
  return value as Snapshot
}

/** A snapshot that cannot be merged; nothing of it was (design D5). */
export class MergeConflict extends Error {}

export interface MergeResult {
  changed: boolean
  /** Members and devices added or changed. */
  members: number
  devices: number
}

function earlier(a: number | null, b: number | null): number | null {
  if (a === null) return b
  if (b === null) return a
  return Math.min(a, b)
}

/** Whether the name (value, time) `a` wins over `b`: the later time, then the value higher by code unit. */
function wins(a: string, aAt: number, b: string, bAt: number): boolean {
  return aAt > bAt || (aAt === bAt && a > b)
}

/**
 * Merges a received snapshot into this server's membership in one transaction (design D5). With `adopt`, this is a
 * secondary taking the primary's first snapshot as it is: the team's id, name and name time replace its own, and it
 * records that it has linked (design D7). Throws `MergeConflict`, having changed nothing, when an immutable field
 * disagrees or two members not removed would share a handle.
 */
export function mergeSnapshot(db: Database, snapshot: Snapshot, adopt = false): MergeResult {
  return writeTransaction(db, () => {
    let changed = false
    const team = db.prepare('SELECT team_id, name, name_at FROM team WHERE id = 1').get() as {
      team_id: string
      name: string
      name_at: number
    }
    if (adopt) {
      db.prepare('UPDATE team SET team_id = ?, name = ?, name_at = ?, linked = 1 WHERE id = 1').run(
        snapshot.team.id,
        snapshot.team.name,
        snapshot.team.nameAt,
      )
      changed = team.team_id !== snapshot.team.id || team.name !== snapshot.team.name || team.name_at !== snapshot.team.nameAt
    } else {
      if (team.team_id !== snapshot.team.id) {
        throw new MergeConflict(`the snapshot is of team ${snapshot.team.id}, this server's is ${team.team_id}`)
      }
      if (wins(snapshot.team.name, snapshot.team.nameAt, team.name, team.name_at)) {
        db.prepare('UPDATE team SET name = ?, name_at = ? WHERE id = 1').run(snapshot.team.name, snapshot.team.nameAt)
        changed = true
      }
    }

    // Members: the final state of each, checked before anything is written.
    const localMembers = new Map(
      (
        db.prepare('SELECT id, handle, display_name, display_name_at, created_at, removed_at FROM members').all() as Array<{
          id: string
          handle: string
          display_name: string
          display_name_at: number
          created_at: number
          removed_at: number | null
        }>
      ).map((m) => [
        m.id,
        { id: m.id, handle: m.handle, displayName: m.display_name, displayNameAt: m.display_name_at, createdAt: m.created_at, removedAt: m.removed_at },
      ]),
    )
    const finalMembers = new Map<string, SnapshotMember>(localMembers)
    const memberInserts: SnapshotMember[] = []
    const memberUpdates: Array<{ before: SnapshotMember; after: SnapshotMember }> = []
    for (const m of snapshot.members) {
      const local = localMembers.get(m.id)
      if (local === undefined) {
        const copy = { ...m }
        memberInserts.push(copy)
        finalMembers.set(m.id, copy)
        continue
      }
      if (local.handle !== m.handle || local.createdAt !== m.createdAt) {
        throw new MergeConflict(`member ${m.id} differs in its handle or creation time`)
      }
      const name = wins(m.displayName, m.displayNameAt, local.displayName, local.displayNameAt)
        ? { displayName: m.displayName, displayNameAt: m.displayNameAt }
        : { displayName: local.displayName, displayNameAt: local.displayNameAt }
      const after = { ...local, ...name, removedAt: earlier(local.removedAt, m.removedAt) }
      if (after.displayName !== local.displayName || after.displayNameAt !== local.displayNameAt || after.removedAt !== local.removedAt) {
        memberUpdates.push({ before: local, after })
        finalMembers.set(m.id, after)
      }
    }
    const active = new Map<string, string>()
    for (const m of finalMembers.values()) {
      if (m.removedAt !== null) continue
      const other = active.get(m.handle)
      if (other !== undefined) {
        throw new MergeConflict(`members ${other} and ${m.id} would both hold the handle "${m.handle}"`)
      }
      active.set(m.handle, m.id)
    }

    // Devices.
    type DeviceRow = { id: string; member_id: string; name: string; name_at: number; secret_hash: Uint8Array; created_at: number; revoked_at: number | null }
    const readDevices = () =>
      new Map(
        (db.prepare('SELECT id, member_id, name, name_at, secret_hash, created_at, revoked_at FROM devices').all() as DeviceRow[]).map(
          (d) => [
            d.id,
            {
              id: d.id,
              memberId: d.member_id,
              name: d.name,
              nameAt: d.name_at,
              secretHash: Buffer.from(d.secret_hash).toString('hex'),
              createdAt: d.created_at,
              revokedAt: d.revoked_at,
            },
          ],
        ),
      )
    const localDevices = readDevices()
    const finalDevices = new Map<string, SnapshotDevice>()
    for (const [id, d] of localDevices) finalDevices.set(id, { ...d })
    const deviceInserts = new Set<string>()
    for (const d of snapshot.devices) {
      const local = localDevices.get(d.id)
      if (local === undefined) {
        finalDevices.set(d.id, { ...d })
        deviceInserts.add(d.id)
        continue
      }
      if (local.memberId !== d.memberId || local.secretHash !== d.secretHash || local.createdAt !== d.createdAt) {
        throw new MergeConflict(`device ${d.id} differs in its member, secret hash or creation time`)
      }
      const name = wins(d.name, d.nameAt, local.name, local.nameAt) ? { name: d.name, nameAt: d.nameAt } : { name: local.name, nameAt: local.nameAt }
      finalDevices.set(d.id, { ...local, ...name, revokedAt: earlier(local.revokedAt, d.revokedAt) })
    }
    for (const d of finalDevices.values()) {
      const member = finalMembers.get(d.memberId)
      if (member === undefined) throw new MergeConflict(`device ${d.id} belongs to member ${d.memberId}, whom neither server knows`)
      if (member.removedAt !== null && d.revokedAt === null) d.revokedAt = Math.max(member.removedAt, d.createdAt)
    }

    // Write: removals first (with their consequences), so a reused handle never meets its old holder still active.
    for (const { before, after } of memberUpdates) {
      if (before.removedAt === null && after.removedAt !== null) removeMemberById(db, after.id, after.removedAt)
      db.prepare('UPDATE members SET display_name = ?, display_name_at = ?, removed_at = ? WHERE id = ?').run(
        after.displayName,
        after.displayNameAt,
        after.removedAt,
        after.id,
      )
    }
    const insertMember = db.prepare(
      'INSERT INTO members (id, handle, display_name, display_name_at, created_at, removed_at) VALUES (?, ?, ?, ?, ?, ?)',
    )
    for (const m of memberInserts) insertMember.run(m.id, m.handle, m.displayName, m.displayNameAt, m.createdAt, m.removedAt)

    const current = readDevices()
    const updateDevice = db.prepare('UPDATE devices SET name = ?, name_at = ?, revoked_at = ? WHERE id = ?')
    const insertDevice = db.prepare(
      'INSERT INTO devices (id, member_id, name, name_at, secret_hash, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    let devicesChanged = 0
    for (const d of finalDevices.values()) {
      if (deviceInserts.has(d.id)) {
        insertDevice.run(d.id, d.memberId, d.name, d.nameAt, Buffer.from(d.secretHash, 'hex'), d.createdAt, d.revokedAt)
        devicesChanged++
        continue
      }
      const before = localDevices.get(d.id)!
      const now = current.get(d.id)!
      if (before.revokedAt === null && d.revokedAt !== null) deleteGrantsOf(db, d.id)
      if (now.name !== d.name || now.nameAt !== d.nameAt || now.revokedAt !== d.revokedAt) updateDevice.run(d.name, d.nameAt, d.revokedAt, d.id)
      if (before.name !== d.name || before.nameAt !== d.nameAt || before.revokedAt !== d.revokedAt) devicesChanged++
    }
    const membersChanged = memberInserts.length + memberUpdates.length
    changed ||= membersChanged > 0 || devicesChanged > 0
    if (changed) bumpMembership(db)
    return { changed, members: membersChanged, devices: devicesChanged }
  })
}

// ---------------------------------------------------------------------------------------------------------
// The link state the command line reads (design D15)

function recordExchange(db: Database, address: string, at: number): void {
  writeTransaction(db, () =>
    db
      .prepare('INSERT INTO peer_links (address, last_exchange_at) VALUES (?, ?) ON CONFLICT (address) DO UPDATE SET last_exchange_at = excluded.last_exchange_at')
      .run(address, at),
  )
}

function recordError(db: Database, address: string, message: string, at: number): void {
  writeTransaction(db, () =>
    db
      .prepare(
        `INSERT INTO peer_links (address, last_error, last_error_at) VALUES (?, ?, ?)
         ON CONFLICT (address) DO UPDATE SET last_error = excluded.last_error, last_error_at = excluded.last_error_at`,
      )
      .run(address, message, at),
  )
}

/** Records that a secondary has linked; true the first time. */
function markLinked(db: Database, address: string): boolean {
  return writeTransaction(db, () => {
    const row = db.prepare('SELECT linked FROM peer_links WHERE address = ?').get(address) as { linked: number } | undefined
    if (row?.linked === 1) return false
    db.prepare('INSERT INTO peer_links (address, linked) VALUES (?, 1) ON CONFLICT (address) DO UPDATE SET linked = 1').run(address)
    return true
  })
}

export interface PeerLinkState {
  address: string
  linked: boolean
  lastExchangeAt: number | null
  lastError: string | null
  lastErrorAt: number | null
}

export function peerLinkState(db: Database, address: string): PeerLinkState {
  const row = db.prepare('SELECT linked, last_exchange_at, last_error, last_error_at FROM peer_links WHERE address = ?').get(address) as
    | { linked: number; last_exchange_at: number | null; last_error: string | null; last_error_at: number | null }
    | undefined
  return {
    address,
    linked: row?.linked === 1,
    lastExchangeAt: row?.last_exchange_at ?? null,
    lastError: row?.last_error ?? null,
    lastErrorAt: row?.last_error_at ?? null,
  }
}

/** Whether a secondary has taken in its primary's team (design D7). */
export function hasAdopted(db: Database): boolean {
  return (db.prepare('SELECT linked FROM team WHERE id = 1').get() as { linked: number }).linked === 1
}

/** A `peer.state` request as text, or null when it is larger than the frame limit (design D5). */
export function encodeState(id: number, snapshot: Snapshot, extras: Record<string, unknown>, limit = MAX_PEER_FRAME_BYTES): string | null {
  const text = JSON.stringify({ t: 'req', id, m: 'peer.state', p: { snapshot, ...extras } })
  return Buffer.byteLength(text) > limit ? null : text
}

// ---------------------------------------------------------------------------------------------------------
// One link after its handshake, on either end

interface LinkOwner {
  db: Database
  now: Clock
  log(message: string): void
  timings: PeerTimings
  /** Names the other end in log lines, for example "secondary 2" or "the primary". */
  label: string
  /** The other end's address, the key of its `peer_links` row. */
  address: string
  /** Extra fields of each `peer.state` this end sends (the primary's `servers`). */
  extras(): Record<string, unknown>
  /** The next `peer.state` received is the primary's first, to adopt (an unlinked secondary). */
  adopting(): boolean
  answered(link: Link): void
  merged(link: Link, result: MergeResult, adopted: boolean, params: Record<string, unknown>): void
  ended(link: Link, reason: string): void
}

class Link {
  readonly #ws: WebSocket
  readonly #owner: LinkOwner
  #nextId = 1
  #outstanding: { id: number; timer: NodeJS.Timeout } | null = null
  #again = false
  #lastSent = -1
  #sending = false
  #closed = false
  #awaitingPong = false
  #timers: NodeJS.Timeout[] = []

  constructor(ws: WebSocket, owner: LinkOwner, ping: boolean) {
    this.#ws = ws
    this.#owner = owner
    ws.removeAllListeners('message')
    ws.on('message', (data, isBinary) => this.#onMessage(data, isBinary))
    ws.on('close', (code) => this.#ended(`closed (${code})`))
    ws.on('pong', () => (this.#awaitingPong = false))
    const t = owner.timings
    this.#timers.push(setInterval(() => this.#lastSent !== membershipVersion(owner.db) && this.sendState(), t.changeCheckMs))
    this.#timers.push(setInterval(() => this.sendState(), t.periodicMs))
    if (ping) {
      this.#timers.push(
        setInterval(() => {
          if (this.#awaitingPong) return this.#ws.terminate()
          this.#awaitingPong = true
          this.#ws.ping()
        }, t.pingIntervalMs),
      )
    }
  }

  /** Starts sending (the primary at once; a secondary once it has adopted or if it had linked before). */
  start(): void {
    this.#sending = true
    this.sendState()
  }

  /** Sends this end's snapshot now, or right after the one awaiting its answer. */
  sendState(): void {
    if (this.#closed || !this.#sending) return
    if (this.#outstanding !== null) {
      this.#again = true
      return
    }
    const o = this.#owner
    let text: string
    let version: number
    try {
      const built = buildSnapshot(o.db)
      version = built.version
      const id = this.#nextId++
      const frame = encodeState(id, built.snapshot, o.extras())
      if (frame === null) {
        this.#lastSent = version
        o.log(`peer: the membership snapshot for ${o.label} is over ${MAX_PEER_FRAME_BYTES} bytes; not sent`)
        recordError(o.db, o.address, 'the membership snapshot is larger than the frame limit', o.now())
        return
      }
      text = frame
      this.#outstanding = {
        id,
        timer: setTimeout(() => this.close(CLOSE_CODES.REFUSED, 'peer.state not answered', `${o.label} did not answer peer.state in time`), o.timings.answerTimeoutMs),
      }
    } catch (error) {
      o.log(`peer: could not build the membership snapshot: ${(error as Error).message}`)
      return
    }
    this.#lastSent = version
    this.#ws.send(text)
  }

  close(code: number, reason: string, logLine?: string): void {
    if (this.#closed) return
    if (logLine !== undefined) {
      this.#owner.log(`peer: ${logLine}`)
      recordError(this.#owner.db, this.#owner.address, logLine, this.#owner.now())
    }
    this.#ws.close(code, reason)
    this.#ended(reason)
  }

  #ended(reason: string): void {
    if (this.#closed) return
    this.#closed = true
    for (const t of this.#timers) clearInterval(t)
    if (this.#outstanding !== null) clearTimeout(this.#outstanding.timer)
    this.#owner.ended(this, reason)
  }

  #answer(id: unknown, ok: true, r: unknown): void
  #answer(id: unknown, ok: false, code: ErrorCode, message: string, detail?: Record<string, unknown>): void
  #answer(id: unknown, ok: boolean, a: unknown, message?: string, detail?: Record<string, unknown>): void {
    if (this.#ws.readyState !== this.#ws.OPEN) return
    const frame = ok ? { t: 'res', id, ok: true, r: a } : { t: 'res', id, ok: false, e: { code: a, message, ...(detail === undefined ? {} : { detail }) } }
    this.#ws.send(JSON.stringify(frame))
  }

  #onMessage(data: unknown, isBinary: boolean): void {
    if (this.#closed) return
    if (isBinary) return this.close(CLOSE_CODES.UNSUPPORTED_DATA, 'text frames only')
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8')
    let frame: unknown
    try {
      frame = JSON.parse(text)
    } catch {
      return this.#answer(null, false, 'BAD_FRAME', 'not a frame')
    }
    const f = frame as Record<string, unknown>
    if (f.t === 'res') return this.#onAnswer(f)
    const parsed = parseFrame(text)
    if (!parsed.ok) return this.#answer(parsed.id, false, 'BAD_FRAME', 'not a request frame')
    const { id, m, p } = parsed.request
    if (m !== 'peer.state') return this.#answer(id, false, 'UNKNOWN_OPERATION', `unknown operation "${m}"`)
    const o = this.#owner
    let snapshot: Snapshot
    try {
      snapshot = parseSnapshot(p.snapshot)
    } catch (error) {
      const e = error as ProtocolError
      return this.#answer(id, false, e.code, e.message, e.detail)
    }
    const adopt = o.adopting()
    let result: MergeResult
    try {
      result = mergeSnapshot(o.db, snapshot, adopt)
    } catch (error) {
      if (error instanceof MergeConflict) {
        this.#answer(id, false, 'PEER_MISMATCH', error.message, { field: 'snapshot' })
        return this.close(CLOSE_CODES.REFUSED, 'conflicting membership', `nothing merged from ${o.label}: ${error.message}`)
      }
      o.log(`peer: merging ${o.label}'s membership failed: ${(error as Error).stack ?? String(error)}`)
      return this.#answer(id, false, 'INTERNAL', 'the server could not merge the membership')
    }
    this.#answer(id, true, {})
    recordExchange(o.db, o.address, o.now())
    if (result.changed) o.log(`peer: exchange with ${o.label}: ${result.members} members and ${result.devices} devices changed`)
    o.merged(this, result, adopt, p)
  }

  #onAnswer(f: Record<string, unknown>): void {
    const o = this.#owner
    if (this.#outstanding === null || f.id !== this.#outstanding.id) return
    clearTimeout(this.#outstanding.timer)
    this.#outstanding = null
    if (f.ok !== true) {
      const e = (f.e ?? {}) as { code?: string; message?: string }
      o.log(`peer: ${o.label} refused this server's membership: ${e.code ?? 'error'} ${e.message ?? ''}`.trim())
      recordError(o.db, o.address, `${e.code ?? 'error'}: ${e.message ?? ''}`, o.now())
      return
    }
    recordExchange(o.db, o.address, o.now())
    o.answered(this)
    if (this.#again) {
      this.#again = false
      this.sendState()
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Requests before a link is up, on a primary's `/peer`

function send(ws: WebSocket, frame: unknown): void {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(frame))
}

function digest(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest()
}

export interface PeerHost {
  db: Database
  now: Clock
  log(message: string): void
  /** Closes every `/connect` connection with 1001, so devices ask again for the team's servers (design D7). */
  closeClients(reason: string): void
}

export interface TeamServers {
  /** The `servers` list of `join` and `hello`. */
  servers(): ServerEntry[]
  /** How `hello` and `relay.accept` answer a device this server does not know (design D8). */
  unknownDevice(): UnknownDeviceCode
  close(): void
}

type Secondary = PeerEndpoint & { number: number; hash: Buffer }

/** A primary: accepts one link per configured secondary (design D2, D4, D7, D8). */
export class PeerHub implements TeamServers {
  readonly #host: PeerHost
  readonly #self: { url: string; fp: string | null }
  readonly #secondaries: Secondary[]
  readonly #timings: PeerTimings
  readonly #links = new Map<number, Link>()
  readonly #pending = new Set<WebSocket>()
  /** Secondaries that have given back what they hold since this start (design D8). */
  readonly #givenBack = new Set<number>()
  #windowOpen = true
  #closed = false

  constructor(host: PeerHost, config: Extract<PeerConfig, { role: 'primary' }>, self: { url: string; fp: string | null }, timings: Partial<PeerTimings> = {}) {
    this.#host = host
    this.#self = self
    this.#secondaries = config.secondaries.map((s) => ({ ...s, hash: digest(s.secret) }))
    this.#timings = { ...DEFAULT_PEER_TIMINGS, ...timings }
  }

  servers(): ServerEntry[] {
    const list = [entry(this.#self.url, 'primary', this.#self.fp)]
    for (const s of this.#secondaries) {
      if (peerLinkState(this.#host.db, s.url).linked) list.push(entry(s.url, 'secondary', s.fp))
    }
    return list
  }

  unknownDevice(): UnknownDeviceCode {
    return this.#windowOpen ? 'DEVICE_NOT_SYNCED' : 'AUTH_FAILED'
  }

  /** Whether a secondary's link is up, by number (for tests and the log). */
  linked(number: number): boolean {
    return this.#links.has(number)
  }

  attach(ws: WebSocket): void {
    if (this.#closed) return ws.close(CLOSE_CODES.GOING_AWAY, 'server shutting down')
    const host = this.#host
    const t = this.#timings
    this.#pending.add(ws)
    let refusing = false
    const authTimer = setTimeout(() => ws.close(CLOSE_CODES.AUTH_TIMEOUT, 'no peer.hello in time'), t.authTimeoutMs)
    const pingTimer = setInterval(() => ws.ping(), t.pingIntervalMs)
    const done = () => {
      clearTimeout(authTimer)
      clearInterval(pingTimer)
      this.#pending.delete(ws)
    }
    ws.on('error', (error) => host.log(`peer: link error: ${error.message}`))
    ws.on('close', done)
    const refuse = (id: number | string | null, code: ErrorCode, message: string, detail?: Record<string, unknown>) => {
      send(ws, { t: 'res', id, ok: false, e: { code, message, ...(detail === undefined ? {} : { detail }) } })
      refusing = true
      clearTimeout(authTimer)
      setTimeout(() => ws.close(CLOSE_CODES.REFUSED, 'refused'), t.refuseDelayMs)
    }
    ws.on('message', (data, isBinary) => {
      if (refusing) return
      if (isBinary) return ws.close(CLOSE_CODES.UNSUPPORTED_DATA, 'text frames only')
      const text = Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data as ArrayBuffer).toString('utf8')
      const parsed = parseFrame(text)
      if (!parsed.ok) return refuse(parsed.id, 'BAD_FRAME', 'not a request frame')
      const { id, m, p } = parsed.request
      if (m !== 'peer.hello') return refuse(id, 'UNKNOWN_OPERATION', `unknown operation "${m}"`)
      let protocol: number
      let secondary: Secondary
      try {
        protocol = negotiate(p.protocol)
        if (typeof p.secret !== 'string') throw badParams('secret', 'secret must be a string')
        if (typeof p.url !== 'string') throw badParams('url', 'url must be a string')
        if (p.team !== null && typeof p.team !== 'string') throw badParams('team', 'team must be a team id or null')
        const presented = digest(p.secret)
        let match: Secondary | undefined
        for (const s of this.#secondaries) {
          if (timingSafeEqual(s.hash, presented) && match === undefined) match = s
        }
        if (match === undefined) throw new ProtocolError('AUTH_FAILED', 'this secret is not one of this primary\'s secondaries\'')
        if (p.url !== match.url) {
          throw new ProtocolError('PEER_MISMATCH', `secondary ${match.number} is configured as ${match.url}, not ${p.url}`, { field: 'url' })
        }
        const teamId = (host.db.prepare('SELECT team_id FROM team WHERE id = 1').get() as { team_id: string }).team_id
        if (p.team !== null && p.team !== teamId) {
          throw new ProtocolError('PEER_MISMATCH', 'this secondary belongs to another team', { field: 'team' })
        }
        secondary = match
      } catch (error) {
        const e = error instanceof ProtocolError ? error : new ProtocolError('INTERNAL', 'the server could not check the link')
        host.log(`peer: link refused: ${e.code}${e.detail?.field !== undefined ? ` (${String(e.detail.field)})` : ''}`)
        return refuse(id, e.code, e.message, e.detail)
      }
      done()
      ws.removeAllListeners('close')
      const fresh = p.team === null
      const older = this.#links.get(secondary.number)
      const owner = this.#owner(secondary, fresh)
      const link = new Link(ws, owner, true)
      this.#links.set(secondary.number, link)
      older?.close(CLOSE_CODES.REPLACED, 'replaced by a newer link of this secondary')
      send(ws, { t: 'res', id, ok: true, r: { protocol, url: this.#self.url, team: { id: (host.db.prepare('SELECT team_id FROM team WHERE id = 1').get() as { team_id: string }).team_id } } })
      host.log(`peer: secondary ${secondary.number} (${secondary.url}) linked${fresh ? ' for the first time from an empty team' : ''}`)
      link.start()
    })
  }

  #owner(secondary: PeerEndpoint & { number: number }, fresh: boolean): LinkOwner {
    const host = this.#host
    return {
      db: host.db,
      now: host.now,
      log: host.log,
      timings: this.#timings,
      label: `secondary ${secondary.number}`,
      address: secondary.url,
      extras: () => ({ servers: this.servers() }),
      adopting: () => false,
      answered: () => {
        if (fresh) this.#giveBack(secondary.number)
        if (markLinked(host.db, secondary.url)) {
          host.log(`peer: secondary ${secondary.number} linked for the first time; closing client connections so they learn of it`)
          host.closeClients('the team gained a server')
          for (const link of this.#links.values()) link.sendState()
        }
      },
      merged: () => {
        if (!fresh) this.#giveBack(secondary.number)
      },
      ended: (link, reason) => {
        if (this.#links.get(secondary.number) === link) this.#links.delete(secondary.number)
        if (!this.#closed) host.log(`peer: link with secondary ${secondary.number} ended: ${reason}`)
      },
    }
  }

  #giveBack(number: number): void {
    this.#givenBack.add(number)
    if (this.#windowOpen && this.#secondaries.every((s) => this.#givenBack.has(s.number))) {
      this.#windowOpen = false
      this.#host.log('peer: every secondary has given back its membership; unknown devices are now refused')
    }
  }

  close(): void {
    this.#closed = true
    for (const ws of this.#pending) ws.close(CLOSE_CODES.GOING_AWAY, 'server shutting down')
    for (const link of [...this.#links.values()]) link.close(CLOSE_CODES.GOING_AWAY, 'server shutting down')
  }
}

// ---------------------------------------------------------------------------------------------------------
// A secondary's dialer

const OPERATOR_FIXES: readonly string[] = ['AUTH_FAILED', 'PEER_MISMATCH', 'UNSUPPORTED_VERSION']

/** Opens a TLS socket to the primary and checks its certificate before anything is sent (design D4). */
export function dialPrimary(primary: PeerEndpoint): TLSSocket {
  const url = new URL(primary.url)
  const host = url.hostname.replace(/^\[|\]$/g, '')
  const port = url.port === '' ? 443 : Number(url.port)
  return tlsConnect({
    host,
    port,
    ...(isIP(host) === 0 ? { servername: host } : {}),
    rejectUnauthorized: primary.fp === null,
    ALPNProtocols: ['http/1.1'],
  })
}

class CertificateMismatch extends Error {}

/** A secondary: keeps one link to its primary (design D4, D7). */
export class PeerDialer implements TeamServers {
  readonly #host: PeerHost
  readonly #primary: PeerEndpoint
  readonly #self: { url: string; fp: string | null }
  readonly #timings: PeerTimings
  readonly #random: () => number
  #attempts = 0
  #timer: NodeJS.Timeout | undefined
  #socket: TLSSocket | null = null
  #ws: WebSocket | null = null
  #link: Link | null = null
  #closed = false

  constructor(
    host: PeerHost,
    config: Extract<PeerConfig, { role: 'secondary' }>,
    self: { url: string; fp: string | null },
    timings: Partial<PeerTimings> = {},
    random: () => number = Math.random,
  ) {
    this.#host = host
    this.#primary = config.primary
    this.#self = self
    this.#timings = { ...DEFAULT_PEER_TIMINGS, ...timings }
    this.#random = random
  }

  servers(): ServerEntry[] {
    const row = this.#host.db.prepare('SELECT servers FROM team WHERE id = 1').get() as { servers: string | null }
    if (row.servers !== null) {
      try {
        const list = parseServers(JSON.parse(row.servers))
        if (list !== null) return list
      } catch {
        // Fall through to the configured list.
      }
    }
    return [entry(this.#primary.url, 'primary', this.#primary.fp), entry(this.#self.url, 'secondary', this.#self.fp)]
  }

  unknownDevice(): UnknownDeviceCode {
    return 'DEVICE_NOT_SYNCED'
  }

  /** Whether the link to the primary is up. */
  get linked(): boolean {
    return this.#link !== null
  }

  start(): void {
    this.#dial()
  }

  /** The delay before the next attempt: 1 s doubling to 60 s, ±20 % (design D4). */
  backoff(): number {
    const t = this.#timings
    const base = Math.min(t.backoffStartMs * 2 ** this.#attempts, t.backoffMaxMs)
    this.#attempts++
    return Math.round(base * (0.8 + 0.4 * this.#random()))
  }

  #schedule(delayMs: number): void {
    if (this.#closed) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.#dial(), delayMs)
  }

  #fail(message: string, retryMs: number | null): void {
    // An attempt that ends while the server shuts down: the database may already be closed.
    if (this.#closed) return this.#cleanup()
    const host = this.#host
    host.log(`peer: could not link to the primary: ${message}`)
    recordError(host.db, this.#primary.url, message, host.now())
    this.#cleanup()
    this.#schedule(retryMs ?? this.backoff())
  }

  #cleanup(): void {
    this.#ws?.removeAllListeners()
    this.#ws?.on('error', () => {})
    this.#ws?.terminate()
    this.#socket?.destroy()
    this.#ws = null
    this.#socket = null
  }

  #dial(): void {
    if (this.#closed) return
    const host = this.#host
    const t = this.#timings
    let settled = false
    const attempt = setTimeout(() => {
      if (settled) return
      settled = true
      this.#fail(`no answer to peer.hello within ${t.dialTimeoutMs} ms`, null)
    }, t.dialTimeoutMs)
    const fail = (message: string, retryMs: number | null) => {
      if (settled) return
      settled = true
      clearTimeout(attempt)
      this.#fail(message, retryMs)
    }
    const socket = dialPrimary(this.#primary)
    this.#socket = socket
    socket.on('error', (error: Error & { code?: string }) => {
      const certificate = error instanceof CertificateMismatch || /CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY/.test(error.code ?? '')
      fail(error.message, certificate ? t.refusedRetryMs : null)
    })
    socket.once('secureConnect', () => {
      if (this.#primary.fp !== null) {
        const raw = socket.getPeerCertificate().raw
        const fp = raw === undefined ? '' : createHash('sha256').update(raw).digest('hex').toUpperCase()
        if (fp !== this.#primary.fp) {
          socket.destroy(new CertificateMismatch("the primary's certificate does not match PEER_FP"))
          return
        }
      }
      const ws = new WebSocket(`${this.#primary.url}${PEER_PATH}`, { createConnection: () => socket, maxPayload: MAX_PEER_FRAME_BYTES })
      this.#ws = ws
      ws.on('error', (error) => fail(error.message, null))
      ws.on('close', (code) => fail(`the primary closed the link (${code})`, null))
      ws.on('open', () => {
        const team = hasAdopted(host.db) ? (host.db.prepare('SELECT team_id FROM team WHERE id = 1').get() as { team_id: string }).team_id : null
        send(ws, { t: 'req', id: 1, m: 'peer.hello', p: { protocol: [1], secret: this.#primary.secret, url: this.#self.url, team } })
      })
      ws.once('message', (data) => {
        let answer: { t?: string; id?: unknown; ok?: boolean; e?: { code?: string; message?: string } }
        try {
          answer = JSON.parse(String(data))
        } catch {
          return fail('the primary did not answer peer.hello', null)
        }
        if (answer.t !== 'res' || answer.id !== 1) return fail('the primary did not answer peer.hello', null)
        if (answer.ok !== true) {
          const code = answer.e?.code ?? 'error'
          return fail(`peer.hello refused: ${code} ${answer.e?.message ?? ''}`.trim(), OPERATOR_FIXES.includes(code) ? t.refusedRetryMs : null)
        }
        settled = true
        clearTimeout(attempt)
        ws.removeAllListeners('close')
        ws.removeAllListeners('error')
        ws.on('error', () => {})
        this.#linkUp(ws)
      })
    })
  }

  #linkUp(ws: WebSocket): void {
    const host = this.#host
    const upAt = host.now()
    let adopted = hasAdopted(host.db)
    host.log(`peer: linked to the primary ${this.#primary.url}${adopted ? '' : '; waiting for its membership'}`)
    const link = new Link(
      ws,
      {
        db: host.db,
        now: host.now,
        log: host.log,
        timings: this.#timings,
        label: 'the primary',
        address: this.#primary.url,
        extras: () => ({}),
        adopting: () => !adopted,
        answered: () => {},
        merged: (l, _result, adopting, params) => {
          const servers = parseServers(params.servers)
          if (servers !== null) {
            writeTransaction(host.db, () => host.db.prepare('UPDATE team SET servers = ? WHERE id = 1').run(JSON.stringify(servers)))
          }
          if (adopting) {
            adopted = true
            host.log("peer: took in the primary's team")
            l.start()
          }
        },
        ended: (_l, reason) => {
          this.#link = null
          if (this.#closed) return
          host.log(`peer: link with the primary ended: ${reason}`)
          if (host.now() - upAt >= this.#timings.stableMs) this.#attempts = 0
          this.#cleanup()
          this.#schedule(this.backoff())
        },
      },
      false,
    )
    this.#link = link
    if (adopted) link.start()
  }

  close(): void {
    this.#closed = true
    clearTimeout(this.#timer)
    if (this.#link !== null) this.#link.close(CLOSE_CODES.GOING_AWAY, 'server shutting down')
    else this.#cleanup()
  }
}

/** The team's servers for a server's configuration, or null for a single server. */
export function teamServers(
  host: PeerHost,
  config: PeerConfig,
  self: { url: string; fp: string | null },
  timings: Partial<PeerTimings> = {},
): PeerHub | PeerDialer {
  return config.role === 'primary' ? new PeerHub(host, config, self, timings) : new PeerDialer(host, config, self, timings)
}

/** A secondary starts only from an empty team (design D7); the message names what to do. */
export function checkSecondaryStart(db: Database): void {
  if (hasAdopted(db)) return
  const { n } = db.prepare('SELECT count(*) AS n FROM members').get() as { n: number }
  if (n > 0) {
    throw new Error('a secondary starts from an empty data directory; this one holds a team of its own (PEER_ROLE=secondary)')
  }
}
