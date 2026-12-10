import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { spawn } from 'node:child_process'
import {
  DATABASE_FILE,
  MIGRATIONS,
  SCHEMA_VERSION,
  SchemaTooNewError,
  latestSeq,
  nextSeq,
  openDataDir,
  openDatabaseFile,
  writeTransaction,
} from '../src/db.ts'

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'spekterm-server-db-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('fresh data directory is created and migrated', (t) => {
  const dir = join(tempDir(t), 'nested', 'data')
  const db = openDataDir(dir)
  const version = db.prepare('PRAGMA user_version').get() as { user_version: number }
  assert.equal(version.user_version, SCHEMA_VERSION)
  const team = db.prepare('SELECT name FROM team').get() as { name: string }
  assert.equal(team.name, 'Team')
  const mode = db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }
  assert.equal(mode.journal_mode, 'wal')
  db.close()
})

test('reopening keeps data and does not migrate again', (t) => {
  const dir = tempDir(t)
  const first = openDataDir(dir)
  first.prepare("UPDATE team SET name = 'Billing crew'").run()
  first.close()
  const second = openDataDir(dir)
  assert.equal((second.prepare('SELECT name FROM team').get() as { name: string }).name, 'Billing crew')
  assert.equal((second.prepare('SELECT count(*) AS n FROM team').get() as { n: number }).n, 1)
  second.close()
})

test('two handles opening the same fresh file migrate once', (t) => {
  const path = join(tempDir(t), DATABASE_FILE)
  const a = openDatabaseFile(path)
  const b = openDatabaseFile(path)
  assert.equal((b.prepare('SELECT count(*) AS n FROM team').get() as { n: number }).n, 1)
  a.close()
  b.close()
})

test('two processes opening the same fresh file at once both succeed', async (t) => {
  const path = join(tempDir(t), DATABASE_FILE)
  const script = `import { openDatabaseFile } from ${JSON.stringify(new URL('../src/db.ts', import.meta.url).href)};
    openDatabaseFile(${JSON.stringify(path)}).close();`
  const run = () =>
    new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { stdio: 'inherit' })
      child.on('exit', (code) => resolve(code ?? -1))
    })
  const codes = await Promise.all([run(), run(), run()])
  assert.deepEqual(codes, [0, 0, 0])
  const db = openDatabaseFile(path)
  assert.equal((db.prepare('SELECT count(*) AS n FROM team').get() as { n: number }).n, 1)
  db.close()
})

for (const mode of ['delete', 'wal'] as const) {
  test(`a newer schema is refused and the file is left byte-for-byte unchanged (${mode} journal)`, (t) => {
    const path = join(tempDir(t), DATABASE_FILE)
    const raw = new DatabaseSync(path)
    raw.prepare(`PRAGMA journal_mode = ${mode}`).get()
    raw.exec('CREATE TABLE future (x); PRAGMA user_version = 99')
    if (mode === 'wal') raw.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
    raw.close()
    const before = readFileSync(path)
    assert.throws(() => openDatabaseFile(path), (e: unknown) => e instanceof SchemaTooNewError && e.found === 99)
    assert.ok(readFileSync(path).equals(before))
  })
}

test('writeTransaction commits, and rolls back on throw', (t) => {
  const db = openDataDir(tempDir(t))
  writeTransaction(db, () => db.prepare("UPDATE team SET name = 'A'").run())
  assert.throws(() =>
    writeTransaction(db, () => {
      db.prepare("UPDATE team SET name = 'B'").run()
      throw new Error('boom')
    }),
  )
  assert.equal((db.prepare('SELECT name FROM team').get() as { name: string }).name, 'A')
  assert.equal(db.isTransaction, false)
  db.close()
})

test('a version-1 database is upgraded in place, keeping its members', (t) => {
  const path = join(tempDir(t), DATABASE_FILE)
  const raw = new DatabaseSync(path)
  raw.exec(MIGRATIONS[0]!)
  raw.exec("PRAGMA user_version = 1; INSERT INTO members (id, handle, display_name, created_at) VALUES ('m_1', 'sam', 'Sam', 1)")
  raw.close()
  const db = openDatabaseFile(path)
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION)
  assert.equal(SCHEMA_VERSION, 6)
  assert.equal((db.prepare('SELECT handle FROM members').get() as { handle: string }).handle, 'sam')
  assert.equal((db.prepare('SELECT count(*) AS n FROM handoffs').get() as { n: number }).n, 0)
  db.close()
})

