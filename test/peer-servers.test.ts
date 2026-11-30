/**
 * The team's servers as clients see them (`team-servers` spec: "The team's servers", "Devices a server has not heard
 * of", "The first link"; `server-connection` and `team-membership` deltas), with a primary and secondaries running.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { DATABASE_FILE } from '../src/db.ts'
import { createInvite, join as joinTeam, revokeDevice, setTeamName } from '../src/team.ts'
import { TestClient } from './helpers/client.ts'
import { TLS_CLIENT, type Node, type Team, makeTeam, until } from './helpers/peers.ts'
import { testServer } from './helpers/server.ts'

const P = { protocol: [1] }
type Cred = { device: { id: string }; deviceSecret: string }

function seed(node: Node, handle = 'sam', deviceName = 'desk'): Cred {
  return joinTeam(node.db!, { code: createInvite(node.db!, {}, Date.now).code, handle, displayName: handle.toUpperCase(), deviceName }, Date.now)
}

async function hello(node: Node, cred: Cred) {
  const client = await TestClient.open(node.connectUrl, TLS_CLIENT)
  const answer = await client.request('hello', { ...P, deviceId: cred.device.id, deviceSecret: cred.deviceSecret })
  return { client, answer }
}

/** Hello on a node and closes; the answer. */
async function helloOnce(node: Node, cred: Cred) {
  const { client, answer } = await hello(node, cred)
  client.close()
  return answer
}

const knows = (node: Node, deviceId: string) => node.db!.prepare('SELECT 1 FROM devices WHERE id = ?').get(deviceId) !== undefined

test('a single server answers without servers; team ids follow the identifier format', async (t) => {
  const s = await testServer(t)
  const sam = joinTeam(s.db, { code: createInvite(s.db, {}, Date.now).code, handle: 'sam', displayName: 'Sam', deviceName: 'desk' }, Date.now)
  const client = await TestClient.open(s.url)
  const answer = await client.request('hello', { ...P, deviceId: sam.device.id, deviceSecret: sam.deviceSecret })
  client.close()
  assert.equal(answer.r.servers, undefined)
  assert.match(answer.r.team.id, /^team_[0-9a-f]{32}$/)
  assert.match(answer.r.team.id, /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/)
  for (const id of [answer.r.member.id, answer.r.device.id]) assert.match(id, /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/)
  const joinClient = await TestClient.open(s.url)
  const joined = await joinClient.request('join', { ...P, code: createInvite(s.db, {}, Date.now).code, handle: 'alex', displayName: 'Alex', deviceName: 'desk' })
  joinClient.close()
  assert.equal(joined.r.team.id, answer.r.team.id)
  const upgrade = new WebSocket(s.url.replace('/connect', '/peer'))
  const status = await new Promise<number>((resolve) => upgrade.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)))
  assert.equal(status, 404)
})

