/** Isolated artifact backup/restore tests: every filesystem mutation is inside mkdtemp. */
import assert from 'node:assert/strict'
import fsPromises, { chmod, copyFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { ARTIFACT_BACKUP_DIRECTORY, SessionArtifactStore } from '../artifacts.js'

const sid = 'session-a'
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const ledgerPath = home => join(home, 'session-artifacts', 'registry', `${sid}.json`)
const payloadPath = (backup, entry) => join(backup, ARTIFACT_BACKUP_DIRECTORY, entry.id)
const objectPath = (home, entry) => join(home, 'session-artifacts', 'objects', sid, `${entry.id}-${entry.name}`)
const clone = value => JSON.parse(JSON.stringify(value))

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'dsh-artifact-backup-test-'))
  try {
    const home = join(root, 'home')
    const backup = join(root, 'backup')
    const restored = join(root, 'restored')
    await Promise.all([home, backup, restored].map(path => mkdir(path, { mode: 0o700 })))
    await run({ root, home, backup, restored, store: new SessionArtifactStore(home) })
  } finally {
    const target = resolve(root)
    const rel = relative(parent, target)
    assert.equal(dirname(target), parent)
    assert.ok(rel.startsWith('dsh-artifact-backup-test-') && !rel.includes(sep) && !isAbsolute(rel))
    assert.equal((await lstat(target)).isSymbolicLink(), false)
    await rm(target, { recursive: true, force: true })
  }
}

/** Built-in injection is constrained to the supplied fixture prefix and restored before teardown. */
async function withOpenHook(root, hook, run) {
  const original = fsPromises.open
  fsPromises.open = async (path, ...args) => {
    const handle = await original(path, ...args)
    if (typeof path === 'string' && path.startsWith(`${root}${sep}`)) await hook(path, handle, args)
    return handle
  }
  syncBuiltinESMExports()
  try { await run() }
  finally { fsPromises.open = original; syncBuiltinESMExports() }
}

async function prepared(f) {
  const saved = await f.store.save(sid, '报告.bin', Buffer.from([0, 255, 1, 13, 10, 88]))
  const manifest = await f.store.captureBackup(sid, f.backup)
  return { saved, manifest, entry: manifest.entries[0] }
}

test('capture pending artifacts, clean originals, restore original ids and private objects with fresh ledger stats', () => fixture(async f => {
  assert.equal(ARTIFACT_BACKUP_DIRECTORY, '.artifact-files')
  const first = await f.store.save(sid, '报告.bin', Buffer.from([0, 255, 1, 13, 10, 88]))
  const empty = await f.store.save(sid, 'empty.txt', '')
  const other = await f.store.save('session-b', 'unrelated.txt', 'keep')
  await f.store.markPending(sid)
  const oldLedger = JSON.parse(await readFile(ledgerPath(f.home), 'utf8'))
  const manifest = await f.store.captureBackup(sid, f.backup)
  assert.deepEqual(manifest.skipped, [])
  assert.deepEqual(manifest.entries.map(entry => entry.id), [first.id, empty.id])
  assert.ok(manifest.entries.every(entry => entry.payload === `${ARTIFACT_BACKUP_DIRECTORY}/${entry.id}`))
  assert.ok(manifest.entries.every(entry => Object.keys(entry).sort().join(',') === 'bytes,id,name,payload,sha256'))
  await f.store.validateBackup(sid, f.backup, manifest)
  assert.deepEqual(await readFile(payloadPath(f.backup, manifest.entries[0])), await readFile(first.path))
  assert.equal((await lstat(payloadPath(f.backup, manifest.entries[0]))).nlink, 1)
  assert.equal((await f.store.cleanup(sid)).removed, 2)
  assert.equal(await exists(first.path), false)
  const restored = await f.store.restoreBackup(sid, f.backup, manifest)
  assert.equal(restored.restored, 2)
  assert.equal(restored.existing, 0)
  const current = JSON.parse(await readFile(ledgerPath(f.home), 'utf8'))
  assert.equal(current.pending, false)
  assert.deepEqual(current.entries.map(entry => entry.id), [first.id, empty.id])
  assert.notDeepEqual(current.entries[0].stat, oldLedger.entries[0].stat)
  assert.deepEqual((await f.store.files(sid)).map(entry => [entry.id, entry.available, entry.status]), [[first.id, true, 'registered'], [empty.id, true, 'registered']])
  if (process.platform !== 'win32') {
    assert.equal((await lstat(first.path)).mode & 0o777, 0o600)
    assert.equal((await lstat(join(f.backup, ARTIFACT_BACKUP_DIRECTORY))).mode & 0o777, 0o700)
  }
  assert.equal(await readFile(other.path, 'utf8'), 'keep')
  assert.deepEqual((await f.store.cleanup(sid)).failed, [])
  assert.equal(await exists(payloadPath(f.backup, manifest.entries[0])), true)
}))

