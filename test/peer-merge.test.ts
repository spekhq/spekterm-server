/** The membership snapshot and its merge (`team-servers` spec, "Merging membership" and "The first link"; design D5, D7). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { latestSeq, membershipVersion } from '../src/db.ts'
import { acknowledge, handoffStatus, sendHandoff, updateStatus, validateSend, validateUpdate } from '../src/handoffs.ts'
import { MAX_PEER_FRAME_BYTES, MergeConflict, buildSnapshot, encodeState, mergeSnapshot, type Snapshot } from '../src/peer.ts'
import { createGrant, listGrants } from '../src/relay.ts'
import { createInvite, join as joinTeam, leave, removeMember, renameDevice, renameMember, revokeDevice, setTeamName } from '../src/team.ts'
import { manualClock, tempDatabase } from './helpers/db.ts'

type Db = ReturnType<typeof tempDatabase>['db']

/** A primary and a secondary that has adopted it. */
function pair(t: Parameters<typeof tempDatabase>[0], teamName = 'Billing crew') {
  const p = tempDatabase(t).db
  const s = tempDatabase(t).db
  const clock = manualClock()
  setTeamName(p, teamName, clock.now)
  const sam = join(p, clock.now, 'sam')
  mergeSnapshot(s, buildSnapshot(p).snapshot, true)
  return { p, s, clock, sam }
}

function join(db: Db, now: () => number, handle: string, deviceName = 'desk') {
  return joinTeam(db, { code: createInvite(db, {}, now).code, handle, displayName: handle.toUpperCase(), deviceName }, now)
}

function addDevice(db: Db, now: () => number, handle: string, deviceName: string) {
  return joinTeam(db, { code: createInvite(db, { memberHandle: handle }, now).code, deviceName }, now)
}

/** Merges each into the other, in both orders checked by the caller. */
function exchange(a: Db, b: Db): void {
  mergeSnapshot(b, buildSnapshot(a).snapshot)
  mergeSnapshot(a, buildSnapshot(b).snapshot)
}

const row = (db: Db, sql: string, ...args: unknown[]) => ({ ...(db.prepare(sql).get(...(args as [])) as object) }) as Record<string, any>

test('adoption takes the primary team as it is, also a name that sorts below "Team"', (t) => {
  const { p, s } = pair(t)
  assert.deepEqual(buildSnapshot(s).snapshot, buildSnapshot(p).snapshot)
  assert.equal(row(s, 'SELECT linked FROM team').linked, 1)
  mergeSnapshot(p, buildSnapshot(s).snapshot)
  assert.equal(row(p, 'SELECT name FROM team').name, 'Billing crew')
  assert.equal(row(s, 'SELECT name FROM team').name, 'Billing crew')
})

test('revoked on two servers: the earlier time stays', (t) => {
  const { p, s, sam } = pair(t)
  const at = (db: Db, ms: number) => revokeDevice(db, sam.device.id, () => ms)
  at(p, Date.UTC(2026, 10, 3, 10, 0))
  at(s, Date.UTC(2026, 10, 3, 10, 5))
  exchange(p, s)
  for (const db of [p, s]) assert.equal(row(db, 'SELECT revoked_at FROM devices WHERE id = ?', sam.device.id).revoked_at, Date.UTC(2026, 10, 3, 10, 0))
})

test('renamed on two servers: the later rename wins on both', (t) => {
  const { p, s } = pair(t)
  renameMember(p, 'sam', 'Sam', () => Date.UTC(2026, 10, 3, 10, 0))
  renameMember(s, 'sam', 'Sam W.', () => Date.UTC(2026, 10, 3, 10, 5))
  exchange(p, s)
  for (const db of [p, s]) assert.equal(row(db, "SELECT display_name FROM members WHERE handle = 'sam'").display_name, 'Sam W.')
})

test('equal times: the value higher by code unit wins, in either order', (t) => {
  const { p, s, sam } = pair(t)
  renameDevice(p, sam.device.id, 'alpha', () => 5000)
  renameDevice(s, sam.device.id, 'beta', () => 5000)
  mergeSnapshot(p, buildSnapshot(s).snapshot)
  mergeSnapshot(s, buildSnapshot(p).snapshot)
  for (const db of [p, s]) assert.equal(row(db, 'SELECT name FROM devices WHERE id = ?', sam.device.id).name, 'beta')
})