test('learning secondaries: only linked ones are listed, the first link of each closes client connections once, the list is the same everywhere', async (t) => {
  const team = await makeTeam(t, 2)
  const [s1, s2] = team.secondaries as [Node, Node]
  await team.start(team.primary)
  setTeamName(team.primary.db!, 'Billing crew')
  const sam = seed(team.primary)
  const first = await hello(team.primary, sam)
  assert.deepEqual(first.answer.r.servers, [{ url: team.primary.url, role: 'primary', fp: team.primary.tls.fingerprint }])
  const teamId = first.answer.r.team.id

  // Secondary 2 links first: the primary closes client connections once, and the new list names it.
  await team.start(s2)
  assert.equal((await first.client.closed).code, 1001)
  await until(() => knows(s2, sam.device.id), 10_000, 'secondary 2 to adopt')
  const afterS2 = await helloOnce(team.primary, sam)
  assert.deepEqual(afterS2.r.servers, [
    { url: team.primary.url, role: 'primary', fp: team.primary.tls.fingerprint },
    { url: s2.url, role: 'secondary', fp: s2.tls.fingerprint },
  ])
  const onS2 = await helloOnce(s2, sam)
  assert.equal(onS2.ok, true, JSON.stringify(onS2.e))
  assert.equal(onS2.r.team.id, teamId)
  assert.equal(onS2.r.team.name, 'Billing crew')
  assert.equal(afterS2.r.team.name, 'Billing crew')

  // Secondary 1 links: every server gives the same list within seconds.
  const second = await hello(team.primary, sam)
  await team.start(s1)
  assert.equal((await second.client.closed).code, 1001)
  const expected = [
    { url: team.primary.url, role: 'primary', fp: team.primary.tls.fingerprint },
    { url: s1.url, role: 'secondary', fp: s1.tls.fingerprint },
    { url: s2.url, role: 'secondary', fp: s2.tls.fingerprint },
  ]
  await until(() => knows(s1, sam.device.id), 10_000, 'secondary 1 to adopt')
  await new Promise((resolve) => setTimeout(resolve, 500))
  for (const node of [team.primary, s1, s2]) assert.deepEqual((await helloOnce(node, sam)).r.servers, expected, node.name)

  // A known secondary linking again closes nothing.
  const third = await hello(team.primary, sam)
  await team.stop(s1)
  await team.start(s1)
  await until(() => team.primary.server!.peers !== null && (team.primary.server!.peers as any).linked(1), 5_000, 'secondary 1 to link again')
  const stillOpen = await Promise.race([third.client.closed.then(() => false), new Promise((resolve) => setTimeout(() => resolve(true), 800))])
  assert.equal(stillOpen, true)
  third.client.close()

  // A secondary restarted while the primary is down still answers the list it last received.
  await team.stop(team.primary)
  await team.stop(s2)
  await team.start(s2)
  assert.deepEqual((await helloOnce(s2, sam)).r.servers, expected)
})

test('devices a secondary has not heard of are answered DEVICE_NOT_SYNCED; known revoked ones AUTH_FAILED; joining there is INVITE_UNKNOWN', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]

  // Before its first link.
  await team.start(s1)
  const stranger = await helloOnce(s1, { device: { id: 'd_unknown' }, deviceSecret: 'x' })
  assert.equal(stranger.e?.code, 'DEVICE_NOT_SYNCED')

  // The primary holds its changes back (no change check), so a new device reaches the secondary only at the periodic exchange.
  await team.start(team.primary, {}, { changeCheckMs: 60_000, periodicMs: 1_500 })
  const sam = seed(team.primary)
  await until(() => knows(s1, sam.device.id), 5_000, 'the first exchange')
  const kim = seed(team.primary, 'kim')
  const { client, answer } = await hello(s1, kim)
  assert.equal(answer.e?.code, 'DEVICE_NOT_SYNCED')
  assert.equal((await client.closed).code, 4003)
  await until(() => knows(s1, kim.device.id), 5_000, 'the periodic exchange')
  assert.equal((await helloOnce(s1, kim)).ok, true)

  // Revoked on the primary and merged: AUTH_FAILED on the secondary.
  revokeDevice(team.primary.db!, kim.device.id, Date.now)
  await until(() => (s1.db!.prepare('SELECT revoked_at FROM devices WHERE id = ?').get(kim.device.id) as { revoked_at: number | null }).revoked_at !== null, 5_000, 'the revocation')
  assert.equal((await helloOnce(s1, kim)).e?.code, 'AUTH_FAILED')

  // Joining on the secondary: invites exist only on the primary.
  const joinClient = await TestClient.open(s1.connectUrl, TLS_CLIENT)
  const joined = await joinClient.request('join', { ...P, code: createInvite(team.primary.db!, {}, Date.now).code, handle: 'lee', displayName: 'Lee', deviceName: 'desk' })
  joinClient.close()
  assert.equal(joined.e?.code, 'INVITE_UNKNOWN')

  // The primary, having merged the secondary's membership, refuses unknown devices.
  await until(() => team.primary.server!.peers!.unknownDevice() === 'AUTH_FAILED', 5_000, 'the primary to merge')
  assert.equal((await helloOnce(team.primary, { device: { id: 'd_unknown' }, deviceSecret: 'x' })).e?.code, 'AUTH_FAILED')
})

test('relay.accept on a secondary answers an unknown device DEVICE_NOT_SYNCED', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  await team.start(s1, { relay: { enabled: true } })
  const leg = await TestClient.open(`${s1.url}/relay`, TLS_CLIENT)
  const answer = await leg.request('relay.accept', { ...P, deviceId: 'd_unknown', deviceSecret: 'x', tunnel: 't_x' })
  assert.equal(answer.e?.code, 'DEVICE_NOT_SYNCED')
  assert.equal((await leg.closed).code, 4003)
})

