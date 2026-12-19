/** Selected removal exercises real private stores without a running DSH profile. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore, observeAttachmentUse } from '../attachments.js'
import { fixtureTrashItem } from './fixtures/trash.mjs'
import { recordingTrashItem } from './fixtures/fake-trash.mjs'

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
  try { await run({ home, owned, remove, log, upload, artifacts: new SessionArtifactStore(home) }) }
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
  const result = await f.artifacts.removeSelected('session-a', [a.id], { trashItem: fixtureTrashItem })
  assert.deepEqual(result, { removed: 1, bytes: a.bytes, retained: 0, missing: 0, failed: [] })
  const ledger = await parse(artifactLedger(f.home, 'session-a'))
  assert.equal(ledger.pending, false)
  assert.deepEqual(ledger.entries.map(entry => entry.id), [b.id])
  assert.equal(await exists(a.path), false)
  assert.equal(await readFile(b.path, 'utf8'), 'second')
  assert.equal(await readFile(other.path, 'utf8'), 'other')
  const c = await f.artifacts.save('session-a', 'later.txt', 'later')
  const all = await f.artifacts.removeSelected('session-a', [b.id, c.id], { trashItem: fixtureTrashItem })
  assert.equal(all.removed, 2)
  assert.equal(all.retained, 0)
  assert.equal(await exists(artifactLedger(f.home, 'session-a')), false, 'Removing the last registered object also removes its empty ledger')
  await f.artifacts.save('session-a', 'after-all.txt', 'still usable')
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
  const result = await f.artifacts.removeSelected('session-a', [changed.id, symbolic.id, hard.id, good.id], { trashItem: fixtureTrashItem })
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
  const result = await f.artifacts.removeSelected('session-a', [missing.id], { trashItem: fixtureTrashItem })
  assert.deepEqual(result, { removed: 0, bytes: 0, retained: 0, missing: 1, failed: [] })
  assert.deepEqual((await parse(artifactLedger(f.home, 'session-a'))).entries.map(entry => entry.id), [keep.id])
}))

test('selected artifact removal serializes with concurrent saves across store instances', () => fixture(async f => {
  const a = await f.artifacts.save('session-a', 'selected.txt', 'selected')
  const b = await f.artifacts.save('session-a', 'keep.txt', 'keep')
  const second = new SessionArtifactStore(f.home)
  const [result, added] = await Promise.all([
    f.artifacts.removeSelected('session-a', [a.id], { trashItem: fixtureTrashItem }),
    second.save('session-a', 'concurrent.txt', 'new registration'),
  ])
  assert.equal(result.removed, 1)
  assert.deepEqual(new Set((await f.artifacts.files('session-a')).map(entry => entry.id)), new Set([b.id, added.id]))
  assert.equal(await readFile(added.path, 'utf8'), 'new registration')
}))










test('missing artifact object directories clear only selected stale registrations', () => fixture(async f => {
  const a = await f.artifacts.save('session-a', 'selected.txt', 'selected')
  const b = await f.artifacts.save('session-a', 'keep.txt', 'keep')
  await f.remove(join(f.home, 'session-artifacts', 'objects', 'session-a'), { recursive: true })
  const result = await f.artifacts.removeSelected('session-a', [a.id], { trashItem: fixtureTrashItem })
  assert.equal(result.removed, 0)
  assert.equal(result.missing, 1)
  assert.equal(result.retained, 0)
  const ledger = await parse(artifactLedger(f.home, 'session-a'))
  assert.equal(ledger.pending, false)
  assert.deepEqual(ledger.entries.map(entry => entry.id), [b.id])
}))

test('artifact removal without a Trash adapter retains the original and reports why', () => fixture(async f => {
  const saved = await f.artifacts.save('session-a', 'keep.txt', 'keep me')
  const result = await f.artifacts.removeSelected('session-a', [saved.id])
  assert.equal(result.removed, 0)
  assert.equal(result.bytes, 0)
  assert.equal(result.retained, 1)
  assert.equal(result.failed.length, 1)
  assert.match(result.failed[0].reason, /Trash adapter/)
  assert.equal(await readFile(saved.path, 'utf8'), 'keep me')
  assert.deepEqual((await parse(artifactLedger(f.home, 'session-a'))).entries.map(entry => entry.id), [saved.id])
}))

test('artifact removal hands the verified original to the configured Trash adapter', () => fixture(async f => {
  const saved = await f.artifacts.save('session-a', 'trash.txt', 'send to Trash')
  const { calls, trashItem } = recordingTrashItem()
  const result = await f.artifacts.removeSelected('session-a', [saved.id], { trashItem })
  assert.equal(result.removed, 1)
  assert.equal(result.bytes, saved.bytes)
  assert.equal(result.retained, 0)
  assert.deepEqual(result.failed, [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, saved.path)
  assert.equal(typeof calls[0].expected?.ino, 'bigint')
  assert.equal(await exists(saved.path), false)
  await assert.rejects(parse(artifactLedger(f.home, 'session-a')), { code: 'ENOENT' })
}))
