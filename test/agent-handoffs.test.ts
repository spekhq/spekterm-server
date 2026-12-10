/**
 * Handoffs sent by an agent (`agent-access`, "Handing off from an agent", "What an agent sees"; `handoff-delivery` and
 * `handoff-status` deltas; design D10, D12).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { agentServer, bearerKey, callTool, connectDevice, ID_FORMAT } from './helpers/agents.ts'
import { seedMember } from './helpers/server.ts'

type Server = Awaited<ReturnType<typeof agentServer>>

async function deliverAndAck(s: Server, desktop: Awaited<ReturnType<typeof connectDevice>>, id: string) {
  const incoming = await desktop.nextEvent('handoff.incoming')
  assert.equal(incoming.d.id, id)
  assert.equal((await desktop.request('handoff.received', { id })).ok, true)
  return incoming
}

test("an agent's handoff goes to its own member, carrying the agent", async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db, 'sam', 'Codex')
  const desktop = await connectDevice(s.url, s.sam)
  t.after(() => desktop.close())
  const sent = await callTool(s.base, key.bearer, 'hand_off', { title: 'Fix the build', body: 'x'.repeat(5000) })
  assert.equal(sent.isError, undefined)
  assert.equal(sent.structuredContent.status, 'pending')
  assert.equal(sent.structuredContent.duplicate, false)
  const incoming = await desktop.nextEvent('handoff.incoming')
  assert.equal(incoming.d.id, sent.structuredContent.id)
  assert.deepEqual(incoming.d.from, { id: s.sam.member.id, handle: 'sam', displayName: 'SAM' })
  assert.deepEqual(incoming.d.agent, { id: key.id, name: 'Codex' })
  assert.deepEqual(incoming.d.payload, { enc: 'none', title: 'Fix the build', body: 'x'.repeat(5000) })
  assert.match(incoming.d.agent.id, ID_FORMAT)
  assert.match(incoming.d.clientId, ID_FORMAT)
  assert.match(incoming.d.clientId, /^a-[A-Z2-7]{32}$/)
  const row = s.db.prepare('SELECT sender_member_id, recipient_member_id, sender_device_id, sender_agent_id FROM handoffs').get() as Record<string, unknown>
  assert.deepEqual({ ...row }, { sender_member_id: s.sam.member.id, recipient_member_id: s.sam.member.id, sender_device_id: null, sender_agent_id: key.id })
  assert.ok(s.logs.some((l) => l === `mcp: agent key ${key.id} called hand_off: handoff ${sent.structuredContent.id}`))
})

test('a handoff from a device carries no agent; a device sending to itself is still refused', async (t) => {
  const s = await agentServer(t)
  const alex = seedMember(s.db, 'alex', 'alex desk')
  const sender = await connectDevice(s.url, alex)
  const desktop = await connectDevice(s.url, s.sam)
  t.after(() => (sender.close(), desktop.close()))
  const sent = await sender.request('handoff.send', { clientId: 'c1', to: 'sam', payload: { enc: 'none', title: 'T', body: 'B' } })
  assert.equal(sent.ok, true)
  const incoming = await desktop.nextEvent('handoff.incoming')
  assert.equal('agent' in incoming.d, false)
  const self = await desktop.request('handoff.send', { clientId: 'c2', to: 'sam', payload: { enc: 'none', title: 'T', body: 'B' } })
  assert.equal(self.e?.code, 'RECIPIENT_IS_SELF')
})

test('agents and devices share the hourly rate', async (t) => {
  const s = await agentServer(t, { handoffRatePerHour: 3 })
  seedMember(s.db, 'alex', 'alex desk')
  const key = bearerKey(s.db)
  const desktop = await connectDevice(s.url, s.sam)
  t.after(() => desktop.close())
  for (const clientId of ['c1', 'c2']) {
    assert.equal((await desktop.request('handoff.send', { clientId, to: 'alex', payload: { enc: 'none', title: 'T', body: clientId } })).ok, true)
  }
  assert.equal((await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B' })).isError, undefined)
  const agentRefused = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B2' })
  assert.equal(agentRefused.isError, true)
  assert.equal(agentRefused.structuredContent.code, 'RATE_LIMITED')
  assert.equal(typeof agentRefused.structuredContent.detail.retryAt, 'number')
  const deviceRefused = await desktop.request('handoff.send', { clientId: 'c3', to: 'alex', payload: { enc: 'none', title: 'T', body: 'c3' } })
  assert.equal(deviceRefused.e?.code, 'RATE_LIMITED')
})

test("an agent's handoff is absent from sync, gives no status event, and is reported like any other", async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const desktop = await connectDevice(s.url, s.sam)
  t.after(() => desktop.close())
  const synced = await desktop.request('handoff.sync', { after: 0 })
  assert.deepEqual(synced.r.records, [])
  const sent = await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B' })
  const id = sent.structuredContent.id as string
  await deliverAndAck(s, desktop, id)
  assert.deepEqual((await desktop.request('handoff.update', { id, status: 'taken' })).r, { status: 'taken' })
  const done = await desktop.request('handoff.update', { id, status: 'done', payload: { enc: 'none', text: 'Fixed in 3 files.' } })
  assert.deepEqual(done.r, { status: 'done' })
  assert.equal(await desktop.noEvent('handoff.status', 300), true)
  const again = await desktop.request('handoff.sync', { after: 0 })
  assert.deepEqual(again.r.records, [])
  const seq = (s.db.prepare('SELECT seq FROM handoffs WHERE id = ?').get(id) as { seq: number }).seq
  assert.ok(again.r.latest >= seq)
  const view = await callTool(s.base, key.bearer, 'get_handoff', { id })
  assert.equal(view.isError, undefined)
  assert.equal(view.structuredContent.status, 'done')
  assert.equal(view.structuredContent.reports, 1)
  assert.equal(view.structuredContent.report, 'Fixed in 3 files.')
  assert.equal(typeof view.structuredContent.deliveredAt, 'number')
  assert.equal('title' in view.structuredContent || 'body' in view.structuredContent, false)
})

test('a decline reason comes back as reason', async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const desktop = await connectDevice(s.url, s.sam)
  t.after(() => desktop.close())
  const id = (await callTool(s.base, key.bearer, 'hand_off', { title: 'T', body: 'B' })).structuredContent.id as string
  await deliverAndAck(s, desktop, id)
  await desktop.request('handoff.update', { id, status: 'declined', payload: { enc: 'none', text: 'Not now.' } })
  const view = await callTool(s.base, key.bearer, 'get_handoff', { id })
  assert.equal(view.structuredContent.status, 'declined')
  assert.equal(view.structuredContent.reason, 'Not now.')
  assert.equal('report' in view.structuredContent, false)
})