test('healthy existing ids are preserved, pending resets, and rollback restores its previous ledger intent', () => fixture(async f => {
  const { saved, manifest } = await prepared(f)
  await f.store.markPending(sid)
  const before = JSON.parse(await readFile(ledgerPath(f.home), 'utf8'))
  const info = await lstat(saved.path, { bigint: true })
  const result = await f.store.restoreBackup(sid, f.backup, manifest)
  assert.equal(result.restored, 0)
  assert.equal(result.existing, 1)
  assert.equal(JSON.parse(await readFile(ledgerPath(f.home), 'utf8')).pending, false)
  assert.equal((await lstat(saved.path, { bigint: true })).ino, info.ino)
  await result.rollback()
  await result.rollback()
  assert.deepEqual(JSON.parse(await readFile(ledgerPath(f.home), 'utf8')), before)
  assert.equal(await readFile(saved.path, 'hex'), '00ff010d0a58')
}))

test('rollback removes only new objects and restores an existing ledger, including unrelated entries', () => fixture(async f => {
  const { manifest } = await prepared(f)
  const target = new SessionArtifactStore(f.restored)
  const other = await target.save(sid, 'kept.txt', 'existing')
  await target.markPending(sid)
  const before = JSON.parse(await readFile(ledgerPath(f.restored), 'utf8'))
  const result = await target.restoreBackup(sid, f.backup, manifest)
  assert.equal(result.restored, 1)
  assert.equal((await target.files(sid)).length, 2)
  await result.rollback()
  assert.equal(await exists(objectPath(f.restored, manifest.entries[0])), false)
  assert.equal(await readFile(other.path, 'utf8'), 'existing')
  assert.deepEqual(JSON.parse(await readFile(ledgerPath(f.restored), 'utf8')), before)
}))

test('rollback removes a newly created ledger and refuses to discard later store writes', () => fixture(async f => {
  const { manifest } = await prepared(f)
  const target = new SessionArtifactStore(f.restored)
  const first = await target.restoreBackup(sid, f.backup, manifest)
  await first.rollback()
  assert.equal(await exists(ledgerPath(f.restored)), false)
  assert.equal(await exists(objectPath(f.restored, manifest.entries[0])), false)
  const second = await target.restoreBackup(sid, f.backup, manifest)
  const later = await target.save(sid, 'later.txt', 'preserve')
  await assert.rejects(second.rollback(), { code: 'ARTIFACTS_CONFLICT' })
  assert.equal(await readFile(later.path, 'utf8'), 'preserve')
  assert.equal((await target.files(sid)).length, 2)
}))

test('missing registered objects use verified previous copies, while absent unbacked objects are skipped', () => fixture(async f => {
  const { saved, manifest } = await prepared(f)
  const missing = await f.store.save(sid, 'never-backed.txt', 'gone')
  await unlink(saved.path)
  await unlink(missing.path)
  await f.store.markPending(sid)
  const next = join(f.root, 'next')
  await mkdir(next, { mode: 0o700 })
  const captured = await f.store.captureBackup(sid, next, { previousBackups: [{ path: f.backup, artifactFiles: manifest }] })
  assert.deepEqual(captured.entries, manifest.entries)
  assert.deepEqual(captured.skipped.map(entry => entry.id), [missing.id])
  assert.match(captured.skipped[0].reason, /missing/)
  assert.equal(await exists(saved.path), false)
  await f.store.validateBackup(sid, next, captured)
  const restored = await new SessionArtifactStore(f.restored).restoreBackup(sid, next, captured)
  assert.equal(restored.restored, 1)
  assert.equal(await readFile(objectPath(f.restored, manifest.entries[0]), 'hex'), '00ff010d0a58')
}))

