import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ConfigError, agentAddresses, loadConfig } from '../src/config.ts'

test('defaults', () => {
  assert.deepEqual(loadConfig({}), {
    port: 8080,
    dataDir: '/data',
    publicUrl: null,
    tls: null,
    handoffRatePerHour: 30,
    relay: false,
    relayMaxTunnels: 32,
    relayKibPerSecond: 512,
    peer: null,
    agents: false,
  })
})

test('all variables', () => {
  const config = loadConfig({
    PORT: '9000',
    DATA_DIR: '/srv/team',
    PUBLIC_URL: 'wss://team.example.com:8443/',
    TLS_CERT: '/c.pem',
    TLS_KEY: '/k.pem',
    HANDOFF_RATE_PER_HOUR: '120',
    RELAY: 'on',
    RELAY_MAX_TUNNELS: '8',
    RELAY_KIB_PER_SECOND: '0',
    AGENTS: 'on',
  })
  assert.deepEqual(config, {
    port: 9000,
    dataDir: '/srv/team',
    publicUrl: 'wss://team.example.com:8443',
    tls: { certPath: '/c.pem', keyPath: '/k.pem' },
    handoffRatePerHour: 120,
    relay: true,
    relayMaxTunnels: 8,
    relayKibPerSecond: 0,
    peer: null,
    agents: true,
  })
})

test('a lone TLS variable names the missing one', () => {
  assert.throws(() => loadConfig({ TLS_CERT: '/c.pem' }), (e: unknown) => e instanceof ConfigError && e.variable === 'TLS_KEY')
  assert.throws(() => loadConfig({ TLS_KEY: '/k.pem' }), (e: unknown) => e instanceof ConfigError && e.variable === 'TLS_CERT')
})

