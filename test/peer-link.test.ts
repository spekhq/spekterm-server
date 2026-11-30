/** The peer links themselves (`team-servers` spec, "The peer links"; design D4): handshake, refusals, dialing, shutdown. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Socket } from 'node:net'
import { once } from 'node:events'
import { WebSocket } from 'ws'
import { PeerDialer } from '../src/peer.ts'
import { TestClient } from './helpers/client.ts'
import { TLS_CLIENT, type Node, makeTeam, until } from './helpers/peers.ts'
import { tempDatabase } from './helpers/db.ts'

const P = { protocol: [1] }

const teamIdOf = (node: Node) => (node.db!.prepare('SELECT team_id FROM team').get() as { team_id: string }).team_id
const hub = (node: Node) => node.server!.peers as unknown as { linked(n: number): boolean }

/** A raw `/peer` client acting as a secondary. */
async function rawLink(node: Node) {
  return TestClient.open(`${node.url}/peer`, TLS_CLIENT)
}

test('wrong secret: AUTH_FAILED then 4003, logged on both servers, retried every 60 s (shortened)', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  await team.start(team.primary)
  const config = team.configOf(s1)
  if (config.role !== 'secondary') throw new Error('expected a secondary')
  await team.start(s1, { peer: { config: { ...config, primary: { ...config.primary, secret: 'w'.repeat(32) } }, publicUrl: s1.url, ownFingerprint: null, timings: { dialTimeoutMs: 1000, refusedRetryMs: 300, backoffStartMs: 50 } } })
  await until(() => s1.logs.filter((l) => l.includes('peer.hello refused: AUTH_FAILED')).length >= 2, 5_000, 'two refused attempts')
  assert.ok(team.primary.logs.some((l) => l.includes('link refused: AUTH_FAILED')))
  const raw = await rawLink(team.primary)
  const answer = await raw.request('peer.hello', { ...P, secret: 'w'.repeat(32), url: s1.url, team: null })
  assert.equal(answer.e?.code, 'AUTH_FAILED')
  assert.equal((await raw.closed).code, 4003)
})

test("two machines with one secondary's settings: the second is refused PEER_MISMATCH (url) and the first link stays", async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  await team.start(team.primary)
  await team.start(s1)
  await until(() => hub(team.primary).linked(1), 5_000, 'secondary 1 to link')
  const copy = await rawLink(team.primary)
  const answer = await copy.request('peer.hello', { ...P, secret: s1.secret, url: 'wss://127.0.0.1:1', team: teamIdOf(team.primary) })
  assert.deepEqual([answer.e?.code, answer.e?.detail], ['PEER_MISMATCH', { field: 'url' }])
  assert.equal((await copy.closed).code, 4003)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(hub(team.primary).linked(1), true)
})

test('pointed at another team: PEER_MISMATCH (team) and nothing merged', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  await team.start(team.primary)
  const raw = await rawLink(team.primary)
  const answer = await raw.request('peer.hello', { ...P, secret: s1.secret, url: s1.url, team: `team_${'0'.repeat(32)}` })
  assert.deepEqual([answer.e?.code, answer.e?.detail], ['PEER_MISMATCH', { field: 'team' }])
})

test('/peer on a secondary is 404; a silent link is closed with 4001; other first requests are UNKNOWN_OPERATION', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  await team.start(team.primary)
  await team.start(s1)
  const upgrade = new WebSocket(`${s1.url}/peer`, TLS_CLIENT)
  const status = await new Promise<number>((resolve) => upgrade.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)))
  assert.equal(status, 404)
  const silent = await rawLink(team.primary)
  assert.equal((await silent.closed).code, 4001)
  const other = await rawLink(team.primary)
  assert.equal((await other.request('peer.state', {})).e?.code, 'UNKNOWN_OPERATION')
  assert.equal((await other.closed).code, 4003)
})

test("a half-open link is replaced by the same secondary's new one (4006); another secondary's link stays", async (t) => {
  const team = await makeTeam(t, 2)
  const [s1, s2] = team.secondaries as [Node, Node]
  await team.start(team.primary)
  await team.start(s2)
  await until(() => hub(team.primary).linked(2), 5_000, 'secondary 2 to link')
  const first = await rawLink(team.primary)
  assert.equal((await first.request('peer.hello', { ...P, secret: s1.secret, url: s1.url, team: null })).ok, true)
  const second = await rawLink(team.primary)
  assert.equal((await second.request('peer.hello', { ...P, secret: s1.secret, url: s1.url, team: null })).ok, true)
  assert.equal((await first.closed).code, 4006)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(hub(team.primary).linked(2), true)
  second.close()
})

