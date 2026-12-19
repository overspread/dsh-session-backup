/** All stores, session logs, and permission changes stay inside owned tmp fixtures. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsPromises, { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import test from 'node:test'
import { SessionArtifactStore } from '../artifacts.js'
import { createBackup, removeBackup, restoreBackup } from '../index.js'
import { fixtureTrashItem } from './fixtures/trash.mjs'

const sid = 'session-fixture'
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const ledgerPath = home => join(home, 'session-artifacts', 'registry', `${sid}.json`)

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'dsh-artifact-recovery-safety-'))
  const identity = await lstat(root)
  const verifyOwned = async target => {
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith('dsh-artifact-recovery-safety-'))
    assert.equal(await realpath(root), root)
    const current = await lstat(root)
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    return target
  }
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const source = join(home, 'sessions', 'project', sid)
  try {
    await mkdir(source, { recursive: true, mode: 0o700 })
    await mkdir(workspace, { mode: 0o700 })
    await writeFile(join(source, 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', id: sid, cwd: workspace, version: 4 })}\n`, { mode: 0o600 })
    await run({ root, home, source, verifyOwned, store: new SessionArtifactStore(home) })
  } finally {
    const registry = dirname(ledgerPath(home))
    if (await exists(registry)) await chmod(await verifyOwned(registry), 0o700)
    await verifyOwned(join(root, 'cleanup-anchor'))
    await rm(root, { recursive: true, force: true })
  }
}

test('real registry EACCES after original unlink retains a complete backup that restores its stale registration', {
  skip: process.platform === 'win32' || typeof process.getuid !== 'function' || process.getuid() === 0,
}, () => fixture(async f => {
  const saved = await f.store.save(sid, 'recover.txt', 'artifact body')
  const previous = JSON.parse(await readFile(ledgerPath(f.home), 'utf8'))
  const backup = await createBackup({}, sid, { home: f.home })
  await rm(await f.verifyOwned(f.source), { recursive: true })
  const persistence = { stat: async () => undefined, list: async () => [], open: async () => { throw new Error('No live fixture sessions') } }
  const ctx = { get: key => key === 'sessionPersistence' ? persistence : undefined }
  let trashCalls = 0
  const registry = dirname(ledgerPath(f.home))
  await chmod(await f.verifyOwned(registry), 0o500)
  try {
    await assert.rejects(removeBackup(backup.path, {
      home: f.home, ctx, deletionScope: 'generated',
      trashItem: fixtureTrashItem,
      trashBackup: async () => { trashCalls += 1; throw new Error('Unexpected Trash invocation') },
    }), error => {
      assert.equal(error.code, 'session-backup/cleanup-incomplete')
      assert.equal(error.details.backupRetained, true)
      assert.equal(error.details.cleanup.removed, 1, JSON.stringify(error.details.cleanup))
      assert.equal(error.details.cleanup.bytes, saved.bytes)
      assert.ok(error.details.cleanup.failed.some(issue => issue.code === 'EACCES'))
      return true
    })
  } finally { await chmod(await f.verifyOwned(registry), 0o700) }
  assert.equal(await exists(saved.path), false)
  assert.deepEqual(JSON.parse(await readFile(ledgerPath(f.home), 'utf8')), previous)
  assert.equal(await exists(backup.path), true)
  const restored = await restoreBackup(backup.path, { home: f.home })
  assert.deepEqual(restored.artifactFiles, { restored: 1, existing: 0 })
  assert.equal(restored.backupConsumed, true)
  assert.equal(await readFile(saved.path, 'utf8'), 'artifact body')
  assert.equal(await exists(f.source), true)
  assert.equal(await exists(backup.path), false)
  const current = JSON.parse(await readFile(ledgerPath(f.home), 'utf8'))
  assert.deepEqual(current.entries.map(entry => entry.id), [saved.id])
  assert.notDeepEqual(current.entries[0].stat, previous.entries[0].stat)
  assert.equal(trashCalls, 0)
}))


test('a persisted input reference added after rebuilding an artifact prevents outer restore rollback from deleting it', () => fixture(async f => {
  const saved = await f.store.save(sid, 'recover.txt', 'newly referenced artifact')
  const backup = await createBackup({}, sid, { home: f.home })
  await unlink(saved.path)
  await rm(await f.verifyOwned(f.source), { recursive: true })
  const peerId = 'session-new-consumer'
  const peerDirectory = join(f.home, 'sessions', 'project', peerId)
  const peerLog = join(peerDirectory, 'session.v4.jsonl')
  const peerHeader = { type: 'session', id: peerId, cwd: join(f.root, 'workspace'), version: 4 }
  const persistence = {
    config: { root: join(f.home, 'sessions') },
    list: async () => await exists(peerLog) ? [{ header: peerHeader, revision: 1 }] : [],
    open: async id => {
      assert.equal(id, peerId)
      const [header, ...events] = (await readFile(peerLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
      return { header, read: async (offset, count) => ({ events: events.slice(offset, offset + count) }), close: async () => {} }
    },
  }
  const ctx = { get: key => key === 'sessionPersistence' ? persistence : undefined }
  let published
  let failure
  try {
    await restoreBackup(backup.path, {
      home: f.home, ctx,
      operation: { checkpoint: async stage => {
        if (stage !== 'restore-log-created') return
        assert.equal(await readFile(saved.path, 'utf8'), 'newly referenced artifact')
        published = JSON.parse(await readFile(ledgerPath(f.home), 'utf8'))
        await mkdir(peerDirectory, { recursive: true, mode: 0o700 })
        const input = { type: 'user/message', data: { content: [{ type: 'file', path: saved.path, name: basename(saved.path) }] } }
        await writeFile(peerLog, [peerHeader, input].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 })
        throw new Error('fixture session restore fails after another session references the rebuilt artifact')
      } },
    })
  } catch (error) { failure = error }
  assert.ok(published, 'the checkpoint ran after artifact publication')
  assert.ok(failure, 'the outer restore reports its failure')
  assert.equal(await exists(saved.path), true, 'a persisted input reference must prevent rollback unlink')
  assert.equal(await readFile(saved.path, 'utf8'), 'newly referenced artifact')
  assert.deepEqual(JSON.parse(await readFile(ledgerPath(f.home), 'utf8')), published, 'refusal precedes reverting the published ledger')
  assert.ok(failure instanceof AggregateError)
  assert.ok(failure.errors.some(error => /input|reference|retained/i.test(error.message)))
  assert.equal(await exists(f.source), false)
  assert.equal(await exists(peerLog), true)
  assert.equal(await exists(backup.path), true)
}))

test('removeSelected validates checkReferences and preflight performs no final guards or deletion', () => fixture(async f => {
  const saved = await f.store.save(sid, 'keep.txt', 'keep')
  const previous = await readFile(ledgerPath(f.home), 'utf8')
  for (const checkReferences of [null, true, 1, 'guard', {}]) {
    await assert.rejects(f.store.removeSelected(sid, [saved.id], { checkReferences }), { code: 'ARTIFACTS_INVALID' })
  }
  const result = await f.store.removeSelected(sid, [saved.id], {
    preflight: true,
    checkReferences: () => assert.fail('preflight must not enter final deletion guards'),
    verifyBackup: () => assert.fail('preflight must not enter final deletion guards'),
  })
  assert.equal(result.ready, 1)
  assert.equal(result.removed, 0)
  assert.deepEqual(result.failed, [])
  assert.equal(await readFile(saved.path, 'utf8'), 'keep')
  assert.equal(await readFile(ledgerPath(f.home), 'utf8'), previous)
}))

for (const code of ['ARTIFACTS_CONFLICT', 'ENOENT']) {
  test(`a final reference guard reporting ${code} retains the object and its ledger entry`, () => fixture(async f => {
    const saved = await f.store.save(sid, 'keep.txt', 'keep')
    const previous = await readFile(ledgerPath(f.home), 'utf8')
    const original = fsPromises.lstat
    let pathChecks = 0
    let referenced = false
    fsPromises.lstat = async (path, ...args) => {
      const info = await original(path, ...args)
      if (path === saved.path && ++pathChecks === 2) referenced = true
      return info
    }
    syncBuiltinESMExports()
    let checks = 0
    let result
    try {
      result = await f.store.removeSelected(sid, [saved.id], {
        trashItem: fixtureTrashItem,
        checkReferences: () => {
          checks += 1
          assert.equal(referenced, true, 'reference guard follows the final asynchronous object check')
          throw Object.assign(new Error('fixture newly published reference'), { code })
        },
      })
    } finally { fsPromises.lstat = original; syncBuiltinESMExports() }
    assert.equal(checks, 1)
    assert.equal(result.removed, 0)
    assert.equal(result.retained, 1)
    assert.match(result.failed[0].reason, /fixture newly published reference/)
    assert.equal(await readFile(saved.path, 'utf8'), 'keep')
    assert.equal(await readFile(ledgerPath(f.home), 'utf8'), previous)
  }))
}

test('reference/backup guards, final identity proof, and Trash handoff share one synchronous segment', () => fixture(async f => {
  const saved = await f.store.save(sid, 'remove.txt', 'remove')
  const events = []
  const trashItem = async path => {
    if (path === saved.path) {
      assert.deepEqual(events, ['references', 'backup'])
      events.push('trash')
    }
    await fixtureTrashItem(path)
  }
  let result
  result = await f.store.removeSelected(sid, [saved.id], {
    trashItem,
    checkReferences: () => {
      events.push('references')
      queueMicrotask(() => events.push('later admission'))
    },
    verifyBackup: () => events.push('backup'),
  })
  assert.deepEqual(events, ['references', 'backup', 'trash', 'later admission'])
  assert.equal(result.removed, 1)
  assert.deepEqual(result.failed, [])
  assert.equal(await exists(saved.path), false)
}))

test('a synchronous guard changing the object is detected by the final identity proof', () => fixture(async f => {
  const saved = await f.store.save(sid, 'changed.txt', 'before')
  const previous = await readFile(ledgerPath(f.home), 'utf8')
  const result = await f.store.removeSelected(sid, [saved.id], {
    checkReferences: () => fs.writeFileSync(saved.path, 'changed by guard'),
  })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.match(result.failed[0].reason, /changed before removal/)
  assert.equal(await readFile(saved.path, 'utf8'), 'changed by guard')
  assert.equal(await readFile(ledgerPath(f.home), 'utf8'), previous)
}))
