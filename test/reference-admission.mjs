/** Reference changes use only owned temporary logs; no Host, user files, or Trash. */
import assert from 'node:assert/strict'
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import test from 'node:test'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore } from '../attachments.js'
import { createCleanupFileService } from '../index.js'
import { fixtureTrashItem } from './fixtures/trash.mjs'

const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, 'dsh-reference-admission-')))
  const identity = await lstat(root)
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  const paths = { home, sessionsRoot: join(home, 'sessions'), backupRoot: join(home, 'backups', 'sessions'), trashItem: fixtureTrashItem }
  const records = new Map()
  const live = []
  const persistence = {
    list: async () => [...records.values()].map(record => ({ header: record.header, revision: String(record.events.length) })),
    open: async id => {
      const record = records.get(id)
      assert.ok(record)
      return { header: record.header, read: async (offset, count) => ({ events: record.events.slice(offset, offset + count) }), close: async () => {} }
    },
  }
  const sessions = { list: () => [...live], flush: async () => true }
  const services = { sessionPersistence: persistence, sessions }
  // No ctx.on is available: persisted references must be protected without it.
  const ctx = { get: key => services[key] }
  const own = async target => {
    assert.equal(await realpath(root), root)
    const current = await lstat(root)
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    return target
  }
  try {
    await mkdir(home, { mode: 0o700 })
    await mkdir(cwd, { mode: 0o700 })
    const artifacts = new SessionArtifactStore(home)
    const saved = await artifacts.save('session-owner', 'shared.txt', 'fixture source')
    const service = createCleanupFileService(ctx, paths, artifacts, new AttachmentCleanupStore(home, paths))
    const addSession = async (id = 'session-reader') => {
      const header = { id, version: 4, cwd, isSeeded: false, createdAt: 1 }
      const path = join(paths.sessionsRoot, 'project', id, 'session.v4.jsonl')
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, `${JSON.stringify({ type: 'session', ...header })}\n`, { mode: 0o600 })
      const record = { header, path, events: [], seq: 0 }
      records.set(id, record)
      return record
    }
    const appendReference = async record => {
      const event = { type: 'user/message', seq: record.seq, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: saved.path }] }, surfaceOp: 'append' }
      record.events.push(event)
      record.seq += 1
      await appendFile(record.path, `${JSON.stringify(event)}\n`)
    }
    const remove = async change => {
      const plan = await service.previewRemoval({ scope: 'selected', items: [{ sessionId: 'session-owner', source: 'artifacts', id: saved.id }] })
      const original = artifacts.removeSelected.bind(artifacts)
      let changed = false
      artifacts.removeSelected = async (...args) => {
        // The protection ticket has been prepared; model an asynchronous store
        // wait before its real identity/hash verification and final unlink.
        await new Promise(resolve => setImmediate(resolve))
        if (change && !changed) { changed = true; await change() }
        return await original(...args)
      }
      const result = await service.remove({ token: plan.token, confirmed: true })
      artifacts.removeSelected = original
      return result
    }
    await run({ root, home, paths, own, saved, artifacts, service, records, live, services, sessions, addSession, appendReference, remove })
  } finally {
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith('dsh-reference-admission-'))
    await own(join(root, 'cleanup-anchor'))
    await rm(root, { recursive: true, force: true })
  }
}

for (const kind of ['new-persisted-session', 'unloaded-session-append', 'load-append-flush-unload']) {
  test(`${kind} invalidates the frozen deletion ticket even when the final live list is empty`, () => fixture(async f => {
    const reader = kind === 'new-persisted-session' ? undefined : await f.addSession()
    const result = await f.remove(async () => {
      const target = reader ?? await f.addSession()
      if (kind === 'load-append-flush-unload') f.live.push(target)
      await f.appendReference(target)
      if (kind === 'load-append-flush-unload') f.live.pop()
      assert.deepEqual(f.live, [])
      assert.equal(await exists(f.saved.path), true)
    })
    assert.equal(result.removed, 0, JSON.stringify(result))
    assert.equal(result.retained, 1)
    assert.match(result.failed[0]?.reason ?? '', /references changed/i)
    assert.equal(await readFile(f.saved.path, 'utf8'), 'fixture source')
  }))
}

test('an originally live session advancing its seq still invalidates the ticket', () => fixture(async f => {
  const reader = await f.addSession()
  f.live.push(reader)
  const result = await f.remove(() => f.appendReference(reader))
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.match(result.failed[0]?.reason ?? '', /references changed/i)
  assert.equal(await exists(f.saved.path), true)
}))

test('creating then removing a previously absent session tree still invalidates the ticket', () => fixture(async f => {
  const result = await f.remove(async () => {
    const reader = await f.addSession()
    await f.appendReference(reader)
    f.records.delete(reader.header.id)
    await rm(await f.own(f.paths.sessionsRoot), { recursive: true })
    assert.equal(await exists(f.paths.sessionsRoot), false)
  })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.match(result.failed[0]?.reason ?? '', /references changed/i)
  assert.equal(await exists(f.saved.path), true)
}))

test('replacing a persisted log with the same bytes invalidates its identity proof', () => fixture(async f => {
  const reader = await f.addSession()
  const result = await f.remove(async () => {
    const bytes = await readFile(reader.path)
    await rm(await f.own(reader.path))
    await writeFile(reader.path, bytes, { mode: 0o600 })
  })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.match(result.failed[0]?.reason ?? '', /references changed/i)
  assert.equal(await exists(f.saved.path), true)
}))

test('replacing the persistence provider keeps the source', () => fixture(async f => {
  const result = await f.remove(() => { f.services.sessionPersistence = { ...f.services.sessionPersistence } })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.match(result.failed[0]?.reason ?? '', /storage changed/i)
  assert.equal(await exists(f.saved.path), true)
}))

test('an unchanged empty reference corpus permits the normal removal', () => fixture(async f => {
  const result = await f.remove()
  assert.equal(result.removed, 1)
  assert.equal(result.retained, 0)
  assert.deepEqual(result.failed, [])
  assert.equal(await exists(f.saved.path), false)
}))

test('the initial durability flush completes before the persisted proof is captured', () => fixture(async f => {
  const reader = await f.addSession()
  const event = { type: 'turn/start', seq: 0, data: { turn: 1 } }
  reader.events.push(event)
  reader.seq = 1
  f.live.push(reader)
  let flushed = false
  f.sessions.flush = async () => {
    if (!flushed) { await appendFile(reader.path, `${JSON.stringify(event)}\n`); flushed = true }
    return true
  }
  const result = await f.remove()
  assert.equal(flushed, true)
  assert.equal(result.removed, 1)
  assert.equal(result.retained, 0)
  assert.deepEqual(result.failed, [])
  assert.equal(await exists(f.saved.path), false)
}))

test('a pre-existing unloaded input reference is retained without becoming a deletion failure', () => fixture(async f => {
  await f.appendReference(await f.addSession())
  const result = await f.remove()
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.deepEqual(result.failed, [])
  assert.equal(result.retainedDetails[0].code, 'user-input-reference')
  assert.equal(await exists(f.saved.path), true)
}))