test('a backup update carries prior artifact ids forward even after cleanup removed the entire ledger', () => fixture(async f => {
  const { saved, manifest } = await prepared(f)
  await f.store.cleanup(sid)
  assert.equal(await exists(ledgerPath(f.home)), false)
  const next = join(f.root, 'next')
  await mkdir(next, { mode: 0o700 })
  const captured = await f.store.captureBackup(sid, next, { previousBackups: [{ path: f.backup, artifactFiles: manifest }] })
  assert.deepEqual(captured.entries, manifest.entries)
  assert.deepEqual(captured.skipped, [])
  assert.equal(await exists(saved.path), false)
  assert.equal(await exists(ledgerPath(f.home)), false)
  const absent = new SessionArtifactStore(join(f.root, 'never-created'))
  const third = join(f.root, 'third')
  await mkdir(third, { mode: 0o700 })
  assert.deepEqual((await absent.captureBackup(sid, third, { previousBackups: [{ path: next, artifactFiles: captured }] })).entries, manifest.entries)
  assert.equal(await exists(absent.home), false)
}))

for (const mode of ['modified', 'replaced', 'symlink', 'hardlink', 'nonprivate']) {
  test(`capture rejects ${mode} registered objects even when a good prior backup exists`, () => fixture(async f => {
    const { saved, manifest } = await prepared(f)
    const spare = join(f.root, 'spare')
    if (mode === 'modified') await writeFile(saved.path, 'bad')
    if (mode === 'replaced') { await copyFile(saved.path, spare); await chmod(spare, 0o600); await rename(spare, saved.path) }
    if (mode === 'symlink') { await rename(saved.path, spare); await symlink(spare, saved.path) }
    if (mode === 'hardlink') await link(saved.path, spare)
    if (mode === 'nonprivate') await chmod(saved.path, 0o644)
    const next = join(f.root, 'next')
    await mkdir(next, { mode: 0o700 })
    await assert.rejects(f.store.captureBackup(sid, next, { previousBackups: [{ path: f.backup, artifactFiles: manifest }] }))
    assert.equal(await exists(ledgerPath(f.home)), true)
    assert.equal((await f.store.files(sid))[0].available, false)
  }))
}

for (const mode of ['corrupt', 'symlink', 'hardlink', 'directory', 'nonprivate', 'extra', 'linked-directory']) {
  test(`validation and restore reject ${mode} payload before writing target files`, () => fixture(async f => {
    const { manifest, entry } = await prepared(f)
    const payload = payloadPath(f.backup, entry)
    const spare = join(f.root, 'spare')
    if (mode === 'corrupt') await writeFile(payload, 'broken')
    if (mode === 'symlink') { await rename(payload, spare); await symlink(spare, payload) }
    if (mode === 'hardlink') await link(payload, spare)
    if (mode === 'directory') { await unlink(payload); await mkdir(payload, { mode: 0o700 }) }
    if (mode === 'nonprivate') await chmod(payload, 0o644)
    if (mode === 'extra') await writeFile(join(f.backup, ARTIFACT_BACKUP_DIRECTORY, 'extra'), 'unexpected', { mode: 0o600 })
    if (mode === 'linked-directory') { await rename(join(f.backup, ARTIFACT_BACKUP_DIRECTORY), spare); await symlink(spare, join(f.backup, ARTIFACT_BACKUP_DIRECTORY)) }
    const target = new SessionArtifactStore(f.restored)
    await assert.rejects(target.validateBackup(sid, f.backup, manifest))
    await assert.rejects(target.restoreBackup(sid, f.backup, manifest))
    assert.deepEqual(await readdir(f.restored), [])
  }))
}