test('secure_delete is on', (t) => {
  const db = openDataDir(tempDir(t))
  assert.equal((db.prepare('PRAGMA secure_delete').get() as { secure_delete: number }).secure_delete, 1)
  db.close()
})

test('a version-2 database with handoffs is upgraded in place, numbered in sending order', (t) => {
  const path = join(tempDir(t), DATABASE_FILE)
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  raw.exec(MIGRATIONS[0]!)
  raw.exec(MIGRATIONS[1]!)
  raw.exec(`PRAGMA user_version = 2;
    INSERT INTO members (id, handle, display_name, created_at) VALUES ('m_a', 'alex', 'Alex', 1), ('m_s', 'sam', 'Sam', 1);
    INSERT INTO devices (id, member_id, name, secret_hash, created_at) VALUES ('d_a', 'm_a', 'desk', x'00', 1), ('d_s', 'm_s', 'desk', x'00', 1);
    INSERT INTO handoffs (id, client_id, sender_member_id, sender_device_id, recipient_member_id, enc, title, body,
        request_hash, status, created_at, expires_at, delivered_at, delivered_device_id, ended_at) VALUES
      ('h_3', 'c3', 'm_a', 'd_a', 'm_s', 'none', 'Waiting title', 'Waiting body', x'01', 'pending', 300, 9000, NULL, NULL, NULL),
      ('h_1', 'c1', 'm_a', 'd_a', 'm_s', 'none', NULL, NULL, x'02', 'delivered', 100, 9000, 150, 'd_s', 150),
      ('h_2', 'c2', 'm_a', 'd_a', 'm_s', 'none', NULL, NULL, x'03', 'expired', 200, 250, NULL, NULL, 250);`)
  raw.close()
  const db = openDatabaseFile(path)
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION)
  const rows = db.prepare('SELECT id, status, title, body, seq, changed_at, report_count FROM handoffs ORDER BY seq').all()
  assert.deepEqual(
    rows.map((r) => ({ ...r })),
    [
      { id: 'h_1', status: 'delivered', title: null, body: null, seq: 1, changed_at: 150, report_count: 0 },
      { id: 'h_2', status: 'expired', title: null, body: null, seq: 2, changed_at: 250, report_count: 0 },
      { id: 'h_3', status: 'pending', title: 'Waiting title', body: 'Waiting body', seq: 3, changed_at: 300, report_count: 0 },
    ],
  )
  assert.equal((db.prepare("SELECT value FROM counters WHERE name = 'handoff_seq'").get() as { value: number }).value, 3)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  db.close()
})

test('schemas 3 and 6 keep every reference and index of the handoffs table', (t) => {
  const db = openDataDir(tempDir(t))
  const fks = (db.prepare('PRAGMA foreign_key_list(handoffs)').all() as Array<{ from: string; table: string; to: string }>)
    .map((f) => `${f.from}->${f.table}.${f.to}`)
    .sort()
  assert.deepEqual(fks, [
    'delivered_device_id->devices.id',
    'recipient_member_id->members.id',
    'sender_agent_id->agent_keys.id',
    'sender_device_id->devices.id',
    'sender_member_id->members.id',
  ])
  const indexes = (db.prepare('PRAGMA index_list(handoffs)').all() as Array<{ name: string; unique: number; partial: number }>)
    .map((i) => {
      const columns = (db.prepare(`PRAGMA index_xinfo(${JSON.stringify(i.name)})`).all() as Array<{ name: string | null; key: number }>)
        .filter((c) => c.key === 1)
        .map((c) => c.name)
      return `${i.unique ? 'unique ' : ''}${i.partial ? 'partial ' : ''}(${columns.join(', ')})`
    })
    .sort()
  assert.deepEqual(indexes, [
    '(changed_at)',
    '(recipient_member_id, status, created_at)',
    '(sender_agent_id, created_at)',
    '(sender_member_id, created_at)',
    '(sender_member_id, seq)',
    'partial (report_at)',
    'unique (id)',
    'unique (sender_member_id, client_id)',
    'unique (seq)',
  ])
  db.close()
})

