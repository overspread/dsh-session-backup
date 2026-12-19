/** Outer restore rollback uses only identity-checked temporary files and logs. */
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { createBackup, restoreBackup } from '../index.js'

const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, 'dsh-generated-restore-admission-')))
  const identity = await lstat(root)
  const owned = async path => {
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    assert.equal(await realpath(root), root)
    const current = await lstat(root)
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    return target
  }
  try {
    const home = join(root, 'home')
    const cwd = join(root, 'workspace')
    const id = 'session-generated-owner'
    const source = join(home, 'sessions', 'project', id)
    const path = join(cwd, 'report.txt')
    await mkdir(source, { recursive: true, mode: 0o700 })
    await mkdir(cwd, { mode: 0o700 })
    await writeFile(path, 'restored generated contents', { mode: 0o600 })
    const header = { type: 'session', id, cwd, version: 4 }
    const presented = { type: 'deliverables/presented', data: { files: [{ path }] } }
    await writeFile(join(source, 'session.v4.jsonl'), [header, presented].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 })
    const backup = await createBackup({}, id, { home })
    await unlink(await owned(path))
    await rm(await owned(source), { recursive: true })
    await run({ root, home, cwd, id, source, path, backup })
  } finally {
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith('dsh-generated-restore-admission-'))
    await owned(join(root, 'cleanup-anchor'))
    await rm(root, { recursive: true, force: true })
  }
}

for (const referenced of [false, true]) {
  test(`outer generated rollback ${referenced ? 'retains a new persisted input reference' : 'removes an unreferenced file'} after a failed checkpoint`, () => fixture(async f => {
    const peerId = 'session-generated-consumer'
    const peerDirectory = join(f.home, 'sessions', 'project', peerId)
    const peerLog = join(peerDirectory, 'session.v4.jsonl')
    const peerHeader = { type: 'session', id: peerId, cwd: f.cwd, version: 4 }
    const persistence = {
      list: async () => await exists(peerLog) ? [{ header: peerHeader }] : [],
      open: async id => {
        assert.equal(id, peerId)
        const [header, ...events] = (await readFile(peerLog, 'utf8')).trim().split('\n').map(JSON.parse)
        return { header, read: async (offset, count) => ({ events: events.slice(offset, offset + count) }), close: async () => {} }
      },
    }
    const ctx = { get: key => key === 'sessionPersistence' ? persistence : undefined }
    let reached = false
    let failure
    try {
      await restoreBackup(f.backup.path, { home: f.home, ctx, operation: { checkpoint: async stage => {
        if (stage !== 'restore-log-created') return
        reached = true
        assert.equal(await readFile(f.path, 'utf8'), 'restored generated contents')
        if (referenced) {
          await mkdir(peerDirectory, { recursive: true, mode: 0o700 })
          const input = { type: 'user/message', data: { content: [{ type: 'text', text: `Inspect @"${f.path}"` }] } }
          await writeFile(peerLog, [peerHeader, input].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 })
        }
        throw new Error('fixture outer restore checkpoint failed')
      } } })
    } catch (error) { failure = error }
    assert.equal(reached, true)
    assert.ok(failure)
    assert.equal(await exists(f.source), false)
    assert.equal(await exists(f.backup.path), true)
    assert.equal(await exists(f.path), referenced, 'rollback must preserve a file newly adopted by another Session')
    if (referenced) {
      assert.ok(failure instanceof AggregateError)
      assert.ok(failure.errors.some(error => /retained|protected/i.test(error.message)))
      assert.equal(await readFile(f.path, 'utf8'), 'restored generated contents')
      assert.equal(await exists(peerLog), true)
    } else assert.match(failure.message, /fixture outer restore checkpoint failed/)
  }))
}

test('restore rollback retains the reserved directory when SessionStore still reports that id as live', () => fixture(async f => {
  const destination = f.source
  const sessions = { get: id => id === f.id ? { id } : undefined }
  const ctx = { get: key => key === 'sessions' ? sessions : undefined }
  let failure
  try {
    await restoreBackup(f.backup.path, { home: f.home, ctx, operation: { checkpoint: stage => {
      if (stage === 'restore-log-created') throw new Error('fixture restore checkpoint failed')
    } } })
  } catch (error) { failure = error }
  assert.ok(failure instanceof AggregateError)
  assert.ok(failure.errors.some(error => /retained for inspection|published or its storage changed|live or cannot be verified/.test(error?.message ?? '')))
  assert.equal(await exists(destination), true)
  assert.equal(await exists(f.backup.path), true)
}))

test('restore rollback retains the reserved directory when the sessions service cannot query ids', () => fixture(async f => {
  const destination = f.source
  const ctx = { get: key => key === 'sessions' ? {} : undefined }
  let failure
  try {
    await restoreBackup(f.backup.path, { home: f.home, ctx, operation: { checkpoint: stage => {
      if (stage === 'restore-log-created') throw new Error('fixture restore checkpoint failed')
    } } })
  } catch (error) { failure = error }
  assert.ok(failure instanceof AggregateError)
  assert.ok(failure.errors.some(error => /retained for inspection|published or its storage changed|live or cannot be verified/.test(error?.message ?? '')))
  assert.equal(await exists(destination), true)
  assert.equal(await exists(f.backup.path), true)
}))

test('restore rollback removes an empty reserved directory when no live services exist', () => fixture(async f => {
  const destination = f.source
  const ctx = { get: () => undefined }
  let failure
  try {
    await restoreBackup(f.backup.path, { home: f.home, ctx, operation: { checkpoint: stage => {
      if (stage === 'restore-log-created') throw new Error('fixture restore checkpoint failed')
    } } })
  } catch (error) { failure = error }
  assert.ok([failure?.message, ...(failure?.errors ?? []).map(error => error?.message)].some(message => /fixture restore checkpoint failed/.test(message ?? '')))
  assert.equal(await exists(destination), false, 'an unpublished, empty restore directory is rolled back')
  assert.equal(await exists(f.backup.path), true)
}))

test('restore rollback remembers a committed session/event even after session/disposed', () => fixture(async f => {
  const destination = f.source
  const listeners = new Map()
  const sessions = { get: () => undefined }
  const ctx = {
    get: key => key === 'sessions' ? sessions : undefined,
    on: (event, listener) => {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
  }
  const acceptedText = 'new input accepted while restore was being published'
  let failure
  try {
    await restoreBackup(f.backup.path, { home: f.home, ctx, operation: { checkpoint: async stage => {
      if (stage !== 'restore-log-created') return
      const session = { id: f.id }
      const event = { type: 'user/message', seq: 0, data: { content: [{ type: 'text', text: acceptedText }] } }
      await writeFile(join(destination, 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', id: f.id, version: 4 })}\n${JSON.stringify(event)}\n`, { mode: 0o600 })
      listeners.get('session/event')(session, event)
      listeners.get('session/disposed')(session)
      throw new Error('fixture restore checkpoint failed after accepted input')
    } } })
  } catch (error) { failure = error }
  assert.ok(failure instanceof AggregateError)
  assert.ok(failure.errors.some(error => /published or its storage changed/.test(error?.message ?? '')))
  assert.equal(await exists(destination), true)
  assert.match(await readFile(join(destination, 'session.v4.jsonl'), 'utf8'), new RegExp(acceptedText))
  assert.equal(await exists(f.backup.path), true)
  assert.equal(listeners.size, 0, 'restore disposes every admission observer in finally')
}))
