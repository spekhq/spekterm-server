import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openDataDir } from '../src/db.ts'
import { TestClient } from './helpers/client.ts'
import { tempDir } from './helpers/db.ts'
import { spawnServer } from './helpers/process.ts'
import { seedMember } from './helpers/server.ts'

test('SIGTERM closes connections with 1001 and exits with status 0', async (t) => {
  const dir = tempDir(t)
  const db = openDataDir(dir)
  const cred = seedMember(db)
  db.close()
  const server = await spawnServer({ DATA_DIR: dir })
  t.after(() => server.child.kill('SIGKILL'))
  const client = await TestClient.open(`ws://127.0.0.1:${server.port}/connect`)
  const hello = await client.request('hello', { protocol: [1], deviceId: cred.device.id, deviceSecret: cred.deviceSecret })
  assert.equal(hello.ok, true)
  server.child.kill('SIGTERM')
  assert.equal((await client.closed).code, 1001)
  assert.equal(await server.exited, 0)
  assert.match(server.output(), /without TLS; a TLS terminator \(reverse proxy\) is expected in front/)
})

test('the server refuses to start on an invalid configuration, naming the variable', async (t) => {
  const dir = tempDir(t)
  await assert.rejects(spawnServer({ DATA_DIR: dir, TLS_CERT: '/nope.pem' }), /TLS_KEY/)
  await assert.rejects(spawnServer({ DATA_DIR: dir, PUBLIC_URL: 'http://example.com' }), /must start with wss:\/\//)
})

test('the server refuses to start on a newer database', async (t) => {
  const dir = tempDir(t)
  const db = openDataDir(dir)
  db.exec('PRAGMA user_version = 99')
  db.close()
  await assert.rejects(spawnServer({ DATA_DIR: dir }), /newer than this server knows/)
})

// ---------------------------------------------------------------------------------------------------------
// HTTP requests in flight (server-operation, "Graceful shutdown"; agent-access design D16)

import { type Agent, request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { once } from 'node:events'
import { agentServer, bearerKey } from './helpers/agents.ts'
import { DatabaseSync } from 'node:sqlite'

function post(port: number, path: string, headers: Record<string, string>, agent?: Agent) {
  const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', headers, ...(agent === undefined ? {} : { agent }) })
  const answered = new Promise<{ status: number; body: string; connection: string | undefined }>((resolve, reject) => {
    req.on('response', (res) => {
      let body = ''
      res.on('data', (d) => (body += String(d)))
      res.on('end', () => resolve({ status: res.statusCode!, body, connection: res.headers.connection }))
    })
    req.on('error', reject)
  })
  return { req, answered }
}

test("stopped during an agent's hand_off: it is answered before the database closes, and a new request is 503", async (t) => {
  const s = await agentServer(t)
  const key = bearerKey(s.db)
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hand_off', arguments: { title: 'T', body: 'In flight' } } })
  // A connection whose next request has begun arriving before shutdown: it is not idle, so it stays open.
  const raw = connect(s.server.port, '127.0.0.1')
  await once(raw, 'connect')
  raw.write('POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n')
  let rawAnswer = ''
  raw.on('data', (d) => (rawAnswer += String(d)))
  const rawClosed = once(raw, 'close')
  // A hand_off whose body is still arriving when shutdown starts.
  const inFlight = post(s.server.port, '/mcp', {
    'content-type': 'application/json',
    accept: 'application/json',
    authorization: `Bearer ${key.bearer}`,
    'content-length': String(Buffer.byteLength(body)),
  })
  inFlight.req.write(body.slice(0, 20))
  await new Promise((resolve) => setTimeout(resolve, 100))
  const closing = s.server.close()
  await new Promise((resolve) => setTimeout(resolve, 50))
  raw.write('Content-Length: 0\r\n\r\n')
  await rawClosed
  assert.match(rawAnswer, /^HTTP\/1\.1 503 /)
  assert.match(rawAnswer, /\r\nConnection: close\r\n/i)
  inFlight.req.end(body.slice(20))
  const answer = await inFlight.answered
  assert.equal(answer.status, 200, answer.body)
  assert.match(answer.body, /"status":"pending"/)
  await closing
  assert.equal(s.db.isOpen, false)
  const after = new DatabaseSync(s.dbPath)
  assert.equal((after.prepare('SELECT count(*) AS n FROM handoffs').get() as { n: number }).n, 1)
  after.close()
})

test('SIGTERM while an agent request is held for its 401: answered, then exit 0 without a database error', async (t) => {
  const dir = tempDir(t)
  const db = openDataDir(dir)
  seedMember(db)
  db.close()
  const server = await spawnServer({ DATA_DIR: dir, AGENTS: 'on', PUBLIC_URL: 'wss://team.example.com' })
  t.after(() => server.child.kill('SIGKILL'))
  const held = post(server.port, '/mcp', { 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer a_x.wrong' })
  held.req.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}')
  await new Promise((resolve) => setTimeout(resolve, 200))
  server.child.kill('SIGTERM')
  assert.equal((await held.answered).status, 401)
  assert.equal(await server.exited, 0)
  assert.doesNotMatch(server.output(), /database is not open|shutdown failed/i)
  assert.match(server.output(), /serving agents at https:\/\/team\.example\.com\/mcp/)
})