test('nextSeq counts up from the counter', (t) => {
  const db = openDataDir(tempDir(t))
  assert.equal(latestSeq(db), 0)
  assert.deepEqual([writeTransaction(db, () => nextSeq(db)), writeTransaction(db, () => nextSeq(db))], [1, 2])
  assert.equal(latestSeq(db), 2)
  db.close()
})

test('a version-3 database with handoffs is upgraded in place to relay grants', (t) => {
  const path = join(tempDir(t), DATABASE_FILE)
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  for (const migration of MIGRATIONS.slice(0, 3)) raw.exec(migration)
  raw.exec(`PRAGMA user_version = 3;
    INSERT INTO members (id, handle, display_name, created_at) VALUES ('m_a', 'alex', 'Alex', 1), ('m_s', 'sam', 'Sam', 1);
    INSERT INTO devices (id, member_id, name, secret_hash, created_at) VALUES ('d_a', 'm_a', 'desk', x'00', 1), ('d_s', 'm_s', 'desk', x'00', 1);
    INSERT INTO handoffs (id, client_id, sender_member_id, sender_device_id, recipient_member_id, enc, title, body,
        request_hash, status, created_at, expires_at, seq, changed_at) VALUES
      ('h_1', 'c1', 'm_a', 'd_a', 'm_s', 'none', 'Title', 'Body', x'01', 'pending', 100, 9000, 1, 100);
    UPDATE counters SET value = 1 WHERE name = 'handoff_seq';`)
  raw.close()
  const db = openDatabaseFile(path)
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION)
  assert.deepEqual(
    { ...(db.prepare('SELECT id, status, title, body, seq FROM handoffs').get() as object) },
    { id: 'h_1', status: 'pending', title: 'Title', body: 'Body', seq: 1 },
  )
  assert.equal((db.prepare('SELECT count(*) AS n FROM relay_grants').get() as { n: number }).n, 0)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  db.close()
})

test('schema 4: relay_grants columns, reference and index', (t) => {
  const db = openDataDir(tempDir(t))
  const columns = (db.prepare('PRAGMA table_info(relay_grants)').all() as Array<{ name: string; type: string; notnull: number; pk: number }>)
    .map((c) => `${c.name} ${c.type}${c.notnull ? ' NOT NULL' : ''}${c.pk ? ' PK' : ''}`)
  assert.deepEqual(columns, [
    'id TEXT PK',
    'device_id TEXT NOT NULL',
    'name TEXT NOT NULL',
    'secret_hash BLOB NOT NULL',
    'created_at INTEGER NOT NULL',
    'last_used_at INTEGER',
  ])
  const fks = (db.prepare('PRAGMA foreign_key_list(relay_grants)').all() as Array<{ from: string; table: string; to: string }>)
    .map((f) => `${f.from}->${f.table}.${f.to}`)
  assert.deepEqual(fks, ['device_id->devices.id'])
  const indexes = (db.prepare('PRAGMA index_list(relay_grants)').all() as Array<{ name: string; unique: number; origin: string }>)
    .filter((i) => i.origin === 'c')
    .map((i) => {
      const cols = (db.prepare(`PRAGMA index_info(${i.name})`).all() as Array<{ name: string }>).map((c) => c.name)
      return `${i.name}(${cols.join(',')})${i.unique ? ' unique' : ''}`
    })
  assert.deepEqual(indexes, ['relay_grants_device(device_id)'])
  db.close()
})

function v4Database(path: string): void {
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  for (const migration of MIGRATIONS.slice(0, 4)) raw.exec(migration)
  raw.exec(`PRAGMA user_version = 4;
    UPDATE team SET name = 'Billing crew';
    INSERT INTO members (id, handle, display_name, created_at) VALUES
      ('m_ffffffffffffffffffffffffffffffff', 'alex', 'Alex', 2), ('m_0123456789abcdef0123456789abcdef', 'sam', 'Sam', 1);
    INSERT INTO devices (id, member_id, name, secret_hash, created_at) VALUES
      ('d_a', 'm_ffffffffffffffffffffffffffffffff', 'desk', x'00', 1), ('d_s', 'm_0123456789abcdef0123456789abcdef', 'desk', x'00', 1);
    INSERT INTO handoffs (id, client_id, sender_member_id, sender_device_id, recipient_member_id, enc, title, body,
        request_hash, status, created_at, expires_at, seq, changed_at) VALUES
      ('h_1', 'c1', 'm_ffffffffffffffffffffffffffffffff', 'd_a', 'm_0123456789abcdef0123456789abcdef', 'none', 'T', 'B', x'01', 'pending', 100, 9000, 1, 100);
    UPDATE counters SET value = 1 WHERE name = 'handoff_seq';
    INSERT INTO relay_grants (id, device_id, name, secret_hash, created_at) VALUES ('g_1', 'd_s', 'phone', x'00', 1);`)
  raw.close()
}