test('removal wins over a new device', (t) => {
  const { p, s, sam, clock } = pair(t)
  clock.advance(1000)
  leave(s, sam.device.id, clock.now)
  clock.advance(1000)
  const laptop = addDevice(p, clock.now, 'sam', 'laptop')
  exchange(p, s)
  for (const db of [p, s]) {
    assert.notEqual(row(db, "SELECT removed_at FROM members WHERE handle = 'sam'").removed_at, null)
    const revokedAt = row(db, 'SELECT revoked_at, created_at FROM devices WHERE id = ?', laptop.device.id)
    assert.equal(revokedAt.revoked_at, revokedAt.created_at, 'not recorded as revoked before it existed')
  }
  assert.deepEqual(buildSnapshot(p).snapshot, buildSnapshot(s).snapshot)
})

test("removed member's pending handoff on another server expires with a new seq", (t) => {
  const { p, s, clock } = pair(t)
  const alex = join(p, clock.now, 'alex')
  mergeSnapshot(s, buildSnapshot(p).snapshot)
  const sent = sendHandoff(p, { memberId: alex.member.id, deviceId: alex.device.id }, validateSend({ clientId: 'c1', to: 'sam', payload: { enc: 'none', title: 'T', body: 'B' } }), 30, clock.now)
  const before = latestSeq(p)
  removeMember(s, 'sam', clock.now)
  mergeSnapshot(p, buildSnapshot(s).snapshot)
  assert.equal(handoffStatus(p, sent.handoff.id), 'expired')
  assert.ok(latestSeq(p) > before)
  assert.deepEqual(row(p, 'SELECT title, body FROM handoffs WHERE id = ?', sent.handoff.id), { title: null, body: null })
})

test('removed after taking, learned from another server: stays taken with a new seq', (t) => {
  const { p, s, clock, sam } = pair(t)
  const alex = join(p, clock.now, 'alex')
  mergeSnapshot(s, buildSnapshot(p).snapshot)
  const sent = sendHandoff(p, { memberId: alex.member.id, deviceId: alex.device.id }, validateSend({ clientId: 'c1', to: 'sam', payload: { enc: 'none', title: 'T', body: 'B' } }), 30, clock.now)
  acknowledge(p, sent.handoff.id, { memberId: sam.member.id, deviceId: sam.device.id }, clock.now)
  updateStatus(p, validateUpdate({ id: sent.handoff.id, status: 'taken' }), { memberId: sam.member.id, deviceId: sam.device.id }, clock.now)
  const seq = row(p, 'SELECT seq FROM handoffs WHERE id = ?', sent.handoff.id).seq
  removeMember(s, 'sam', clock.now)
  mergeSnapshot(p, buildSnapshot(s).snapshot)
  assert.equal(handoffStatus(p, sent.handoff.id), 'taken')
  assert.ok(row(p, 'SELECT seq FROM handoffs WHERE id = ?', sent.handoff.id).seq > seq)
})

test('a revocation learned from another server deletes the relay grants and unused invites go with a removed member', (t) => {
  const { p, s, clock, sam } = pair(t)
  createGrant(p, sam.device.id, 'phone', clock.now)
  const invite = createInvite(p, { memberHandle: 'sam' }, clock.now)
  removeMember(s, 'sam', clock.now)
  mergeSnapshot(p, buildSnapshot(s).snapshot)
  assert.deepEqual(listGrants(p, sam.device.id), [])
  assert.notEqual(row(p, 'SELECT cancelled_at FROM invites WHERE id = ?', invite.id).cancelled_at, null)
})

test('a handle reused after a removal merges, removal first', (t) => {
  const { p, s, clock } = pair(t)
  clock.advance(1000)
  removeMember(p, 'sam', clock.now)
  const second = join(p, clock.now, 'sam')
  mergeSnapshot(s, buildSnapshot(p).snapshot)
  const rows = s.prepare("SELECT id, removed_at FROM members WHERE handle = 'sam' ORDER BY created_at, id").all() as Array<{ id: string; removed_at: number | null }>
  assert.equal(rows.length, 2)
  assert.equal(rows.filter((r) => r.removed_at === null)[0]!.id, second.member.id)
})