test('manifest schema and fixed member paths reject traversal, duplicate ids, and unexpected fields', () => fixture(async f => {
  const { manifest } = await prepared(f)
  const invalid = [null, {}, { version: 2, entries: [] }, { version: 1, entries: 'bad' }]
  for (const path of ['../outside', '/outside', `.artifact-files/../${manifest.entries[0].id}`, `.artifact-files\\${manifest.entries[0].id}`, `${ARTIFACT_BACKUP_DIRECTORY}/${manifest.entries[0].id}/child`]) {
    const changed = clone(manifest)
    changed.entries[0].payload = path
    invalid.push(changed)
  }
  for (const change of [entry => { entry.bytes = -1 }, entry => { entry.bytes = 1.2 }, entry => { entry.name = '../escape' }, entry => { entry.sha256 = 'bad' }, entry => { entry.id = 'bad' }, entry => { entry.path = '/outside' }]) {
    const changed = clone(manifest)
    change(changed.entries[0])
    invalid.push(changed)
  }
  invalid.push({ ...clone(manifest), entries: [manifest.entries[0], manifest.entries[0]] })
  invalid.push({ ...clone(manifest), unknown: true })
  invalid.push({ ...clone(manifest), skipped: [{ id: manifest.entries[0].id, name: 'duplicate', reason: 'bad' }] })
  for (const changed of invalid) {
    await assert.rejects(f.store.validateBackup(sid, f.backup, changed), { code: 'ARTIFACTS_INVALID' })
    await assert.rejects(new SessionArtifactStore(f.restored).restoreBackup(sid, f.backup, changed), { code: 'ARTIFACTS_INVALID' })
  }
  assert.deepEqual(await readdir(f.restored), [])
}))

test('same-size content corruption is detected by sha256, and bad prior copies cannot be carried forward', () => fixture(async f => {
  const { saved, manifest, entry } = await prepared(f)
  await writeFile(payloadPath(f.backup, entry), Buffer.from([0, 255, 1, 13, 10, 89]))
  await unlink(saved.path)
  const next = join(f.root, 'next')
  await mkdir(next, { mode: 0o700 })
  await assert.rejects(f.store.validateBackup(sid, f.backup, manifest))
  await assert.rejects(f.store.captureBackup(sid, next, { previousBackups: [{ path: f.backup, artifactFiles: manifest }] }))
  assert.deepEqual(await readdir(next), [])
}))

test('all restore conflicts are checked before any artifact write', () => fixture(async f => {
  const first = await f.store.save(sid, 'first.txt', 'first')
  const second = await f.store.save(sid, 'second.txt', 'second')
  const manifest = await f.store.captureBackup(sid, f.backup)
  const target = new SessionArtifactStore(f.restored)
  const sentinel = await target.save(sid, 'sentinel.txt', 'keep')
  const collision = objectPath(f.restored, manifest.entries[1])
  await writeFile(collision, 'unregistered', { mode: 0o600 })
  const before = await readFile(ledgerPath(f.restored), 'utf8')
  await assert.rejects(target.restoreBackup(sid, f.backup, manifest), { code: 'ARTIFACTS_CONFLICT', status: 409 })
  assert.equal(await exists(objectPath(f.restored, manifest.entries[0])), false)
  assert.equal(await readFile(collision, 'utf8'), 'unregistered')
  assert.equal(await readFile(ledgerPath(f.restored), 'utf8'), before)
  assert.equal(await readFile(sentinel.path, 'utf8'), 'keep')
  assert.equal(await readFile(first.path, 'utf8'), 'first')
  assert.equal(await readFile(second.path, 'utf8'), 'second')
}))

test('same-id metadata conflicts and stale registered objects refuse restore without rewriting ledger', () => fixture(async f => {
  const { saved, manifest } = await prepared(f)
  const conflicting = clone(manifest)
  conflicting.entries[0].name = 'renamed.bin'
  const before = await readFile(ledgerPath(f.home), 'utf8')
  await assert.rejects(f.store.restoreBackup(sid, f.backup, conflicting), { code: 'ARTIFACTS_CONFLICT' })
  assert.equal(await readFile(ledgerPath(f.home), 'utf8'), before)
  await unlink(saved.path)
  await assert.rejects(f.store.restoreBackup(sid, f.backup, manifest))
  assert.equal(await exists(saved.path), false)
  assert.equal(await readFile(ledgerPath(f.home), 'utf8'), before)
}))