test('a version-4 database is upgraded in place to schema 5 with a team id from its earliest member', (t) => {
  const path = join(tempDir(t), DATABASE_FILE)
  v4Database(path)
  const db = openDatabaseFile(path)
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION)
  const team = { ...(db.prepare('SELECT name, team_id, name_at, linked, servers FROM team').get() as object) }
  assert.deepEqual(team, { name: 'Billing crew', team_id: 'team_0123456789abcdef0123456789abcdef', name_at: 0, linked: 0, servers: null })
  assert.equal((db.prepare('SELECT count(*) AS n FROM handoffs').get() as { n: number }).n, 1)
  assert.equal((db.prepare('SELECT count(*) AS n FROM relay_grants').get() as { n: number }).n, 1)
  assert.equal((db.prepare('SELECT display_name_at FROM members LIMIT 1').get() as { display_name_at: number }).display_name_at, 0)
  assert.equal((db.prepare('SELECT name_at FROM devices LIMIT 1').get() as { name_at: number }).name_at, 0)
  assert.equal((db.prepare("SELECT value FROM counters WHERE name = 'membership_version'").get() as { value: number }).value, 0)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  db.close()
})

test('two copies of one version-4 database get the same team id; fresh databases get different random ones', (t) => {
  const dir = tempDir(t)
  const a = join(dir, 'a.db')
  const b = join(dir, 'b.db')
  v4Database(a)
  v4Database(b)
  const ids = [a, b].map((path) => {
    const db = openDatabaseFile(path)
    const id = (db.prepare('SELECT team_id FROM team').get() as { team_id: string }).team_id
    db.close()
    return id
  })
  assert.equal(ids[0], ids[1])
  const fresh = [openDataDir(tempDir(t)), openDataDir(tempDir(t))]
  const freshIds = fresh.map((db) => (db.prepare('SELECT team_id FROM team').get() as { team_id: string }).team_id)
  for (const id of freshIds) assert.match(id, /^team_[0-9a-f]{32}$/)
  assert.notEqual(freshIds[0], freshIds[1])
  for (const db of fresh) db.close()
})

test('the team id survives reopening', (t) => {
  const dir = tempDir(t)
  const first = openDataDir(dir)
  const id = (first.prepare('SELECT team_id FROM team').get() as { team_id: string }).team_id
  first.close()
  const again = openDataDir(dir)
  assert.equal((again.prepare('SELECT team_id FROM team').get() as { team_id: string }).team_id, id)
  again.close()
})

test('schema 5: peer_links columns', (t) => {
  const db = openDataDir(tempDir(t))
  const columns = (db.prepare('PRAGMA table_info(peer_links)').all() as Array<{ name: string; type: string; notnull: number; pk: number }>)
    .map((c) => `${c.name} ${c.type}${c.notnull ? ' NOT NULL' : ''}${c.pk ? ' PK' : ''}`)
  assert.deepEqual(columns, [
    'address TEXT PK',
    'linked INTEGER NOT NULL',
    'last_exchange_at INTEGER',
    'last_error TEXT',
    'last_error_at INTEGER',
  ])
  db.close()
})

