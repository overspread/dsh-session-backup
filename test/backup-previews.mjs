/** All mutations, including adversarial replacements, stay in canonical mkdtemp fixtures. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { BackupPreviewStore } from '../backup-previews.js'
import { createLegacyBackupPreview } from './fixtures/legacy-backup-preview.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')
const empty = { removed: 0, bytes: 0, retained: 0, failed: [] }
const exists = async path => { try { await lstat(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
const assertFailure = (value, counts = { removed: 0, bytes: 0, retained: 1 }, failures = 1) => {
  assert.deepEqual({ removed: value.removed, bytes: value.bytes, retained: value.retained }, counts)
  assert.equal(value.failed.length, failures)
  for (const failure of value.failed) {
    for (const key of ['id', 'path', 'code', 'reason']) assert.equal(typeof failure[key], 'string')
    assert.ok(failure.reason.length > 0)
    assert.equal(resolve(failure.path), failure.path)
  }
}

async function fixture(run) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'dsh-backup-previews-'))
  const home = join(root, 'home')
  const backupRoot = join(home, 'backups', 'sessions')
  await mkdir(backupRoot, { recursive: true, mode: 0o700 })
  const owned = async path => {
    assert.equal(await realpath(root), root)
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`), `fixture-only target: ${target}`)
    return target
  }
  const store = options => new BackupPreviewStore(home, { backupRoot, ...options })
  let serial = 0
  const payload = async ({ session = 'session-a', stamp = '20261207-010203-demo', category = 'attachments', kind = 'file', names = ['report.txt'], data = 'preview-data', itemToken } = {}) => {
    const backup = join(backupRoot, session, stamp)
    const member = `.payloads/${++serial}`
    const source = join(backup, member)
    await mkdir(dirname(source), { recursive: true, mode: 0o700 })
    await writeFile(source, data, { mode: 0o600 })
    return { backup, source, data, description: { itemToken: itemToken ?? digest(`${serial}:${category}:${data}`), category, kind, names },
      entry: { payload: member, bytes: Buffer.byteLength(data), sha256: digest(data) } }
  }
  const legacy = item => createLegacyBackupPreview(home, backupRoot, item.backup, item.description, item.entry)
  try { await run({ root, home, backupRoot, owned, store, payload, legacy }) }
  finally {
    assert.equal(await realpath(root), root)
    assert.ok(basename(root).startsWith('dsh-backup-previews-'))
    await rm(root, { recursive: true, force: true })
  }
}

await test('only exposes legacy cleanup and never creates a missing preview root', () => fixture(async f => {
  const store = f.store()
  for (const method of ['preview', '_preview', '_source', '_unchangedSource']) assert.equal(method in store, false)
  const before = await readdir(f.home)
  assert.equal(await store._root(), null)
  assert.deepEqual(await store.removeBackup(join(f.backupRoot, 'session-a', '20261207-missing')), empty)
  assert.deepEqual(await store.removeSession('session-a'), empty)
  assert.equal(await exists(store.root), false)
  assert.deepEqual(await readdir(f.home), before)
}))

await test('removes registered legacy previews across reconstructed instances without changing the archive', () => fixture(async f => {
  const item = await f.payload()
  const path = await f.legacy(item)
  assert.equal(basename(path), 'report.txt')
  assert.equal(await readFile(path, 'utf8'), item.data)
  assert.equal(Number((await lstat(dirname(path))).mode & 0o077), 0)
  assert.equal(Number((await lstat(path)).mode & 0o077), 0)
  assert.equal((await readdir(join(f.home, 'session-backup-previews'))).length, 1)
  assert.deepEqual(await f.store().removeSession('session-b'), empty)
  assert.deepEqual(await f.store().removeBackup(item.backup), { removed: 1, bytes: item.entry.bytes, retained: 0, failed: [] })
  assert.equal(await exists(path), false)
  assert.deepEqual(await f.store().removeBackup(item.backup), empty)
  assert.equal(await readFile(item.source, 'utf8'), item.data)
}))

await test('cleans a verified legacy preview after ctime-only changes without rewriting ownership', () => fixture(async f => {
  const item = await f.payload()
  const store = f.store()
  const path = await f.legacy(item)
  const record = join(dirname(path), '.preview.json')
  const ownership = await readFile(record)
  const before = await lstat(path, { bigint: true })
  // Native file viewers may update extended attributes without editing bytes.
  // A private permission round trip produces the same ctime-only change portably.
  await chmod(path, 0o400)
  await chmod(path, 0o600)
  const after = await lstat(path, { bigint: true })
  assert.notEqual(after.ctimeNs, before.ctimeNs)
  for (const key of ['dev', 'ino', 'size', 'mtimeNs', 'mode', 'uid', 'nlink']) assert.equal(after[key], before[key])
  assert.deepEqual(await readFile(record), ownership)
  assert.equal((await readdir(store.root)).length, 1)
  assert.deepEqual(await store.removeBackup(item.backup), { removed: 1, bytes: item.entry.bytes, retained: 0, failed: [] })
  assert.equal(await exists(path), false)
  assert.equal(await readFile(item.source, 'utf8'), item.data)
}))

await test('retains a preview when ctime changes between content verification and cleanup', () => fixture(async f => {
  const item = await f.payload()
  const store = f.store()
  const path = await f.legacy(item)
  const readRecord = store._record.bind(store)
  let reads = 0
  store._record = async value => {
    const record = await readRecord(value)
    if (++reads === 2) {
      await chmod(path, 0o400)
      await chmod(path, 0o600)
    }
    return record
  }
  const collected = await store.removeBackup(item.backup)
  assertFailure(collected)
  assert.match(collected.failed[0].reason, /identity changed before cleanup/u)
  assert.equal(await readFile(path, 'utf8'), item.data)
  assert.equal(await exists(join(dirname(path), '.preview.json')), true)
}))

await test('session cleanup defaults to attachments and keeps other sessions, categories, and backups independent', () => fixture(async f => {
  const items = await Promise.all([
    f.payload(), f.payload({ stamp: '20261207-020304-second' }), f.payload({ category: 'generated' }),
    f.payload({ category: 'artifacts', kind: 'artifact' }), f.payload({ session: 'session-b' }),
  ])
  const paths = await Promise.all(items.map(item => f.legacy(item)))
  assert.deepEqual(await f.store().removeBackup(items[1].backup), { removed: 1, bytes: items[1].entry.bytes, retained: 0, failed: [] })
  assert.equal(await exists(paths[0]), true)
  assert.deepEqual(await f.store().removeSession('session-a'), { removed: 1, bytes: items[0].entry.bytes, retained: 0, failed: [] })
  for (const path of paths.slice(2)) assert.equal(await exists(path), true)
  assert.deepEqual(await f.store().removeSession('session-a', { categories: ['generated', 'artifacts'] }), {
    removed: 2, bytes: items[2].entry.bytes + items[3].entry.bytes, retained: 0, failed: [],
  })
  assert.equal(await exists(paths[4]), true)
  assert.deepEqual(await f.store().removeSession('session-a'), empty)
}))

await test('retains modified legacy content and reports accurate partial cleanup', () => fixture(async f => {
  const item = await f.payload()
  const other = await f.payload({ names: ['other.txt'], data: 'other-preview' })
  const path = await f.legacy(item)
  const otherPath = await f.legacy(other)
  await writeFile(path, 'user-edited-data', { mode: 0o600 })
  assert.equal(await readFile(path, 'utf8'), 'user-edited-data')
  assertFailure(await f.store().removeBackup(item.backup), { removed: 1, bytes: other.entry.bytes, retained: 1 })
  assert.equal(await readFile(path, 'utf8'), 'user-edited-data')
  assert.equal(await exists(otherPath), false)
}))

await test('frozen attachment IDs only select matching kind/hash across a session backups', () => fixture(async f => {
  const chosen = await f.payload({ data: 'chosen', kind: 'image', names: [] })
  const historical = await f.payload({ data: 'chosen', kind: 'image', names: [], stamp: '20261207-historical' })
  const sameHashFile = await f.payload({ data: 'chosen', kind: 'file' })
  const unselected = await f.payload({ data: 'unselected' })
  const anotherSession = await f.payload({ data: 'chosen', kind: 'image', session: 'session-b' })
  const paths = await Promise.all([chosen, historical, sameHashFile, unselected, anotherSession].map(item => f.legacy(item)))
  assert.deepEqual(await f.store().removeSession('session-a', { attachmentIds: [] }), empty)
  assert.deepEqual(await f.store().removeSession('session-a', { attachmentIds: [`image:${chosen.entry.sha256}`] }), {
    removed: 2, bytes: chosen.entry.bytes + historical.entry.bytes, retained: 0, failed: [],
  })
  assert.equal(await exists(paths[0]), false)
  assert.equal(await exists(paths[1]), false)
  for (const path of paths.slice(2)) assert.equal(await exists(path), true)
  await assert.rejects(f.store().removeSession('session-a', { attachmentIds: ['invalid'] }))
}))

await test('freezes attachment IDs and categories before queued cleanup begins', () => fixture(async f => {
  const chosen = await f.payload({ data: 'chosen' })
  const unselected = await f.payload({ data: 'unselected' })
  const generated = await f.payload({ category: 'generated', data: 'chosen' })
  const [chosenPath, otherPath, generatedPath] = await Promise.all([chosen, unselected, generated].map(item => f.legacy(item)))
  const store = f.store()
  const ids = [`file:${chosen.entry.sha256}`]
  const categories = ['attachments']
  const removal = store.removeSession('session-a', { attachmentIds: ids, categories })
  ids.push(`file:${unselected.entry.sha256}`)
  categories.push('generated')
  assert.deepEqual(await removal, { removed: 1, bytes: chosen.entry.bytes, retained: 0, failed: [] })
  assert.equal(await exists(chosenPath), false)
  assert.equal(await exists(otherPath), true)
  assert.equal(await exists(generatedPath), true)
}))

await test('retains replaced files even if the replacement has identical bytes', () => fixture(async f => {
  const item = await f.payload()
  const path = await f.legacy(item)
  await rename(await f.owned(path), await f.owned(join(f.root, 'original-preview')))
  await writeFile(path, item.data, { mode: 0o600 })
  assertFailure(await f.store().removeBackup(item.backup))
  assert.equal(await readFile(path, 'utf8'), item.data)
}))

await test('retains symlinked or hardlinked preview payloads and never deletes their outside targets', () => fixture(async f => {
  for (const linked of ['symlink', 'hardlink']) {
    const item = await f.payload({ stamp: `20261207-${linked}` })
    const path = await f.legacy(item)
    const outside = join(f.root, `${linked}-outside`)
    if (linked === 'symlink') {
      await rename(await f.owned(path), await f.owned(outside))
      await symlink(outside, path)
    } else await link(path, outside)
    assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: linked === 'symlink' ? null : 1 })
    assert.equal(await readFile(outside, 'utf8'), item.data)
    assert.equal(await exists(path), true)
  }
}))

await test('retains an entire directory with extra content and rejects a replaced ownership record', () => fixture(async f => {
  const item = await f.payload()
  const path = await f.legacy(item)
  const foreign = join(dirname(path), 'foreign.txt')
  await writeFile(foreign, 'leave-me', { mode: 0o600 })
  assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: null })
  assert.equal(await readFile(foreign, 'utf8'), 'leave-me')
  assert.equal(await exists(path), true)
  await unlink(await f.owned(foreign))
  const record = join(dirname(path), '.preview.json')
  const data = await readFile(record)
  await rename(await f.owned(record), await f.owned(join(f.root, 'saved-record')))
  await writeFile(record, data, { mode: 0o600 })
  assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: null })
  assert.equal(await exists(path), true)
}))

await test('retains corrupt ownership records and symlinked directories without following them', () => fixture(async f => {
  const item = await f.payload()
  const path = await f.legacy(item)
  const record = join(dirname(path), '.preview.json')
  await writeFile(record, '{bad json', { mode: 0o600 })
  assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: null })
  const moved = join(f.root, 'moved-preview-directory')
  await rename(await f.owned(dirname(path)), await f.owned(moved))
  await symlink(moved, dirname(path))
  assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: null })
  assert.equal(await readFile(join(moved, basename(path)), 'utf8'), item.data)
}))

await test('retains linked or nonprivate ownership records and leaves their targets untouched', () => fixture(async f => {
  for (const change of ['symlink', 'hardlink', 'mode']) {
    const item = await f.payload({ stamp: `20261207-record-${change}` })
    const path = await f.legacy(item)
    const record = join(dirname(path), '.preview.json')
    const original = await readFile(record)
    const outside = join(f.root, `${change}-record`)
    if (change === 'symlink') {
      await rename(await f.owned(record), await f.owned(outside))
      await symlink(outside, record)
    } else if (change === 'hardlink') await link(record, outside)
    else await chmod(record, 0o644)
    const collected = await f.store().removeBackup(item.backup)
    assertFailure(collected, { removed: 0, bytes: 0, retained: null })
    assert.match(collected.failed[0].reason, /Unsafe preview ownership record/u)
    assert.equal(await readFile(path, 'utf8'), item.data)
    assert.deepEqual(await readFile(record), original)
    if (change !== 'mode') assert.deepEqual(await readFile(outside), original)
  }
}))

await test('retains unregistered preview store content without claiming a verified payload count', () => fixture(async f => {
  const item = await f.payload()
  const path = await f.legacy(item)
  const unknown = join(f.store().root, 'unregistered.txt')
  await writeFile(unknown, 'foreign-data', { mode: 0o600 })
  assertFailure(await f.store().removeBackup(item.backup), { removed: 1, bytes: item.entry.bytes, retained: null })
  assert.equal(await exists(path), false)
  assert.equal(await readFile(unknown, 'utf8'), 'foreign-data')
}))

await test('refuses a symlinked or nonprivate managed root', () => fixture(async f => {
  const item = await f.payload()
  const root = join(f.home, 'session-backup-previews')
  const outside = join(f.root, 'outside-directory')
  await mkdir(outside, { mode: 0o700 })
  await symlink(outside, root)
  assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: null })
  assert.deepEqual(await readdir(outside), [])
  await unlink(await f.owned(root))
  await mkdir(root, { mode: 0o755 })
  await chmod(root, 0o755)
  assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: null })
}))

await test('does not adopt another configured backup root ownership under the same home', () => fixture(async f => {
  const item = await f.payload()
  const path = await f.legacy(item)
  const otherRoot = join(f.home, 'other-backups', 'sessions')
  await mkdir(otherRoot, { recursive: true, mode: 0o700 })
  const otherStore = f.store({ backupRoot: otherRoot })
  const collected = await otherStore.removeSession('session-a')
  assertFailure(collected, { removed: 0, bytes: 0, retained: null })
  assert.match(collected.failed[0].reason, /different configured backup root/u)
  assert.equal(await readFile(path, 'utf8'), item.data)
  assert.deepEqual(await f.store().removeBackup(item.backup), { removed: 1, bytes: item.entry.bytes, retained: 0, failed: [] })
}))

await test('propagates an unknown retained count while still reporting other verified removals', () => fixture(async f => {
  const damaged = await f.payload()
  const valid = await f.payload({ data: 'verified-preview' })
  const damagedPath = await f.legacy(damaged)
  const validPath = await f.legacy(valid)
  await writeFile(join(dirname(damagedPath), '.preview.json'), '{bad json', { mode: 0o600 })
  assertFailure(await f.store().removeBackup(damaged.backup), { removed: 1, bytes: valid.entry.bytes, retained: null })
  assert.equal(await exists(damagedPath), true)
  assert.equal(await exists(validPath), false)
}))

await test('a registered directory with an absent payload does not invent a retained preview count', () => fixture(async f => {
  const item = await f.payload()
  const path = await f.legacy(item)
  await unlink(await f.owned(path))
  assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: null })
  assert.equal(await exists(join(dirname(path), '.preview.json')), true)
}))

await test('serializes cleanup across instances and removes each legacy preview exactly once', () => fixture(async f => {
  const item = await f.payload()
  const stores = Array.from({ length: 12 }, () => f.store())
  const path = await f.legacy(item)
  const results = await Promise.all(stores.map((store, index) => index % 2 ? store.removeSession('session-a') : store.removeBackup(item.backup)))
  assert.deepEqual(results[0], { removed: 1, bytes: item.entry.bytes, retained: 0, failed: [] })
  for (const value of results.slice(1)) assert.deepEqual(value, empty)
  assert.equal(await exists(path), false)
  assert.deepEqual(await readdir(stores[0].root), [])
  assert.equal(await readFile(item.source, 'utf8'), item.data)
}))

await test('retains payloads whose persisted mtime or mode changes even when contents are unchanged', () => fixture(async f => {
  for (const change of ['mtime', 'private-mode', 'public-mode']) {
    const item = await f.payload({ stamp: `20261207-${change}` })
    const path = await f.legacy(item)
    const before = await lstat(path)
    if (change === 'mtime') await utimes(path, before.atime, new Date(before.mtimeMs + 1000))
    else await chmod(path, change === 'private-mode' ? 0o400 : 0o644)
    assertFailure(await f.store().removeBackup(item.backup))
    assert.equal(await readFile(path, 'utf8'), item.data)
    assert.equal(await exists(join(dirname(path), '.preview.json')), true)
  }
}))

await test('retains legacy copies whose content hash fails despite matching recorded file identity', () => fixture(async f => {
  const item = await f.payload()
  const path = await f.legacy(item)
  const recordPath = join(dirname(path), '.preview.json')
  const record = JSON.parse(await readFile(recordPath, 'utf8'))
  const changed = 'x'.repeat(item.entry.bytes)
  await writeFile(path, changed, { mode: 0o600 })
  const info = await lstat(path, { bigint: true })
  for (const field of Object.keys(record.fileId)) record.fileId[field] = String(info[field])
  const data = JSON.stringify(record) + '\n'
  await writeFile(recordPath, data, { mode: 0o600 })
  const renamed = join(dirname(dirname(path)), basename(dirname(path)).replace(/[a-f0-9]{64}$/u, digest(data)))
  await rename(await f.owned(dirname(path)), await f.owned(renamed))
  const collected = await f.store().removeBackup(item.backup)
  assertFailure(collected)
  assert.match(collected.failed[0].reason, /content verification/u)
  assert.equal(await readFile(join(renamed, basename(path)), 'utf8'), changed)
}))

await test('retains replaced root and preview directory inodes even when all member inodes survive', () => fixture(async f => {
  for (const target of ['folder', 'root']) {
    const item = await f.payload({ stamp: `20261207-${target}` })
    const path = await f.legacy(item)
    const original = target === 'root' ? f.store().root : dirname(path)
    const moved = join(f.root, `old-${target}`)
    const members = await readdir(original)
    await rename(await f.owned(original), await f.owned(moved))
    await mkdir(original, { mode: 0o700 })
    for (const name of members) await rename(await f.owned(join(moved, name)), await f.owned(join(original, name)))
    assertFailure(await f.store().removeBackup(item.backup), { removed: 0, bytes: 0, retained: null })
    assert.equal(await readFile(path, 'utf8'), item.data)
  }
}))