test('unsafe existing ledger and target directory links refuse restore without touching link targets', () => fixture(async f => {
  const { manifest } = await prepared(f)
  const target = new SessionArtifactStore(f.restored)
  const existing = await target.save(sid, 'existing', 'keep')
  const ledger = ledgerPath(f.restored)
  const held = join(f.root, 'held-ledger')
  await rename(ledger, held)
  await symlink(held, ledger)
  await assert.rejects(target.restoreBackup(sid, f.backup, manifest))
  assert.equal(await readFile(existing.path, 'utf8'), 'keep')
  await unlink(ledger)
  await rename(held, ledger)
  const objects = dirname(existing.path)
  const heldObjects = join(f.root, 'held-objects')
  await rename(objects, heldObjects)
  await symlink(heldObjects, objects)
  await assert.rejects(target.restoreBackup(sid, f.backup, manifest))
  assert.equal(await exists(join(heldObjects, `${manifest.entries[0].id}-${manifest.entries[0].name}`)), false)
}))

test('a source changed during capture aborts and removes this attempt payload', () => fixture(async f => {
  const { saved } = await prepared(f)
  const next = join(f.root, 'next')
  await mkdir(next, { mode: 0o700 })
  let changed = false
  await withOpenHook(f.root, async path => {
    if (dirname(path) === join(next, ARTIFACT_BACKUP_DIRECTORY) && !changed) {
      changed = true
      await writeFile(saved.path, 'mutated after source proof')
    }
  }, async () => {
    await assert.rejects(f.store.captureBackup(sid, next))
  })
  assert.equal(changed, true)
  assert.deepEqual(await readdir(join(next, ARTIFACT_BACKUP_DIRECTORY)), [])
}))

test('restore copy failure rolls back already copied objects and leaves the original ledger intact', () => fixture(async f => {
  await f.store.save(sid, 'first.txt', 'first')
  await f.store.save(sid, 'second.txt', 'second')
  const manifest = await f.store.captureBackup(sid, f.backup)
  const target = new SessionArtifactStore(f.restored)
  const kept = await target.save(sid, 'kept.txt', 'keep')
  const before = await readFile(ledgerPath(f.restored), 'utf8')
  let injected = false
  await withOpenHook(f.root, async (path, handle) => {
    if (path === objectPath(f.restored, manifest.entries[1]) && !injected) {
      injected = true
      handle.write = async () => { throw Object.assign(new Error('fixture write failure'), { code: 'EIO' }) }
    }
  }, async () => { await assert.rejects(target.restoreBackup(sid, f.backup, manifest), /fixture write failure/) })
  assert.equal(injected, true)
  assert.equal(await readFile(ledgerPath(f.restored), 'utf8'), before)
  assert.equal(await readFile(kept.path, 'utf8'), 'keep')
  assert.ok((await Promise.all(manifest.entries.map(entry => exists(objectPath(f.restored, entry))))).every(value => value === false))
}))

test('post-publication ledger sync failure rolls back the published restore and new objects', () => fixture(async f => {
  const { manifest } = await prepared(f)
  const target = new SessionArtifactStore(f.restored)
  let injected = false
  await withOpenHook(f.root, async (path, handle) => {
    if (path === join(f.restored, 'session-artifacts', 'registry')) {
      const originalSync = handle.sync.bind(handle)
      handle.sync = async () => {
        if (!injected && await exists(ledgerPath(f.restored))) {
          injected = true
          throw Object.assign(new Error('fixture registry sync failure'), { code: 'EIO' })
        }
        await originalSync()
      }
    }
  }, async () => { await assert.rejects(target.restoreBackup(sid, f.backup, manifest), /fixture registry sync failure/) })
  assert.equal(injected, true)
  assert.equal(await exists(ledgerPath(f.restored)), false)
  assert.equal(await exists(objectPath(f.restored, manifest.entries[0])), false)
}))

