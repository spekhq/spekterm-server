/**
 * Exchanging membership between a primary and two secondaries (`team-servers` spec: "Exchanging membership", "Each
 * server keeps its own handoffs and grants"; design D4–D6, D10, D11, D13).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { membershipVersion, openDataDir } from '../src/db.ts'
import { handoffStatus } from '../src/handoffs.ts'
import { createGrant } from '../src/relay.ts'
import { createInvite, join as joinTeam, removeMember, renameMember, revokeDevice } from '../src/team.ts'
import { TestClient } from './helpers/client.ts'
import { TLS_CLIENT, type Node, type Team, makeTeam, until } from './helpers/peers.ts'

const P = { protocol: [1] }
type Cred = { device: { id: string }; deviceSecret: string; member: { id: string } }

function seed(node: Node, handle: string, deviceName = 'desk'): Cred {
  return joinTeam(node.db!, { code: createInvite(node.db!, {}, Date.now).code, handle, displayName: handle.toUpperCase(), deviceName }, Date.now)
}

async function connect(node: Node, cred: Cred) {
  const client = await TestClient.open(node.connectUrl, TLS_CLIENT)
  const answer = await client.request('hello', { ...P, deviceId: cred.device.id, deviceSecret: cred.deviceSecret })
  assert.equal(answer.ok, true, JSON.stringify(answer.e))
  return client
}

const knows = (node: Node, deviceId: string) => node.db!.prepare('SELECT 1 FROM devices WHERE id = ?').get(deviceId) !== undefined
const revoked = (node: Node, deviceId: string) =>
  (node.db!.prepare('SELECT revoked_at FROM devices WHERE id = ?').get(deviceId) as { revoked_at: number | null } | undefined)?.revoked_at != null
/** Runs a change on a node's data directory from another connection, as the admin command line does. */
function cli<T>(node: Node, fn: (db: ReturnType<typeof openDataDir>) => T): T {
  const db = openDataDir(node.dir)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
const hub = (node: Node) => node.server!.peers as unknown as { linked(n: number): boolean }

async function linkedTeam(t: Parameters<typeof makeTeam>[0], extra: Parameters<Team['start']>[1] = {}) {
  const team = await makeTeam(t, 2)
  const [s1, s2] = team.secondaries as [Node, Node]
  await team.start(team.primary, extra)
  const sam = seed(team.primary, 'sam')
  const alex = seed(team.primary, 'alex')
  await team.start(s1, extra)
  await team.start(s2, extra)
  await until(() => knows(s1, alex.device.id) && knows(s2, alex.device.id), 10_000, 'both secondaries to adopt')
  await until(() => hub(team.primary).linked(1) && hub(team.primary).linked(2), 5_000, 'both links')
  return { team, s1, s2, sam, alex }
}

test('a revocation on the primary closes the device on a secondary within 15 s; one on secondary 1 reaches secondary 2 through the primary within 25 s', async (t) => {
  const { team, s1, s2, sam, alex } = await linkedTeam(t)
  const onS1 = await connect(s1, sam)
  const started = Date.now()
  cli(team.primary, (db) => revokeDevice(db, sam.device.id, Date.now))
  assert.equal((await onS1.closed).code, 4004)
  assert.ok(Date.now() - started < 15_000)
  const onS2 = await connect(s2, alex)
  const again = Date.now()
  cli(s1, (db) => revokeDevice(db, alex.device.id, Date.now))
  assert.equal((await onS2.closed).code, 4004)
  assert.ok(Date.now() - again < 25_000)
})

test('a change made by the command line on a secondary reaches the primary within 10 s with no client connected', async (t) => {
  const { team, s1 } = await linkedTeam(t)
  const started = Date.now()
  cli(s1, (db) => renameMember(db, 'sam', 'Sam W.', Date.now))
  const name = () => (team.primary.db!.prepare("SELECT display_name FROM members WHERE handle = 'sam'").get() as { display_name: string }).display_name
  await until(() => name() === 'Sam W.', 10_000, 'the rename on the primary')
  assert.ok(Date.now() - started < 10_000)
})

test('a new device reaches every secondary within 10 s; leaving on a secondary reaches the others', async (t) => {
  const { team, s1, s2, sam } = await linkedTeam(t)
  const laptop = joinTeam(team.primary.db!, { code: createInvite(team.primary.db!, { memberHandle: 'sam' }, Date.now).code, deviceName: 'laptop' }, Date.now)
  await until(() => knows(s1, laptop.device.id) && knows(s2, laptop.device.id), 10_000, 'the new device on both secondaries')
  for (const node of [s1, s2]) await (await connect(node, { ...laptop, member: sam.member })).close()
  const client = await connect(s1, sam)
  const left = await client.request('device.leave', {})
  assert.equal(left.r.memberRemoved, false)
  assert.equal(revoked(s1, sam.device.id), true)
  await until(() => revoked(team.primary, sam.device.id) && revoked(s2, sam.device.id), 10_000, 'the leave on the others')
})

test('echo: once a change has settled, no server keeps changing', async (t) => {
  const { team, s1, s2 } = await linkedTeam(t)
  renameMember(s1.db!, 'alex', 'Alex B.', Date.now)
  const name = (node: Node) => (node.db!.prepare("SELECT display_name FROM members WHERE handle = 'alex'").get() as { display_name: string }).display_name
  await until(() => [team.primary, s1, s2].every((n) => name(n) === 'Alex B.'), 10_000, 'the rename everywhere')
  await new Promise((resolve) => setTimeout(resolve, 500))
  const versions = [team.primary, s1, s2].map((n) => membershipVersion(n.db!))
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  assert.deepEqual([team.primary, s1, s2].map((n) => membershipVersion(n.db!)), versions)
})

test("a removed member's pending handoff on the primary expires when the removal is made on a secondary, and its sender is told", async (t) => {
  const { team, s1, alex } = await linkedTeam(t)
  const sender = await connect(team.primary, alex)
  const sent = await sender.request('handoff.send', { clientId: 'c1', to: 'sam', payload: { enc: 'none', title: 'T', body: 'B' } })
  assert.equal((await sender.request('handoff.sync', {})).r.more, false)
  cli(s1, (db) => removeMember(db, 'sam', Date.now))
  const event = await sender.nextEvent('handoff.status', 10_000)
  assert.equal(event.d.id, sent.r.handoff.id)
  assert.equal(event.d.status, 'expired')
  assert.equal(event.d.to.removed, true)
  sender.close()
})

test('a link down for a while with changes on both sides comes back to one membership; the other link stays up meanwhile', async (t) => {
  const { team, s1, s2, sam, alex } = await linkedTeam(t)
  await team.stop(s1)
  revokeDevice(team.primary.db!, sam.device.id, Date.now)
  cli(s1, (db) => renameMember(db, 'alex', 'Alex from S1', Date.now))
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(hub(team.primary).linked(2), true)
  await team.start(s1)
  const name = (node: Node) => (node.db!.prepare("SELECT display_name FROM members WHERE handle = 'alex'").get() as { display_name: string }).display_name
  await until(() => [team.primary, s1, s2].every((n) => name(n) === 'Alex from S1' && revoked(n, sam.device.id)), 10_000, 'one membership')
  void alex
})

test('a peer.state left unanswered ends only that link', async (t) => {
  const { team, s1 } = await linkedTeam(t)
  await team.stop(s1)
  const raw = await TestClient.open(`${team.primary.url}/peer`, TLS_CLIENT)
  const teamId = (team.primary.db!.prepare('SELECT team_id FROM team').get() as { team_id: string }).team_id
  assert.equal((await raw.request('peer.hello', { ...P, secret: s1.secret, url: s1.url, team: teamId })).ok, true)
  const closed = await raw.closed
  assert.equal(closed.code, 4003)
  assert.equal(hub(team.primary).linked(2), true)
})

test('nothing private crosses: no handoff text, device secret or invite code in what the primary sends', async (t) => {
  const { team, s1, alex } = await linkedTeam(t)
  const sender = await connect(team.primary, alex)
  await sender.request('handoff.send', { clientId: 'c1', to: 'sam', payload: { enc: 'none', title: 'marker-title-31f', body: 'marker-body-8c2' } })
  sender.close()
  const fresh = seed(team.primary, 'kim')
  const invite = createInvite(team.primary.db!, {}, Date.now)
  await team.stop(s1)
  const raw = await TestClient.open(`${team.primary.url}/peer`, TLS_CLIENT)
  const teamId = (team.primary.db!.prepare('SELECT team_id FROM team').get() as { team_id: string }).team_id
  await raw.request('peer.hello', { ...P, secret: s1.secret, url: s1.url, team: teamId })
  const state = await new Promise<string>((resolve) => raw.ws.once('message', (data) => resolve(String(data))))
  raw.close()
  assert.match(state, /"peer.state"/)
  for (const secret of ['marker-title-31f', 'marker-body-8c2', fresh.deviceSecret, invite.code]) assert.equal(state.includes(secret), false, secret)
  assert.equal(state.includes(fresh.device.id), true)
})

test('each server keeps its own handoffs, grants and hourly count', async (t) => {
  const { team, s1, sam, alex } = await linkedTeam(t, { relay: { enabled: true }, handoffRatePerHour: 1 })
  // Recipient connected only to the primary: the handoff waits on the secondary it was sent through.
  const recipient = await connect(team.primary, sam)
  const sender = await connect(s1, alex)
  const sent = await sender.request('handoff.send', { clientId: 'c1', to: 'sam', payload: { enc: 'none', title: 'T', body: 'B' } })
  assert.equal(sent.ok, true, JSON.stringify(sent.e))
  assert.equal(await recipient.noEvent('handoff.incoming', 500), true)
  assert.equal(handoffStatus(s1.db!, sent.r.handoff.id), 'pending')
  const onS1 = await connect(s1, sam)
  assert.equal((await onS1.nextEvent('handoff.incoming', 5_000)).d.id, sent.r.handoff.id)
  // The hourly limit counts per server.
  assert.equal((await sender.request('handoff.send', { clientId: 'c2', to: 'sam', payload: { enc: 'none', title: 'T', body: 'B' } })).e?.code, 'RATE_LIMITED')
  const onPrimary = await connect(team.primary, alex)
  assert.equal((await onPrimary.request('handoff.send', { clientId: 'c3', to: 'sam', payload: { enc: 'none', title: 'T', body: 'B' } })).ok, true)
  // A grant made on the primary is unknown on the secondary.
  const grant = createGrant(team.primary.db!, sam.device.id, 'phone', Date.now)
  const phone = await TestClient.open(`${s1.url}/relay`, TLS_CLIENT)
  assert.equal((await phone.request('relay.open', { ...P, grant: grant.grant.id, secret: grant.secret })).e?.code, 'GRANT_INVALID')
  for (const c of [recipient, sender, onS1, onPrimary]) c.close()
})
