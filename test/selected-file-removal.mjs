/** Selected removal exercises real private stores without a running DSH profile. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore, observeAttachmentUse } from '../attachments.js'

const PREFIX = 'dsh-selected-removal-test-'
const ALLOW = { blocked: () => false }
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const artifactLedger = (home, sessionId) => join(home, 'session-artifacts', 'registry', `${sessionId}.json`)
const uploadLedger = (home, sessionId) => join(home, 'attachment-cleanup', 'registry', `${sessionId}.json`)
const parse = async path => JSON.parse(await readFile(path, 'utf8'))

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const home = await realpath(await mkdtemp(join(parent, PREFIX)))
  const owned = async path => {
    const target = resolve(path)
    const rel = relative(home, target)
    assert.ok(rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `Fixture-owned target: ${target}`)
    assert.equal(await realpath(dirname(target)), dirname(target))
    return target
  }
  const remove = async (path, options = {}) => rm(await owned(path), options)
  const log = async (directory, refs) => {
    await mkdir(directory, { recursive: true })
    const path = join(directory, 'session.v4.jsonl')
    await writeFile(path, JSON.stringify({ nested: { content: refs } }) + '\n', { mode: 0o600 })
    return path
  }
  const upload = async (data, kind = 'image', names = ['sample.txt']) => {
    const sha256 = createHash('sha256').update(data).digest('hex')
    const bytes = Buffer.byteLength(data)
    const ref = { attachmentId: `sha256:${sha256}`, bytes,
      ...(kind === 'image' ? { mediaType: 'image/png', width: 1, height: 1 } : { name: names[0], mediaType: 'text/plain' }) }
    const root = join(home, 'attachments', 'v1')
    const path = join(root, kind === 'image' ? 'objects' : 'file-objects', sha256.slice(0, 2), sha256)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, data, { mode: 0o600 })
    const aliases = []
    if (kind === 'file') {
      const directory = join(root, 'files', sha256.slice(0, 2), sha256)
      await mkdir(directory, { recursive: true })
      for (const name of names) { const alias = join(directory, name); await link(path, alias); aliases.push(alias) }
    }
    return { ref, id: `${kind}:${sha256}`, sha256, bytes, path, aliases, data }
  }
  const store = new AttachmentCleanupStore(home)
  const queue = async (sessionId, items) => {
    const source = join(home, 'sessions', 'fixture', sessionId)
    await log(source, items.map(item => item.ref))
    await store.capture(sessionId, source)
    await remove(source, { recursive: true })
  }
  try { await run({ home, owned, remove, log, upload, queue, store, artifacts: new SessionArtifactStore(home) }) }
  finally {
    const target = resolve(home)
    assert.equal(await realpath(target), target)
    assert.equal(dirname(target), parent)
    assert.ok(basename(target).startsWith(PREFIX))
    assert.equal((await lstat(target)).isSymbolicLink(), false)
    await rm(target, { recursive: true, force: true })
  }
}

test('nonpending artifact removal deletes only selected ids and preserves pending intent and new saves', () => fixture(async f => {
  const a = await f.artifacts.save('session-a', 'first.txt', 'first')
  const b = await f.artifacts.save('session-a', 'keep.txt', 'second')
  const other = await f.artifacts.save('session-b', 'other.txt', 'other')
  const result = await f.artifacts.removeSelected('session-a', [a.id])
  assert.deepEqual(result, { removed: 1, bytes: a.bytes, retained: 0, missing: 0, failed: [] })
  const ledger = await parse(artifactLedger(f.home, 'session-a'))
  assert.equal(ledger.pending, false)
  assert.deepEqual(ledger.entries.map(entry => entry.id), [b.id])
  assert.equal(await exists(a.path), false)
  assert.equal(await readFile(b.path, 'utf8'), 'second')
  assert.equal(await readFile(other.path, 'utf8'), 'other')
  const c = await f.artifacts.save('session-a', 'later.txt', 'later')
  const all = await f.artifacts.removeSelected('session-a', [b.id, c.id])
  assert.equal(all.removed, 2)
  assert.equal(all.retained, 0)
  assert.equal(await exists(artifactLedger(f.home, 'session-a')), false, 'Removing the last registered object also removes its empty ledger')
  await f.artifacts.save('session-a', 'after-all.txt', 'still usable')
}))

test('pending artifact subset preserves unselected entries and pending marker', () => fixture(async f => {
  const a = await f.artifacts.save('session-a', 'selected.txt', 'selected')
  const b = await f.artifacts.save('session-a', 'keep.txt', 'keep')
  await f.artifacts.markPending('session-a')
  const result = await f.artifacts.removeSelected('session-a', [a.id])
  assert.equal(result.removed, 1)
  assert.equal(result.retained, 0, 'Unselected objects are not reported as retained selections')
  assert.equal((await parse(artifactLedger(f.home, 'session-a'))).pending, true)
  assert.deepEqual(await f.artifacts.pending(), [{ sessionId: 'session-a', count: 1 }])
  assert.equal(await exists(b.path), true)
  assert.equal((await f.artifacts.cleanup('session-a')).removed, 1, 'Automatic cleanup remains compatible')
}))

test('selected artifacts reject changed, symlinked and hard-linked objects without changing unselected records', () => fixture(async f => {
  const changed = await f.artifacts.save('session-a', 'changed.txt', 'original')
  const symbolic = await f.artifacts.save('session-a', 'symlink.txt', 'original')
  const hard = await f.artifacts.save('session-a', 'hard.txt', 'hard data')
  const good = await f.artifacts.save('session-a', 'good.txt', 'good')
  const keep = await f.artifacts.save('session-a', 'keep.txt', 'keep')
  await writeFile(changed.path, 'modified')
  const target = join(f.home, 'foreign-original')
  await writeFile(target, 'not owned by cleanup', { mode: 0o600 })
  await f.remove(symbolic.path)
  await symlink(target, symbolic.path)
  await link(hard.path, join(f.home, 'outside-family-link'))
  const result = await f.artifacts.removeSelected('session-a', [changed.id, symbolic.id, hard.id, good.id])
  assert.equal(result.removed, 1)
  assert.equal(result.retained, 3)
  assert.deepEqual(new Set(result.failed.map(issue => issue.id)), new Set([changed.id, symbolic.id, hard.id]))
  assert.equal((await parse(artifactLedger(f.home, 'session-a'))).pending, false)
  assert.equal(await readFile(target, 'utf8'), 'not owned by cleanup')
  assert.equal(await exists(keep.path), true)
  assert.equal((await lstat(symbolic.path)).isSymbolicLink(), true)
}))

test('missing artifacts clear only selected stale entries and never count bytes or files removed', () => fixture(async f => {
  const missing = await f.artifacts.save('session-a', 'missing.txt', 'gone')
  const keep = await f.artifacts.save('session-a', 'keep.txt', 'keep')
  await f.remove(missing.path)
  const result = await f.artifacts.removeSelected('session-a', [missing.id])
  assert.deepEqual(result, { removed: 0, bytes: 0, retained: 0, missing: 1, failed: [] })
  assert.deepEqual((await parse(artifactLedger(f.home, 'session-a'))).entries.map(entry => entry.id), [keep.id])
}))

test('selected artifact removal serializes with concurrent saves across store instances', () => fixture(async f => {
  const a = await f.artifacts.save('session-a', 'selected.txt', 'selected')
  const b = await f.artifacts.save('session-a', 'keep.txt', 'keep')
  const second = new SessionArtifactStore(f.home)
  const [result, added] = await Promise.all([
    f.artifacts.removeSelected('session-a', [a.id]),
    second.save('session-a', 'concurrent.txt', 'new registration'),
  ])
  assert.equal(result.removed, 1)
  assert.deepEqual(new Set((await f.artifacts.files('session-a')).map(entry => entry.id)), new Set([b.id, added.id]))
  assert.equal(await readFile(added.path, 'utf8'), 'new registration')
}))

test('upload subset and all selections preserve other candidates and count complete file families once', () => fixture(async f => {
  const a = await f.upload('selected image')
  const b = await f.upload('keep file', 'file', ['first.txt', 'second.txt'])
  const c = await f.upload('last image')
  await f.queue('session-a', [a, b, c])
  const first = await f.store.removeSelected('session-a', [a.id], { guard: ALLOW })
  assert.deepEqual(first, { removed: 1, bytes: a.bytes, retained: 0, deferred: 0, missing: 0, failed: [] })
  assert.deepEqual(new Set((await parse(uploadLedger(f.home, 'session-a'))).entries.map(entry => `${entry.kind}:${entry.sha256}`)), new Set([b.id, c.id]))
  for (const path of [b.path, ...b.aliases, c.path]) assert.equal(await exists(path), true)
  const all = await f.store.removeSelected('session-a', [b.id, c.id], { guard: ALLOW })
  assert.equal(all.removed, 2)
  assert.equal(all.bytes, b.bytes + c.bytes)
  assert.equal(all.retained, 0)
  for (const path of [b.path, ...b.aliases, c.path]) assert.equal(await exists(path), false)
  assert.deepEqual(await f.store.pending(), [])
}))

test('selected uploads still protect current session and backup references and do not count unselected entries', () => fixture(async f => {
  const session = await f.upload('session referenced')
  const backup = await f.upload('backup referenced')
  const free = await f.upload('free selected')
  const keep = await f.upload('not selected')
  await f.queue('session-a', [session, backup, free, keep])
  await f.log(join(f.home, 'sessions', 'unrelated', 'session-live'), [session.ref])
  await f.log(join(f.home, 'backups', 'sessions', 'other', 'snapshot'), [backup.ref])
  const result = await f.store.removeSelected('session-a', [session.id, backup.id, free.id], { guard: ALLOW })
  assert.equal(result.removed, 1)
  assert.equal(result.retained, 2)
  assert.deepEqual(result.failed, [])
  for (const item of [session, backup, keep]) assert.equal(await exists(item.path), true)
  assert.equal(await exists(free.path), false)
}))

test('observed usage, a late observer and a missing guard cannot be bypassed by manual upload selection', () => fixture(async f => {
  const used = await f.upload('used upload')
  const keep = await f.upload('not selected')
  await f.queue('session-a', [used, keep])
  const root = join(f.home, 'attachments', 'v1')
  const backend = { root,
    imageHostPath: ref => join(root, 'objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7)),
    fileHostPath: ref => join(root, 'files', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7), ref.name),
  }
  const guard = observeAttachmentUse({ get: name => name === 'attachments' ? backend : name === 'webServer' ? { port: undefined } : undefined }, f.home)
  backend.imageHostPath(used.ref)
  const pinned = await f.store.removeSelected('session-a', [used.id], { guard })
  assert.equal(pinned.removed, 0)
  assert.equal(pinned.retained, 1)
  assert.equal(pinned.deferred, 1)
  const late = await f.store.removeSelected('session-a', [used.id], { guard: { blocked: () => true, early: false } })
  assert.equal(late.restartRequired, 1)
  assert.equal(late.retained, 1)
  const absent = await f.store.removeSelected('session-a', [used.id])
  assert.equal(absent.removed, 0)
  assert.equal(absent.retained, 1)
  assert.equal(await exists(used.path), true)
  assert.equal(await exists(keep.path), true)
}))

test('upload manual selection rechecks guard immediately before unlinking and protects stale reference scans', () => fixture(async f => {
  const a = await f.upload('final pin check')
  const keep = await f.upload('not selected')
  await f.queue('session-a', [a, keep])
  let checks = 0
  const result = await f.store.removeSelected('session-a', [a.id], { guard: { blocked: () => ++checks > 1 } })
  assert.equal(checks, 2)
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.equal(result.deferred, 1)
  await f.log(join(f.home, 'backups', 'sessions', 'corrupt', 'snapshot'), [])
  const corrupt = join(f.home, 'backups', 'sessions', 'corrupt', 'snapshot', 'session.v4.jsonl')
  await writeFile(corrupt, '{broken}\n')
  const refused = await f.store.removeSelected('session-a', [a.id], { guard: ALLOW })
  assert.equal(refused.removed, 0)
  assert.equal(refused.retained, 1)
  assert.deepEqual(refused.failed.map(issue => issue.id), [a.id])
  assert.equal(await exists(a.path), true)
}))

test('manual upload selections retain changed or symlinked families and clear missing registrations without removal claims', () => fixture(async f => {
  const changed = await f.upload('original upload')
  const symbolic = await f.upload('symlink upload')
  const missing = await f.upload('missing upload')
  const keep = await f.upload('not selected')
  await f.queue('session-a', [changed, symbolic, missing, keep])
  await writeFile(changed.path, 'changed upload!')
  const target = join(f.home, 'foreign-upload')
  await writeFile(target, symbolic.data, { mode: 0o600 })
  await f.remove(symbolic.path)
  await symlink(target, symbolic.path)
  await f.remove(missing.path)
  const result = await f.store.removeSelected('session-a', [changed.id, symbolic.id, missing.id], { guard: ALLOW })
  assert.equal(result.removed, 0)
  assert.equal(result.bytes, 0)
  assert.equal(result.missing, 1)
  assert.equal(result.retained, 2)
  assert.deepEqual(new Set(result.failed.map(issue => issue.id)), new Set([changed.id, symbolic.id]))
  assert.equal(await readFile(target, 'utf8'), symbolic.data)
  const entries = (await parse(uploadLedger(f.home, 'session-a'))).entries
  assert.deepEqual(new Set(entries.map(entry => `${entry.kind}:${entry.sha256}`)), new Set([changed.id, symbolic.id, keep.id]))
}))

test('selected upload removal serializes with concurrent capture and retains the new registration', () => fixture(async f => {
  const a = await f.upload('selected upload')
  const keep = await f.upload('not selected upload')
  const added = await f.upload('new concurrent capture')
  await f.queue('session-a', [a, keep])
  const source = join(f.home, 'capture-input')
  await f.log(source, [added.ref])
  const second = new AttachmentCleanupStore(f.home)
  const [result] = await Promise.all([
    f.store.removeSelected('session-a', [a.id], { guard: ALLOW }),
    second.capture('session-a', source),
  ])
  assert.equal(result.removed, 1)
  assert.deepEqual(new Set((await f.store.files('session-a')).map(item => item.id)), new Set([keep.id, added.id]))
  assert.equal(await exists(added.path), true)
}))

test('prepareLive refusal retains and reports only selected upload candidates', () => fixture(async f => {
  const a = await f.upload('selected upload')
  const b = await f.upload('another selected upload')
  const keep = await f.upload('not selected upload')
  await f.queue('session-a', [a, b, keep])
  const before = await readFile(uploadLedger(f.home, 'session-a'), 'utf8')
  let prepared = 0
  const result = await f.store.removeSelected('session-a', [a.id, b.id], {
    guard: ALLOW,
    prepareLive: async () => { prepared += 1; throw Object.assign(new Error('Live session could not be flushed'), { code: 'ATTACHMENTS_LIVE_UNAVAILABLE' }) },
  })
  assert.equal(prepared, 1)
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 2)
  assert.deepEqual(new Set(result.failed.map(issue => issue.id)), new Set([a.id, b.id]))
  assert.ok(result.failed.every(issue => issue.code === 'ATTACHMENTS_LIVE_UNAVAILABLE'))
  assert.equal(await readFile(uploadLedger(f.home, 'session-a'), 'utf8'), before)
  for (const item of [a, b, keep]) assert.equal(await exists(item.path), true)
}))

test('final live-state refusal retains only the selected upload without dropping other registrations', () => fixture(async f => {
  const a = await f.upload('selected live change')
  const keep = await f.upload('not selected upload')
  await f.queue('session-a', [a, keep])
  let checked = 0
  const result = await f.store.removeSelected('session-a', [a.id], {
    guard: ALLOW,
    prepareLive: async () => () => { checked += 1; throw new Error('Live state changed before unlink') },
  })
  assert.equal(checked, 1)
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.deepEqual(result.failed.map(issue => issue.id), [a.id])
  assert.equal(await exists(a.path), true)
  assert.equal(await exists(keep.path), true)
  assert.equal((await f.store.pending())[0].count, 2)
}))

test('unsafe unselected objects neither block selected removal nor count as retained selections', () => fixture(async f => {
  const a = await f.artifacts.save('session-a', 'selected.txt', 'selected')
  const keep = await f.artifacts.save('session-a', 'changed-keep.txt', 'before')
  await writeFile(keep.path, 'changed but unselected')
  const artifactResult = await f.artifacts.removeSelected('session-a', [a.id])
  assert.equal(artifactResult.removed, 1)
  assert.equal(artifactResult.retained, 0)
  assert.deepEqual(artifactResult.failed, [])
  assert.equal(await readFile(keep.path, 'utf8'), 'changed but unselected')
  const u = await f.upload('selected upload')
  const unselected = await f.upload('unselected upload')
  await f.queue('session-u', [u, unselected])
  await writeFile(unselected.path, 'changed unselected upload')
  const uploadResult = await f.store.removeSelected('session-u', [u.id], { guard: ALLOW })
  assert.equal(uploadResult.removed, 1)
  assert.equal(uploadResult.retained, 0)
  assert.deepEqual(uploadResult.failed, [])
  assert.equal(await readFile(unselected.path, 'utf8'), 'changed unselected upload')
  assert.equal((await f.store.pending())[0].count, 1)
}))

test('missing artifact object directories clear only selected stale registrations', () => fixture(async f => {
  const a = await f.artifacts.save('session-a', 'selected.txt', 'selected')
  const b = await f.artifacts.save('session-a', 'keep.txt', 'keep')
  await f.remove(join(f.home, 'session-artifacts', 'objects', 'session-a'), { recursive: true })
  const result = await f.artifacts.removeSelected('session-a', [a.id])
  assert.equal(result.removed, 0)
  assert.equal(result.missing, 1)
  assert.equal(result.retained, 0)
  const ledger = await parse(artifactLedger(f.home, 'session-a'))
  assert.equal(ledger.pending, false)
  assert.deepEqual(ledger.entries.map(entry => entry.id), [b.id])
}))

test('invalid and duplicate selections fail before touching either store; empty selections are no-ops', () => fixture(async f => {
  const artifact = await f.artifacts.save('session-a', 'keep.txt', 'keep')
  const upload = await f.upload('keep uploaded image')
  await f.queue('session-a', [upload])
  for (const ids of [null, 'all', ['../outside'], [artifact.id, artifact.id]]) await assert.rejects(f.artifacts.removeSelected('session-a', ids))
  for (const ids of [null, 'all', ['image:../outside'], [upload.id, upload.id]]) await assert.rejects(f.store.removeSelected('session-a', ids, { guard: ALLOW }))
  assert.equal((await f.artifacts.removeSelected('session-a', [])).removed, 0)
  assert.equal((await f.store.removeSelected('session-a', [], { guard: ALLOW })).removed, 0)
  assert.equal(await exists(artifact.path), true)
  assert.equal(await exists(upload.path), true)
}))