/** A version-5 database with members, devices, handoffs in every status, a relay grant and a peer link. */
function v5Database(path: string): void {
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true })
  for (const migration of MIGRATIONS.slice(0, 5)) raw.exec(migration)
  const statuses = ['pending', 'delivered', 'taken', 'declined', 'done', 'expired']
  const handoffs = statuses
    .map((status, i) => {
      const delivered = status === 'pending' || status === 'expired' ? 'NULL, NULL' : `${150 + i}, 'd_s'`
      const report = status === 'done' ? `'none', 'Report', ${200 + i}, x'0a', 1` : status === 'declined' ? `'none', 'Reason', ${200 + i}, x'0b', 0` : 'NULL, NULL, NULL, NULL, 0'
      const text = status === 'pending' ? `'T${i}', 'B${i}'` : 'NULL, NULL'
      return `('h_${i}', 'c${i}', 'm_a', 'd_a', 'm_s', 'none', ${text}, x'0${i}', '${status}', ${100 + i}, 9000, ${delivered}, NULL, ${i + 1}, ${100 + i}, ${report})`
    })
    .join(',\n      ')
  raw.exec(`PRAGMA user_version = 5;
    INSERT INTO members (id, handle, display_name, created_at) VALUES ('m_a', 'alex', 'Alex', 1), ('m_s', 'sam', 'Sam', 1);
    INSERT INTO devices (id, member_id, name, secret_hash, created_at) VALUES ('d_a', 'm_a', 'desk', x'00', 1), ('d_s', 'm_s', 'desk', x'00', 1);
    INSERT INTO handoffs (id, client_id, sender_member_id, sender_device_id, recipient_member_id, enc, title, body,
        request_hash, status, created_at, expires_at, delivered_at, delivered_device_id, ended_at, seq, changed_at,
        report_enc, report_text, report_at, report_hash, report_count) VALUES
      ${handoffs};
    UPDATE counters SET value = 6 WHERE name = 'handoff_seq';
    INSERT INTO relay_grants (id, device_id, name, secret_hash, created_at) VALUES ('g_1', 'd_s', 'phone', x'00', 1);
    INSERT INTO peer_links (address, linked, last_exchange_at) VALUES ('wss://two.example.com', 1, 5);`)
  raw.close()
}

test('a version-5 database is upgraded in place to schema 6, keeping every handoff, grant and peer link', (t) => {
  const path = join(tempDir(t), DATABASE_FILE)
  v5Database(path)
  const before = new DatabaseSync(path)
  const rows = (db: DatabaseSync) =>
    db.prepare('SELECT * FROM handoffs ORDER BY seq').all().map((r) => {
      const { sender_agent_id: _agent, ...rest } = r as Record<string, unknown>
      return { ...rest }
    })
  const expected = rows(before)
  before.close()
  const db = openDatabaseFile(path)
  assert.equal((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6)
  assert.deepEqual(rows(db), expected)
  assert.equal(expected.length, 6)
  assert.deepEqual(
    db.prepare('SELECT DISTINCT sender_agent_id FROM handoffs').all().map((r) => ({ ...r })),
    [{ sender_agent_id: null }],
  )
  assert.equal((db.prepare('SELECT count(*) AS n FROM relay_grants').get() as { n: number }).n, 1)
  assert.equal((db.prepare('SELECT count(*) AS n FROM peer_links').get() as { n: number }).n, 1)
  assert.equal((db.prepare('SELECT count(*) AS n FROM agent_keys').get() as { n: number }).n, 0)
  assert.equal(latestSeq(db), 6)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  db.close()
})

test('schema 6: a handoff has exactly one sender, a device or an agent key', (t) => {
  const db = openDataDir(tempDir(t))
  db.exec(`INSERT INTO members (id, handle, display_name, created_at) VALUES ('m_s', 'sam', 'Sam', 1);
    INSERT INTO devices (id, member_id, name, secret_hash, created_at) VALUES ('d_s', 'm_s', 'desk', x'00', 1);
    INSERT INTO agent_keys (id, member_id, name, kind, secret_hash, redirect_uris, created_at)
      VALUES ('a_1', 'm_s', 'Codex', 'bearer', x'00', '[]', 1);`)
  const insert = (id: string, device: string | null, agent: string | null) =>
    db
      .prepare(
        `INSERT INTO handoffs (id, client_id, sender_member_id, sender_device_id, sender_agent_id, recipient_member_id,
           enc, request_hash, status, created_at, expires_at, seq, changed_at)
         VALUES (?, ?, 'm_s', ?, ?, 'm_s', 'none', x'00', 'pending', 1, 2, ?, 1)`,
      )
      .run(id, id, device, agent, Number(id.slice(2)))
  assert.throws(() => insert('h_1', 'd_s', 'a_1'), /CHECK constraint/)
  assert.throws(() => insert('h_2', null, null), /CHECK constraint/)
  insert('h_3', 'd_s', null)
  insert('h_4', null, 'a_1')
  assert.throws(() => insert('h_5', null, 'a_unknown'), /FOREIGN KEY/)
  db.close()
})