/** Copies a stopped node's data files aside, or back. */
function backup(node: Node, to: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    const from = join(node.dir, `${DATABASE_FILE}${suffix}`)
    if (existsSync(from)) copyFileSync(from, join(to, `${DATABASE_FILE}${suffix}`))
  }
}
function restore(node: Node, from: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(join(node.dir, `${DATABASE_FILE}${suffix}`), { force: true })
    const file = join(from, `${DATABASE_FILE}${suffix}`)
    if (existsSync(file)) copyFileSync(file, join(node.dir, `${DATABASE_FILE}${suffix}`))
  }
}

async function restoredPrimary(t: Parameters<typeof makeTeam>[0], lagging: 's1-stale' | 'fresh-s2') {
  const team: Team = await makeTeam(t, 2)
  const [s1, s2] = team.secondaries as [Node, Node]
  const saved = join(team.primary.dir, '..')
  const backupDir = join(saved, 'backup')
  const { mkdirSync } = await import('node:fs')
  mkdirSync(backupDir)
  await team.start(team.primary)
  const sam = seed(team.primary)
  const linkedHolders = lagging === 's1-stale' ? [s1, s2] : [s1]
  for (const node of linkedHolders) await team.start(node)
  for (const node of linkedHolders) await until(() => knows(node, sam.device.id), 10_000, `${node.name} to adopt`)
  await team.stop(team.primary)
  backup(team.primary, backupDir)
  // A device created after the backup reaches only the holder.
  const holder = lagging === 's1-stale' ? s2 : s1
  if (lagging === 's1-stale') await team.stop(s1)
  await team.start(team.primary)
  const late = seed(team.primary, 'kim')
  await until(() => knows(holder, late.device.id), 10_000, 'the holder to learn the late device')
  await team.stop(team.primary)
  await team.stop(holder)
  restore(team.primary, backupDir)
  return { team, sam, late, holder, other: lagging === 's1-stale' ? s1 : s2 }
}

test('a primary restored from an older backup waits for every secondary that might hold a lost device: a lagging one coming back first is not enough', async (t) => {
  const { team, late, holder, other } = await restoredPrimary(t, 's1-stale')
  await team.start(other)
  await team.start(team.primary)
  await until(() => (team.primary.server!.peers as any).linked(1), 10_000, 'the lagging secondary to link')
  await new Promise((resolve) => setTimeout(resolve, 500))
  assert.equal(knows(team.primary, late.device.id), false)
  assert.equal((await helloOnce(team.primary, late)).e?.code, 'DEVICE_NOT_SYNCED')
  await team.start(holder)
  await until(() => knows(team.primary, late.device.id), 10_000, 'the holder to give it back')
  assert.equal((await helloOnce(team.primary, late)).ok, true)
})

test('a primary restored from an older backup: a fresh secondary linking first does not close the window', async (t) => {
  const { team, sam, late, holder, other } = await restoredPrimary(t, 'fresh-s2')
  await team.start(team.primary)
  const watcher = await hello(team.primary, sam)
  await team.start(other)
  assert.equal((await watcher.client.closed).code, 1001, 'the fresh secondary linking makes clients reconnect')
  await until(() => (team.primary.server!.peers as any).linked(2), 10_000, 'the fresh secondary to link')
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal((await helloOnce(team.primary, late)).e?.code, 'DEVICE_NOT_SYNCED')
  await team.start(holder)
  await until(() => knows(team.primary, late.device.id), 10_000, 'the holder to give it back')
  assert.equal((await helloOnce(team.primary, late)).ok, true)
})

test('turning a used server into a secondary is refused at startup', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  await team.start(team.primary)
  // Give the secondary a team of its own, as a single server.
  const { openDataDir } = await import('../src/db.ts')
  const db = openDataDir(s1.dir)
  joinTeam(db, { code: createInvite(db, {}, Date.now).code, handle: 'own', displayName: 'Own', deviceName: 'desk' }, Date.now)
  db.close()
  await assert.rejects(team.start(s1), /a secondary starts from an empty data directory/)
})
