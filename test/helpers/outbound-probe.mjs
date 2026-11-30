// Preloaded with --import into a server or admin process under test: records every outbound socket and
// DNS lookup the process makes into the file named by OUTBOUND_LOG.
import { appendFileSync } from 'node:fs'
import { subscribe } from 'node:diagnostics_channel'
import dns from 'node:dns'
import { createRequire } from 'node:module'

const logFile = process.env.OUTBOUND_LOG
const record = (what) => appendFileSync(logFile, `${process.pid} ${what}\n`)

subscribe('net.client.socket', () => record('net.client.socket'))

// Where each client socket goes: the host and port it is asked to connect to (server-failover: a secondary may
// connect to its primary and nowhere else).
const net = createRequire(import.meta.url)('node:net')
const originalConnect = net.Socket.prototype.connect
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0]
  if (first !== null && typeof first === 'object') {
    if (first.path === undefined) record(`net.connect ${first.host ?? 'localhost'}:${first.port}`)
  } else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) {
    record(`net.connect ${typeof args[1] === 'string' ? args[1] : 'localhost'}:${first}`)
  }
  return originalConnect.apply(this, args)
}
subscribe('udp.socket', () => record('udp.socket'))

const require = createRequire(import.meta.url)
const dnsCjs = require('node:dns')
const wrap = (target, name, label) => {
  const original = target[name]
  if (typeof original !== 'function') return
  target[name] = function (...args) {
    record(`${label}.${name}(${String(args[0])})`)
    return original.apply(this, args)
  }
}
const names = ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCname',
  'resolveMx', 'resolveNs', 'resolveSrv', 'resolveTxt', 'reverse']
for (const name of names) {
  wrap(dns, name, 'dns')
  wrap(dnsCjs, name, 'dns')
  wrap(dns.promises, name, 'dns.promises')
}
record('probe loaded')
