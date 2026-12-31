// All records, logs, backups and projection files live in disposable directories.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'
import { createSessionTrashService } from '../index.js'
import { trashPathPlan } from '../session-trash.js'

const id = 'session-one'
const log = (sessionId = id, createdAt = 1) => zstdCompressSync(Buffer.from(JSON.stringify({ type: 'session', version: 4, id: sessionId, createdAt }) + '\n'))
const finder = Buffer.alloc(64)
finder.writeUInt32BE(1)
finder.write('Bud1', 4)
function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'session-interrupted-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const sessionsRoot = join(home, 'sessions')
  mkdirSync(sessionsRoot)
  const opened = []
  const services = { sessionPersistence: { stat: async () => undefined }, desktopFiles: {
    hostDesktop: () => ({ available: true, fileManager: 'finder' }),
    open: async request => { opened.push(request); return { opened: true } },
  } }
  const ctx = { get: key => services[key], waterfall: async () => [] }
  const api = createSessionTrashService(ctx, { home, sessionsRoot })
  const cacheDir = join(home, 'storages', 'session_projcache', 'sessions')
  mkdirSync(cacheDir, { recursive: true })
  const cache = join(cacheDir, id + '.json')
  writeFileSync(cache, '{}')
  const create = (complete = false) => {
    const tx = api.store.begin([{ sessionId: id, title: 'Fixture' }], 'session')
    const root = join(tx.path, 'snapshots')
    const dir = join(root, id)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'session.v4.jsonl.zstd')
    if (complete) writeFileSync(file, log())
    api.store.recordSnapshots(tx, [trashPathPlan(dir, 'snapshot')])
    if (complete) api.store.commit(tx, [], () => {})
    else writeFileSync(file, log())
    return { root, dir, file, id: tx.record.id }
  }
  return { api, cache, create, opened, services, home }
}

test('five interrupted copies survive sweeping, require separate reviews and preserve the cache until the last removal', async t => {
  const { api, create, cache, opened } = fixture(t)
  const copies = Array.from({ length: 5 }, () => create())
  writeFileSync(join(copies[0].root, '.DS_Store'), finder)
  await api.sweep()
  const { entries } = await api.list()
  assert.equal(entries.length, 5)
  assert.equal(new Set(entries.map(row => row.interrupted.digest)).size, 1)
  assert.equal(new Set(entries.map(row => row.interrupted.version)).size, 5)
  await api.sweep()
  for (const copy of copies) assert.ok(existsSync(copy.file))
  const [first, second] = entries
  await assert.rejects(api.purge(first.id, true))
  await assert.rejects(api.purge(first.id, false, first.interrupted.version))
  await assert.rejects(api.purge(first.id, true, second.interrupted.version))
  await api.revealInterrupted({ id: first.id, interruptedVersion: first.interrupted.version }, new AbortController().signal)
  assert.deepEqual(opened, [{ path: first.interrupted.file, action: 'reveal' }])
  for (const [i, row] of entries.entries()) {
    assert.equal((await api.purge(row.id, true, row.interrupted.version)).purged, true)
    assert.equal(existsSync(cache), i !== 4)
  }
  assert.deepEqual((await api.list()).entries, [])
})

test('a stale review cannot remove a different log, an extra file or a linked file', async t => {
  const { api, create, home } = fixture(t)
  const copy = create()
  await api.sweep()
  const { version } = (await api.list()).entries[0].interrupted
  writeFileSync(copy.file, log(id, 2))
  await assert.rejects(api.purge(copy.id, true, version))
  const external = join(home, 'external')
  writeFileSync(external, log())
  for (const change of [() => writeFileSync(copy.file, log('another')), () => writeFileSync(copy.file, 'broken'),
    () => symlinkSync(external, copy.file), () => linkSync(external, copy.file),
    () => { writeFileSync(copy.file, log()); writeFileSync(join(copy.dir, 'unknown'), 'keep') }]) {
    rmSync(copy.file)
    change()
    assert.equal((await api.list()).entries[0].interrupted, undefined)
    await assert.rejects(api.purge(copy.id, true, version))
    assert.ok(existsSync(copy.file) && existsSync(external))
  }
})

for (const retained of ['live', 'backup']) test('keep projection while a ' + retained + ' reference exists', async t => {
  const { api, create, cache, services, home } = fixture(t)
  if (retained === 'live') services.sessionPersistence.stat = async () => ({})
  else mkdirSync(join(home, 'backups', 'sessions', id, 'keep'), { recursive: true })
  const copy = create()
  await api.sweep()
  const { version } = (await api.list()).entries[0].interrupted
  await api.purge(copy.id, true, version)
  assert.ok(existsSync(cache))
})

test('Finder metadata is validated, unrelated data stays protected', async t => {
  const { api, create } = fixture(t)
  const copy = create(true)
  const file = join(copy.root, '.DS_Store')
  writeFileSync(file, 'unknown')
  await assert.rejects(api.purge(copy.id, true))
  assert.ok(existsSync(copy.file))
  writeFileSync(file, finder)
  writeFileSync(join(copy.dir, '.DS_Store'), finder)
  api.store.verifySnapshots(copy.id)
  assert.equal((await api.purge(copy.id, true)).purged, true)
})