test('public address must be wss', () => {
  assert.throws(() => loadConfig({ PUBLIC_URL: 'http://team.example.com' }), /must start with wss:\/\//)
  assert.throws(() => loadConfig({ PUBLIC_URL: 'ws://team.example.com' }), /must start with wss:\/\//)
})

test('public address must not carry a path', () => {
  assert.throws(() => loadConfig({ PUBLIC_URL: 'wss://example.com/team' }), /must not carry a path/)
})

test('trailing slash is dropped', () => {
  assert.equal(loadConfig({ PUBLIC_URL: 'wss://example.com/' }).publicUrl, 'wss://example.com')
})

test('invalid port', () => {
  assert.throws(() => loadConfig({ PORT: 'eighty' }), (e: unknown) => e instanceof ConfigError && e.variable === 'PORT')
  assert.throws(() => loadConfig({ PORT: '70000' }), (e: unknown) => e instanceof ConfigError && e.variable === 'PORT')
})

test('invalid handoff rate names the variable', () => {
  for (const bad of ['0', 'many', '10001', '-1', '1.5']) {
    assert.throws(() => loadConfig({ HANDOFF_RATE_PER_HOUR: bad }), (e: unknown) => e instanceof ConfigError && e.variable === 'HANDOFF_RATE_PER_HOUR')
  }
  assert.equal(loadConfig({ HANDOFF_RATE_PER_HOUR: '10000' }).handoffRatePerHour, 10000)
})

test('relay settings: values and bounds', () => {
  assert.equal(loadConfig({ RELAY: 'off' }).relay, false)
  const named = (variable: string) => (e: unknown) => e instanceof ConfigError && e.variable === variable
  assert.throws(() => loadConfig({ RELAY: 'yes' }), named('RELAY'))
  assert.throws(() => loadConfig({ RELAY: 'ON' }), named('RELAY'))
  assert.throws(() => loadConfig({ RELAY_MAX_TUNNELS: '0' }), named('RELAY_MAX_TUNNELS'))
  assert.throws(() => loadConfig({ RELAY_MAX_TUNNELS: '1001' }), named('RELAY_MAX_TUNNELS'))
  assert.throws(() => loadConfig({ RELAY_MAX_TUNNELS: 'many' }), named('RELAY_MAX_TUNNELS'))
  assert.equal(loadConfig({ RELAY_MAX_TUNNELS: '1000' }).relayMaxTunnels, 1000)
  assert.equal(loadConfig({ RELAY_KIB_PER_SECOND: '1048576' }).relayKibPerSecond, 1048576)
  assert.throws(() => loadConfig({ RELAY_KIB_PER_SECOND: '1048577' }), named('RELAY_KIB_PER_SECOND'))
  assert.throws(() => loadConfig({ RELAY_KIB_PER_SECOND: '-1' }), named('RELAY_KIB_PER_SECOND'))
})

const S1 = 'a'.repeat(32)
const S2 = 'b'.repeat(32)
const FP = 'ab'.repeat(32)

function refuses(env: Record<string, string>, variable: string): void {
  assert.throws(() => loadConfig(env), (e: unknown) => e instanceof ConfigError && e.variable === variable)
}

test('peers: a secondary', () => {
  const config = loadConfig({ PUBLIC_URL: 'wss://b.example', PEER_ROLE: 'secondary', PEER_URL: 'wss://a.example:8443/', PEER_FP: FP, PEER_SECRET: S1 })
  assert.deepEqual(config.peer, { role: 'secondary', primary: { url: 'wss://a.example:8443', fp: FP.toUpperCase(), secret: S1 } })
})

test('peers: a primary with two secondaries', () => {
  const config = loadConfig({
    PUBLIC_URL: 'wss://a.example', PEER_ROLE: 'primary',
    PEER_1_URL: 'wss://b.example', PEER_1_SECRET: S1,
    PEER_2_URL: 'wss://c.example', PEER_2_FP: FP, PEER_2_SECRET: S2,
  })
  assert.deepEqual(config.peer, {
    role: 'primary',
    secondaries: [
      { number: 1, url: 'wss://b.example', fp: null, secret: S1 },
      { number: 2, url: 'wss://c.example', fp: FP.toUpperCase(), secret: S2 },
    ],
  })
})

test('peers: refusals name their variable', () => {
  const primary = { PUBLIC_URL: 'wss://a.example', PEER_ROLE: 'primary' }
  const secondary = { PUBLIC_URL: 'wss://b.example', PEER_ROLE: 'secondary', PEER_URL: 'wss://a.example' }
  refuses({ ...secondary }, 'PEER_SECRET')
  refuses({ PEER_URL: 'wss://a.example' }, 'PEER_ROLE')
  refuses({ PEER_2_URL: 'wss://a.example' }, 'PEER_ROLE')
  refuses({ PEER_ROLE: 'primary', PEER_1_URL: 'wss://b.example', PEER_1_SECRET: S1 }, 'PUBLIC_URL')
  refuses({ ...secondary, PEER_URL: 'wss://b.example', PEER_SECRET: S1 }, 'PEER_URL')
  refuses({ ...primary, PEER_1_URL: 'wss://b.example', PEER_1_SECRET: S1, PEER_3_URL: 'wss://d.example', PEER_3_SECRET: S2 }, 'PEER_3_URL')
  refuses({ ...primary, PEER_1_URL: 'wss://b.example', PEER_1_SECRET: S1, PEER_2_URL: 'wss://c.example', PEER_2_SECRET: S1 }, 'PEER_2_SECRET')
  refuses({ ...primary, PEER_1_URL: 'wss://b.example', PEER_1_SECRET: S1, PEER_2_URL: 'wss://b.example', PEER_2_SECRET: S2 }, 'PEER_2_URL')
  refuses({ ...primary, PEER_9_URL: 'wss://j.example', PEER_9_SECRET: S1 }, 'PEER_9_URL')
  refuses({ ...primary, PEER_1_URL: 'wss://b.example', PEER_1_SECRET: S1, PEER_URL: 'wss://x.example' }, 'PEER_URL')
  refuses({ ...secondary, PEER_SECRET: S1, PEER_1_URL: 'wss://c.example' }, 'PEER_1_URL')
  refuses({ ...primary, PEER_1_URL: 'wss://b.example' }, 'PEER_1_SECRET')
  refuses({ ...primary, PEER_1_SECRET: S1 }, 'PEER_1_URL')
  refuses({ ...primary, PEER_1_FP: FP }, 'PEER_1_URL')
  refuses({ ...primary }, 'PEER_1_URL')
  refuses({ ...primary, PEER_1_URL: 'wss://a.example', PEER_1_SECRET: S1 }, 'PEER_1_URL')
  refuses({ ...secondary, PEER_SECRET: 'short' }, 'PEER_SECRET')
  refuses({ ...secondary, PEER_SECRET: `${S1} x` }, 'PEER_SECRET')
  refuses({ ...secondary, PEER_SECRET: S1, PEER_FP: 'AB' }, 'PEER_FP')
  refuses({ ...secondary, PEER_SECRET: S1, PEER_ROLE: 'backup' }, 'PEER_ROLE')
  refuses({ ...secondary, PEER_SECRET: S1, PEER_URL: 'https://a.example' }, 'PEER_URL')
})

test('agents: off by default, on with a public address', () => {
  assert.equal(loadConfig({ AGENTS: 'off' }).agents, false)
  assert.equal(loadConfig({ AGENTS: 'on', PUBLIC_URL: 'wss://team.example.com' }).agents, true)
})

test('agents without a public address name PUBLIC_URL', () => {
  refuses({ AGENTS: 'on' }, 'PUBLIC_URL')
})

test('an invalid agents setting names AGENTS', () => {
  refuses({ AGENTS: 'yes', PUBLIC_URL: 'wss://team.example.com' }, 'AGENTS')
  refuses({ AGENTS: 'ON', PUBLIC_URL: 'wss://team.example.com' }, 'AGENTS')
})

test('agent addresses are derived from the public address', () => {
  assert.deepEqual(agentAddresses(loadConfig({ PUBLIC_URL: 'wss://team.example.com' }).publicUrl!), {
    issuer: 'https://team.example.com',
    mcp: 'https://team.example.com/mcp',
  })
  assert.deepEqual(agentAddresses(loadConfig({ PUBLIC_URL: 'wss://team.example.com:8443/' }).publicUrl!), {
    issuer: 'https://team.example.com:8443',
    mcp: 'https://team.example.com:8443/mcp',
  })
})
