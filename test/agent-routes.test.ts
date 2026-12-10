/** The agent paths on the HTTP server (`agent-access`, "Agents are the operator's choice", "The MCP endpoint"; design D4). */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { TestClient } from './helpers/client.ts'
import { agentServer, bearerKey, connectDevice, mcpPost } from './helpers/agents.ts'
import { testServer } from './helpers/server.ts'

const AGENT_PATHS = [
  '/mcp',
  '/oauth/authorize',
  '/oauth/token',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
]

test('off by default: every agent path is 404, as an unknown path', async (t) => {
  const s = await testServer(t)
  const base = `http://127.0.0.1:${s.server.port}`
  assert.equal((await mcpPost(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 404)
  for (const path of AGENT_PATHS) {
    assert.equal((await fetch(`${base}${path}`)).status, 404, path)
    assert.equal((await fetch(`${base}${path}`, { method: 'POST', body: '' })).status, 404, path)
  }
  assert.equal((await fetch(`${base}/healthz`)).status, 200)
})

test('metadata hidden when off', async (t) => {
  const s = await testServer(t)
  assert.equal((await fetch(`http://127.0.0.1:${s.server.port}/.well-known/oauth-authorization-server`)).status, 404)
})

test('unknown path with agents on is 404; /healthz and /connect behave as before', async (t) => {
  const s = await agentServer(t)
  assert.equal((await fetch(`${s.base}/oauth/register`, { method: 'POST', body: '{}' })).status, 404)
  assert.equal((await fetch(`${s.base}/mcpx`)).status, 404)
  assert.equal((await fetch(`${s.base}/healthz`)).status, 200)
  const device = await connectDevice(s.url, s.sam)
  device.close()
})

test('stream asked for: GET and DELETE on /mcp are 405', async (t) => {
  const s = await agentServer(t)
  const { bearer } = bearerKey(s.db)
  for (const method of ['GET', 'DELETE']) {
    const response = await fetch(`${s.base}/mcp`, { method, headers: { accept: 'text/event-stream', authorization: `Bearer ${bearer}` } })
    assert.equal(response.status, 405, method)
  }
})

test('a body over 256 KiB is 413, and the server does not read it all', async (t) => {
  const s = await agentServer(t)
  const { bearer } = bearerKey(s.db)
  const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(300 * 1024) } })
  const answer = await mcpPost(s.base, big, { authorization: `Bearer ${bearer}` })
  assert.equal(answer.status, 413)
  // Without a declared length, chunked: refused once the limit is passed.
  const status = await new Promise<number>((resolve, reject) => {
    const req = httpRequest(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` } }, (res) => {
      res.resume()
      resolve(res.statusCode!)
    })
    req.on('error', reject)
    for (let i = 0; i < 300; i++) req.write('x'.repeat(1024))
    req.end()
  })
  assert.equal(status, 413)
})

test('Accept naming only text/event-stream is 406; a missing Accept is served', async (t) => {
  const s = await agentServer(t)
  const { bearer } = bearerKey(s.db)
  const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  assert.equal((await mcpPost(s.base, body, { authorization: `Bearer ${bearer}`, accept: 'text/event-stream' })).status, 406)
  for (const accept of ['application/json', 'application/*', '*/*', 'text/event-stream, application/json;q=0.5']) {
    assert.equal((await mcpPost(s.base, body, { authorization: `Bearer ${bearer}`, accept })).status, 200, accept)
  }
  // fetch always sends Accept; a plain request does not.
  const missing = await new Promise<{ status: number; type: string | undefined }>((resolve, reject) => {
    const req = httpRequest(`${s.base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` } }, (res) => {
      res.resume()
      resolve({ status: res.statusCode!, type: res.headers['content-type'] })
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
  assert.deepEqual(missing, { status: 200, type: 'application/json' })
})

test('without credentials /mcp is 401 with the resource metadata address', async (t) => {
  const s = await agentServer(t)
  const answer = await mcpPost(s.base, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
  assert.equal(answer.status, 401)
  assert.equal(
    answer.headers.get('www-authenticate'),
    'Bearer resource_metadata="https://team.example.com/.well-known/oauth-protected-resource/mcp"',
  )
})

test('a device connection is unaffected by agents being on', async (t) => {
  const s = await agentServer(t)
  const client = await TestClient.open(s.url)
  const answer = await client.request('hello', { protocol: [1], deviceId: s.sam.device.id, deviceSecret: s.sam.deviceSecret })
  assert.equal(answer.ok, true)
  client.close()
})