test('capture reserves store serialization before asynchronous backup checks and completes before following cleanup', () => fixture(async f => {
  const saved = await f.store.save(sid, 'ordered.txt', 'capture first')
  const [manifest, cleaned] = await Promise.all([
    f.store.captureBackup(sid, f.backup),
    new SessionArtifactStore(f.home).cleanup(sid),
  ])
  assert.deepEqual(manifest.entries.map(entry => entry.id), [saved.id])
  assert.deepEqual(manifest.skipped, [])
  assert.equal(cleaned.removed, 1)
  await f.store.validateBackup(sid, f.backup, manifest)
}))

test('a previously copied source changing while later entries copy aborts the entire capture', () => fixture(async f => {
  const first = await f.store.save(sid, 'first.txt', 'first')
  const second = await f.store.save(sid, 'second.txt', 'second')
  let injected = false
  await withOpenHook(f.root, async path => {
    if (path === join(f.backup, ARTIFACT_BACKUP_DIRECTORY, second.id) && !injected) {
      injected = true
      await writeFile(first.path, 'same byte count changed')
    }
  }, async () => { await assert.rejects(f.store.captureBackup(sid, f.backup)) })
  assert.equal(injected, true)
  assert.deepEqual(await readdir(join(f.backup, ARTIFACT_BACKUP_DIRECTORY)), [])
  assert.equal(await readFile(second.path, 'utf8'), 'second')
}))

test('persistent registry sync errors still undo publication and remove this restore attempt objects', () => fixture(async f => {
  const { manifest } = await prepared(f)
  const target = new SessionArtifactStore(f.restored)
  const kept = await target.save(sid, 'kept.txt', 'keep')
  const previous = JSON.parse(await readFile(ledgerPath(f.restored), 'utf8'))
  let failSync = false
  await withOpenHook(f.root, async (path, handle) => {
    if (path === join(f.restored, 'session-artifacts', 'registry')) {
      const sync = handle.sync.bind(handle)
      handle.sync = async () => {
        if (JSON.parse(await readFile(ledgerPath(f.restored), 'utf8')).entries.length > 1) failSync = true
        if (failSync) throw Object.assign(new Error('persistent fixture registry sync failure'), { code: 'EIO' })
        await sync()
      }
    }
  }, async () => { await assert.rejects(target.restoreBackup(sid, f.backup, manifest)) })
  assert.equal(failSync, true)
  assert.deepEqual(JSON.parse(await readFile(ledgerPath(f.restored), 'utf8')), previous)
  assert.equal(await exists(objectPath(f.restored, manifest.entries[0])), false)
  assert.equal(await readFile(kept.path, 'utf8'), 'keep')
}))

test('removing the last covered artifact clears the empty pending ledger and permits original-id restoration', () => fixture(async f => {
  const { manifest, saved } = await prepared(f)
  await f.store.markPending(sid)
  assert.equal((await f.store.removeSelected(sid, [saved.id])).removed, 1)
  assert.equal(await exists(ledgerPath(f.home)), false)
  assert.deepEqual(await f.store.pending(), [])
  assert.equal((await f.store.restoreBackup(sid, f.backup, manifest)).restored, 1)
  assert.equal((await f.store.files(sid))[0].id, saved.id)
}))

test('undefined legacy payload is a no-op and empty manifests need no artifact directory', () => fixture(async f => {
  const absent = new SessionArtifactStore(join(f.root, 'absent-home'))
  await absent.validateBackup(sid, join(f.root, 'absent-backup'), undefined)
  const result = await absent.restoreBackup(sid, join(f.root, 'absent-backup'), undefined)
  assert.equal(result.restored, 0)
  assert.equal(result.existing, 0)
  await result.rollback()
  assert.equal(await exists(absent.home), false)
  await absent.validateBackup(sid, f.backup, { version: 1, entries: [] })
  const empty = await absent.restoreBackup(sid, f.backup, { version: 1, entries: [] })
  assert.equal(empty.restored, 0)
  assert.equal(empty.existing, 0)
  await empty.rollback()
  assert.equal(await exists(absent.home), false)
  assert.deepEqual(await absent.captureBackup(sid, f.backup), { version: 1, entries: [], skipped: [] })
  assert.deepEqual(await readdir(f.backup), [])
}))