test('two active members with one handle: nothing is merged', (t) => {
  const { p, clock } = pair(t)
  // A primary restored from an older backup: a fresh database that never saw the first sam, and someone else joined as sam.
  const restored = tempDatabase(t).db
  restored.prepare('UPDATE team SET team_id = ?').run(buildSnapshot(p).snapshot.team.id)
  join(restored, clock.now, 'sam')
  const before = buildSnapshot(restored).snapshot
  assert.throws(() => mergeSnapshot(restored, buildSnapshot(p).snapshot), (e: unknown) => e instanceof MergeConflict && /"sam"/.test(e.message))
  assert.deepEqual(buildSnapshot(restored).snapshot, before)
})

test('clock behind: a rename made after learning an earlier one wins', (t) => {
  const { p, s, sam } = pair(t)
  renameDevice(p, sam.device.id, 'from primary', () => Date.UTC(2026, 10, 3, 10, 0, 5))
  mergeSnapshot(s, buildSnapshot(p).snapshot)
  renameDevice(s, sam.device.id, 'from secondary', () => Date.UTC(2026, 10, 3, 9, 59, 57))
  exchange(s, p)
  for (const db of [p, s]) assert.equal(row(db, 'SELECT name FROM devices WHERE id = ?', sam.device.id).name, 'from secondary')
})

test('echo: a snapshot that changes nothing does not move the change counter', (t) => {
  const { p, s } = pair(t)
  const version = membershipVersion(s)
  const result = mergeSnapshot(s, buildSnapshot(p).snapshot)
  assert.deepEqual(result, { changed: false, members: 0, devices: 0 })
  assert.equal(membershipVersion(s), version)
})

test('conflicting snapshot: a known device with another secret hash merges nothing', (t) => {
  const { p, s, sam, clock } = pair(t)
  renameMember(p, 'sam', 'Renamed', clock.now)
  const snapshot = buildSnapshot(p).snapshot
  snapshot.devices.find((d) => d.id === sam.device.id)!.secretHash = 'f'.repeat(64)
  const before = buildSnapshot(s).snapshot
  assert.throws(() => mergeSnapshot(s, snapshot), (e: unknown) => e instanceof MergeConflict && e.message.includes(sam.device.id))
  assert.deepEqual(buildSnapshot(s).snapshot, before)
})

test('a snapshot of another team merges nothing', (t) => {
  const { s } = pair(t)
  const other = tempDatabase(t).db
  assert.throws(() => mergeSnapshot(s, buildSnapshot(other).snapshot), MergeConflict)
})

test('the same snapshot merged twice changes nothing the second time', (t) => {
  const { p, s, clock } = pair(t)
  join(p, clock.now, 'alex')
  const snapshot = buildSnapshot(p).snapshot
  assert.equal(mergeSnapshot(s, snapshot).changed, true)
  assert.equal(mergeSnapshot(s, snapshot).changed, false)
})

// --- a property test: a primary and two secondaries, any order through the primary ----------------------

function prng(seed: number): () => number {
  let x = seed >>> 0 || 1
  return () => {
    x ^= x << 13
    x ^= x >>> 17
    x ^= x << 5
    return (x >>> 0) / 2 ** 32
  }
}