test('frames on /peer: 12 MiB is read, over 16 MiB closes with 1009', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  await team.start(team.primary)
  const raw = await rawLink(team.primary)
  assert.equal((await raw.request('peer.hello', { ...P, secret: s1.secret, url: s1.url, team: null })).ok, true)
  const big = await raw.request('peer.state', { snapshot: { padding: 'x'.repeat(12 * 1024 * 1024) } })
  assert.equal(big.e?.code, 'BAD_PARAMS')
  raw.ws.send(JSON.stringify({ t: 'req', id: 99, m: 'peer.state', p: { padding: 'x'.repeat(17 * 1024 * 1024) } }))
  assert.equal((await raw.closed).code, 1009)
})

test("wrong pin: the secondary sends nothing, logs a certificate mismatch and retries; the primary sees no link", async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  await team.start(team.primary)
  const config = team.configOf(s1)
  if (config.role !== 'secondary') throw new Error('expected a secondary')
  await team.start(s1, { peer: { config: { ...config, primary: { ...config.primary, fp: 'A'.repeat(64) } }, publicUrl: s1.url, ownFingerprint: null, timings: { refusedRetryMs: 300, dialTimeoutMs: 1000 } } })
  await until(() => s1.logs.filter((l) => l.includes('does not match PEER_FP')).length >= 2, 5_000, 'two certificate mismatches')
  assert.deepEqual(team.primary.logs.filter((l) => l.startsWith('peer:')), [])
})

test('a primary that accepts TCP and never answers TLS: each attempt is given up after the dial timeout, and the secondary links once it answers', async (t) => {
  const team = await makeTeam(t, 1)
  const [s1] = team.secondaries as [Node]
  const sockets: Socket[] = []
  const blackhole = createServer((socket) => sockets.push(socket))
  blackhole.listen(team.primary.port, '127.0.0.1')
  await once(blackhole, 'listening')
  await team.start(s1, {}, { dialTimeoutMs: 400 })
  await until(() => s1.logs.filter((l) => l.includes('no answer to peer.hello within 400 ms')).length >= 2, 5_000, 'two timed-out attempts')
  for (const socket of sockets) socket.destroy()
  await new Promise<void>((resolve) => blackhole.close(() => resolve()))
  await team.start(team.primary)
  await until(() => hub(team.primary).linked(1), 10_000, 'the link once the primary answers')
})

test('the secondary redials after the primary restarts; a stopped secondary leaves no link while the other stays', async (t) => {
  const team = await makeTeam(t, 2)
  const [s1, s2] = team.secondaries as [Node, Node]
  await team.start(team.primary)
  await team.start(s1)
  await team.start(s2)
  await until(() => hub(team.primary).linked(1) && hub(team.primary).linked(2), 5_000, 'both secondaries to link')
  await team.stop(s1)
  await until(() => !hub(team.primary).linked(1), 5_000, 'secondary 1 link to end')
  assert.equal(hub(team.primary).linked(2), true)
  await team.stop(team.primary)
  await team.start(team.primary)
  await until(() => hub(team.primary).linked(2), 10_000, 'secondary 2 to redial')
})

test("the secondary's backoff: 1 s doubling to 60 s, within ±20 %", (t) => {
  const { db } = tempDatabase(t)
  const host = { db, now: Date.now, log: () => {}, closeClients: () => {} }
  const config = { role: 'secondary' as const, primary: { url: 'wss://127.0.0.1:1', fp: null, secret: 's'.repeat(32) } }
  const middle = new PeerDialer(host, config, { url: 'wss://127.0.0.1:2', fp: null }, {}, () => 0.5)
  assert.deepEqual(Array.from({ length: 8 }, () => middle.backoff()), [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000])
  const low = new PeerDialer(host, config, { url: 'wss://127.0.0.1:2', fp: null }, {}, () => 0)
  const high = new PeerDialer(host, config, { url: 'wss://127.0.0.1:2', fp: null }, {}, () => 0.999999)
  assert.equal(low.backoff(), 800)
  assert.equal(high.backoff(), 1200)
})