test('three servers end in the same state whatever order the snapshots are merged in through the primary', (t) => {
  for (let seed = 1; seed <= 25; seed++) {
    const random = prng(seed)
    const pick = <T>(list: T[]): T => list[Math.floor(random() * list.length)]!
    const p = tempDatabase(t).db
    const s1 = tempDatabase(t).db
    const s2 = tempDatabase(t).db
    let time = Date.UTC(2026, 10, 3)
    // Each server's clock: secondary 2 runs 10 s behind.
    const clocks = new Map<Db, () => number>([
      [p, () => time],
      [s1, () => time + 3],
      [s2, () => time - 10_000],
    ])
    mergeSnapshot(s1, buildSnapshot(p).snapshot, true)
    mergeSnapshot(s2, buildSnapshot(p).snapshot, true)
    const servers = [p, s1, s2]
    const handles = ['sam', 'alex', 'kim', 'lee']
    for (let step = 0; step < 60; step++) {
      time += Math.floor(random() * 5000)
      const db = pick(servers)
      const now = clocks.get(db)!
      const op = random()
      const active = db.prepare('SELECT d.id, m.handle FROM devices d JOIN members m ON m.id = d.member_id WHERE d.revoked_at IS NULL AND m.removed_at IS NULL').all() as Array<{ id: string; handle: string }>
      try {
        if (op < 0.2) {
          const handle = pick(handles)
          const exists = p.prepare('SELECT 1 FROM members WHERE handle = ? AND removed_at IS NULL').get(handle) !== undefined
          if (exists) addDevice(p, clocks.get(p)!, handle, `dev${step}`)
          else join(p, clocks.get(p)!, handle)
        } else if (op < 0.35 && active.length > 0) {
          renameDevice(db, pick(active).id, `name${step}`, now)
        } else if (op < 0.45 && active.length > 0) {
          renameMember(db, pick(active).handle, `Name ${step}`, now)
        } else if (op < 0.5) {
          setTeamName(db, `Team ${step}`, now)
        } else if (op < 0.6 && active.length > 0) {
          revokeDevice(db, pick(active).id, now)
        } else if (op < 0.68 && active.length > 0) {
          removeMember(db, pick(active).handle, now)
        } else if (op < 0.75 && active.length > 0) {
          leave(db, pick(active).id, now)
        } else {
          const secondary = pick([s1, s2])
          if (random() < 0.5) mergeSnapshot(secondary, buildSnapshot(p).snapshot)
          else mergeSnapshot(p, buildSnapshot(secondary).snapshot)
        }
      } catch (error) {
        assert.ok(!(error instanceof MergeConflict), `seed ${seed}, step ${step}: ${(error as Error).message}`)
      }
    }
    for (let round = 0; round < 3; round++) {
      for (const secondary of [s1, s2]) {
        mergeSnapshot(p, buildSnapshot(secondary).snapshot)
        mergeSnapshot(secondary, buildSnapshot(p).snapshot)
      }
    }
    const final = buildSnapshot(p).snapshot
    assert.deepEqual(buildSnapshot(s1).snapshot, final, `seed ${seed}: secondary 1`)
    assert.deepEqual(buildSnapshot(s2).snapshot, final, `seed ${seed}: secondary 2`)
    for (const db of servers) db.close()
  }
})

// --- size ---------------------------------------------------------------------------------------------------

test('a snapshot of 10,000 members with one device each and the longest names stays under 16 MiB', () => {
  const longest = '😀'.repeat(64)
  const snapshot: Snapshot = { team: { id: `team_${'a'.repeat(32)}`, name: longest, nameAt: 1 }, members: [], devices: [] }
  for (let i = 0; i < 10_000; i++) {
    const hex = i.toString(16).padStart(32, '0')
    snapshot.members.push({ id: `m_${hex}`, handle: `h${hex.slice(1)}`.slice(0, 32).padEnd(32, 'x'), displayName: longest, displayNameAt: 1_790_000_000_000, createdAt: 1_790_000_000_000, removedAt: 1_790_000_000_000 })
    snapshot.devices.push({ id: `d_${hex}`, memberId: `m_${hex}`, name: longest, nameAt: 1_790_000_000_000, secretHash: 'f'.repeat(64), createdAt: 1_790_000_000_000, revokedAt: 1_790_000_000_000 })
  }
  const frame = encodeState(1, snapshot, { servers: [] })
  assert.notEqual(frame, null)
  assert.ok(Buffer.byteLength(frame!) < MAX_PEER_FRAME_BYTES)
})

test('a snapshot over the limit is not encoded', (t) => {
  const { p } = pair(t)
  assert.equal(encodeState(1, buildSnapshot(p).snapshot, {}, 100), null)
})
