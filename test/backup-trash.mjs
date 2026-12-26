/** Native-Trash contracts exercised only through private fixture moves, never OS Trash. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, chmod, cp, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { apply, removeBackup } from '../index.js'
import { AttachmentCleanupStore } from '../attachments.js'
import { SessionArtifactStore } from '../artifacts.js'
import { OperationStore } from '../operations.js'
import { fixtureTrash, fixtureTrashItem } from './fixtures/trash.mjs'

const PREFIX = 'dsh-backup-trash-'
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const jsonl = values => values.map(JSON.stringify).join('\n') + '\n'
const presented = path => ({ type: 'deliverables/presented', data: { files: [{ path }] } })
const batchItem = (backup, deletionScope = 'all') => ({ path: backup.path, deletionScope, operationId: `op-${randomUUID()}` })
const execute = promisify(execFile)

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith(PREFIX))
  const identity = await lstat(root)
  const verifyRoot = async () => {
    assert.equal(await realpath(root), root)
    const current = await lstat(root)
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    assert.equal(current.isSymbolicLink(), false)
    return root
  }
  const owned = async path => {
    await verifyRoot()
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `Fixture-only mutation: ${target}`)
    let ancestor = dirname(target)
    while (!(await exists(ancestor))) ancestor = dirname(ancestor)
    assert.equal(await realpath(ancestor), ancestor, 'Fixture mutations never follow a redirected parent')
    return target
  }
  const remove = async path => rm(await owned(path), { recursive: true, force: true })
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  await mkdir(home, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  const paths = { home, backupRoot: join(home, 'backups', 'sessions'), sessionsRoot: join(home, 'sessions'), storagesRoot: join(home, 'storages') }
  const records = new Map()
  const live = new Map()
  const sessionEntries = new WeakMap()
  const services = new Map()
  const routes = new Map()
  const effects = []
  const state = { trash: fixtureTrash, trashCalls: [], originalTrash: [], cacheCalls: [] }
  const add = async (events = []) => {
    const id = `session-${randomUUID()}`
    const header = { type: 'session', id, cwd: workspace, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }
    const dir = join(paths.sessionsRoot, 'fixture-project', id)
    const log = join(dir, 'session.v4.jsonl')
    await mkdir(await owned(dir), { recursive: true, mode: 0o700 })
    await writeFile(await owned(log), jsonl([header, ...events]), { mode: 0o600 })
    const record = { id, header, dir, log, revision: 1 }
    records.set(id, record)
    live.set(id, { id, seq: 0 })
    return record
  }
  const primary = await add()
  const append = async (event, record = primary) => {
    await appendFile(await owned(record.log), jsonl([event]))
    record.revision++
  }
  const replaceEvents = async (events, record = primary) => {
    await writeFile(await owned(record.log), jsonl([record.header, ...events]), { mode: 0o600 })
    record.revision++
  }
  services.set('sessionPersistence', {
    config: { root: paths.sessionsRoot },
    async list() {
      const rows = []
      for (const record of records.values()) if (await exists(record.log)) rows.push({ header: record.header, revision: record.revision })
      return rows
    },
    async stat(id) {
      const record = records.get(id)
      return record && await exists(record.log) ? { header: record.header, revision: record.revision } : undefined
    },
    async open(id) {
      const record = records.get(id)
      assert.ok(record, 'Persistence opens only fixture sessions')
      return {
        header: record.header,
        async read(offset, length) {
          const events = (await readFile(record.log, 'utf8')).trim().split('\n').map(JSON.parse).slice(1)
          return { events: events.slice(offset, offset + length) }
        },
        close: async () => {},
      }
    },
    async remove(id) { assert.ok(records.has(id)); await remove(records.get(id).dir) },
  })
  services.set('sessions', {
    get: id => live.get(id), list: () => [...live.values()],
    async flush(session) { assert.ok(records.has(session.id)); return true },
    store: { get(id) {
      const session = live.get(id)
      if (session === undefined) return undefined
      if (!sessionEntries.has(session)) sessionEntries.set(session, {
        session, announcement: 'complete', appending: false, detachRequested: false,
        detach() { this.detachRequested = true; live.delete(id) },
      })
      return sessionEntries.get(session)
    } },
  })
  const sessionAgents = new Map()
  services.set('agents', { get(id) {
    const session = live.get(id)
    if (session !== undefined && sessionAgents.get(id)?.session !== session) sessionAgents.set(id, {
      session, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, runMaintenance: run => run(),
    })
    return sessionAgents.get(id)
  } })
  services.set('sessionQuery', { readTitle: async () => ({ title: 'Trash contract fixture' }) })
  services.set('spillStore', { async removeSession(id) { assert.ok(records.has(id)); state.cacheCalls.push(['spill', id]) } })
  services.set('sessionProjectionCache', { async invalidate(id) { assert.ok(records.has(id)); state.cacheCalls.push(['projection', id]) } })
  const attachmentRoot = join(home, 'attachments', 'v1')
  services.set('attachments', {
    root: attachmentRoot,
    imageHostPath: ref => join(attachmentRoot, 'objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7)),
    fileHostPath: ref => join(attachmentRoot, 'files', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7), ref.name),
  })
  services.set('webServer', { port: undefined })
  const ctx = {
    get: key => services.get(key), provide: (key, value) => services.set(key, value),
    logger: { warn() {}, error() {} }, waterfall: async () => [], parallel: async () => {}, emit() {},
    effect(fn) { effects.push(fn()) },
    connection: { fetch: { register(route) {
      assert.equal(routes.has(route.path), false)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    } } },
  }
  const trashBackup = async (target, options) => {
    await owned(target)
    assert.equal(options.home, home)
    assert.equal(options.backupRoot, paths.backupRoot)
    state.trashCalls.push(target)
    return state.trash(target, options)
  }
  const trashItem = async (path, options = {}) => {
    await owned(path)
    const info = await lstat(path, { bigint: true })
    if (options.expected && (String(info.dev) !== String(options.expected.dev) || String(info.ino) !== String(options.expected.ino))) {
      throw Object.assign(new Error('The file changed before moving to Trash'), { code: 'session-backup/trash-failed' })
    }
    const trashPath = join(home, '.fixture-originals', randomUUID())
    await mkdir(await owned(dirname(trashPath)), { recursive: true })
    await rename(path, trashPath)
    state.originalTrash.push({ path, trashPath })
    return { trashPath }
  }
  apply(ctx, { home, cleanupOnDelete: true, cleanupAttachmentsOnDelete: true }, { trashBackup, trashItem })
  const request = async (action, body) => {
    const path = `/api/session.backup.${action}`
    const method = body === undefined ? 'GET' : 'POST'
    const route = routes.get(path)
    assert.ok(route, `Actual apply route registered: ${path}`)
    const response = await route.fetch(new Request(`http://fixture.invalid${path}`, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, body: await response.json() }
  }
  const success = async (action, body) => {
    const result = await request(action, body)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  const file = async (name, data) => {
    const path = join(workspace, name)
    await writeFile(await owned(path), data, { mode: 0o600 })
    return path
  }
  const bundle = async (record = primary) => {
    const data = `fixture bytes ${randomUUID()}`
    const output = await file(`output-${randomUUID()}.txt`, data)
    const artifact = await services.get('sessionArtifacts').save(record.id, 'registered.txt', data)
    const sha256 = createHash('sha256').update(data).digest('hex')
    const ref = { attachmentId: `sha256:${sha256}`, bytes: Buffer.byteLength(data), mediaType: 'image/png', width: 1, height: 1 }
    const upload = join(attachmentRoot, 'objects', sha256.slice(0, 2), sha256)
    const original = await file(`user-original-${randomUUID()}.txt`, data)
    await mkdir(await owned(dirname(upload)), { recursive: true, mode: 0o700 })
    await writeFile(await owned(upload), data, { mode: 0o600 })
    await append(presented(output), record)
    await append({ type: 'user/message', data: { content: [ref, { type: 'file', path: original, name: basename(original) }] } }, record)
    return { record, data, output, artifact, upload, original, ref }
  }
  const artifacts = new SessionArtifactStore(home)
  const uploads = new AttachmentCleanupStore(home, paths)
  try {
    await run({
      ...primary, root, home, workspace, paths, ctx, state, services, owned, remove,
      add, append, replaceEvents, file, bundle, request, success, trashBackup, artifacts, uploads,
      backup: async (record = primary) => (await success('create', { sessionId: record.id, beforeDelete: false })).backup,
      drop: async (record = primary) => { await remove(record.dir); live.delete(record.id) },
    })
  } finally {
    for (const dispose of effects.reverse()) await dispose?.()
    await rm(await verifyRoot(), { recursive: true, force: true })
  }
}

async function assertSources(item, removed = false) {
  for (const path of [item.output, item.artifact.path, item.upload]) {
    assert.equal(await exists(path), !removed, `Original source state: ${path}`)
    if (!removed) assert.equal(await readFile(path, 'utf8'), item.data)
  }
  assert.equal(await readFile(item.original, 'utf8'), item.data, 'The user-owned upload original is always retained')
}

async function assertTrashPayload(trashPath, manifest) {
  assert.equal((await lstat(trashPath)).isDirectory(), true)
  assert.equal((await lstat(trashPath)).isSymbolicLink(), false)
  assert.equal(JSON.parse(await readFile(join(trashPath, 'backup.json'), 'utf8')).sessionId, manifest.sessionId)
  for (const key of ['generatedFiles', 'artifactFiles', 'attachmentFiles']) {
    for (const entry of manifest[key].entries) assert.equal(await exists(join(trashPath, entry.payload)), true, 'Recycled payload remains available after source cleanup')
  }
}

function assertIncomplete(error, backup, deletionScope) {
  assert.equal(error.code, 'session-backup/cleanup-incomplete', JSON.stringify(error))
  assert.equal(error.details.backupRetained, true)
  assert.equal(error.details.path, backup.path)
  assert.equal(error.details.deletionScope, deletionScope)
  assert.equal(typeof error.details.reason, 'string')
  assert.ok(error.details.reason.length > 0)
  assert.equal(error.details.trashed, undefined)
  assert.equal(error.details.removedAt, undefined)
  return error.details
}



test('exported removeBackup uses the injected Trash mover and session scope retains originals', () => fixture(async f => {
  const item = await f.bundle()
  const backup = await f.backup()
  const removed = await removeBackup(backup.path, { ...f.paths, ctx: f.ctx, trashBackup: f.trashBackup })
  assert.equal(removed.trashed, true)
  assert.equal(removed.deletionScope, 'session')
  assert.equal(await exists(removed.trashPath), true)
  assert.equal(await exists(backup.path), false)
  await assertSources(item)
  assert.deepEqual(f.state.trashCalls, [backup.path])
}))


for (const moved of [false, true]) {
}

for (const mode of ['refused', 'moved-then-threw', 'not-moved', 'wrong-identity', 'invalid-result']) {
}

test('a valid completed receipt reconciles a failed post-Trash checkpoint without moving twice', () => fixture(async f => {
  const backup = await f.backup()
  const request = batchItem(backup, 'session')
  const checkpoint = OperationStore.prototype.checkpoint
  OperationStore.prototype.checkpoint = async function (id, stage, evidence) {
    if (stage === 'remove-backup-complete') throw new Error('Fixture completion checkpoint unavailable')
    return checkpoint.call(this, id, stage, evidence)
  }
  let first
  try { first = await f.request('remove', request) }
  finally { OperationStore.prototype.checkpoint = checkpoint }

  assert.equal(first.status, 200, JSON.stringify(first.body))
  assert.equal(first.body.removed.trashed, true)
  assert.equal(first.body.removed.path, backup.path)
  assert.equal(isAbsolute(first.body.removed.trashPath), true)
  assert.equal(await exists(backup.path), false)
  assert.deepEqual(f.state.trashCalls, [backup.path])

  const checked = await f.success('operation-check', { operationId: request.operationId })
  assert.equal(checked.operation.status, 'completed')
  assert.deepEqual(checked.operation.receipt, {
    path: backup.path, trashed: true, trashPath: first.body.removed.trashPath,
  })
  assert.equal(checked.assessment.status, 'completed')

  const replay = await f.request('remove', request)
  assert.equal(replay.status, 200, JSON.stringify(replay.body))
  assert.equal(replay.body.removed.trashPath, first.body.removed.trashPath)
  assert.deepEqual(f.state.trashCalls, [backup.path], 'A completed operation reuses its stored result without another Trash move')
}))

for (const mode of ['missing-result', 'contradictory-path', 'backup-retained', 'invalid-trash-path']) {
  test(`${mode} completed Trash result stays unverified and requires confirmation after path recreation`, () => fixture(async f => {
    const backup = await f.backup()
    const request = batchItem(backup, 'session')
    const checkpoint = OperationStore.prototype.checkpoint
    const complete = OperationStore.prototype.complete
    OperationStore.prototype.checkpoint = async function (id, stage, evidence) {
      if (stage === 'remove-backup-complete') throw new Error('Fixture completion checkpoint unavailable')
      return checkpoint.call(this, id, stage, evidence)
    }
    OperationStore.prototype.complete = async function (id, result) {
      let altered = result
      if (mode === 'missing-result') altered = undefined
      else if (mode === 'contradictory-path') altered = { ...result, path: `${backup.path}-other` }
      else if (mode === 'backup-retained') altered = { ...result, backupRetained: true }
      else if (mode === 'invalid-trash-path') altered = { ...result, trashPath: 'fixture-relative-trash-path' }
      return complete.call(this, id, altered)
    }
    let removed
    try { removed = await f.request('remove', request) }
    finally {
      OperationStore.prototype.checkpoint = checkpoint
      OperationStore.prototype.complete = complete
    }

    assert.equal(removed.status, 200, JSON.stringify(removed.body))
    assert.equal(removed.body.removed.trashed, true)
    assert.equal(await exists(backup.path), false)
    assert.deepEqual(f.state.trashCalls, [backup.path])

    let checked = await f.success('operation-check', { operationId: request.operationId })
    assert.equal(checked.operation.status, 'completed')
    assert.equal(checked.operation.receipt, undefined)
    assert.equal(checked.assessment.status, 'unverified')

    await mkdir(await f.owned(backup.path), { recursive: true, mode: 0o700 })
    checked = await f.success('operation-check', { operationId: request.operationId })
    assert.equal(checked.assessment.status, 'confirmation-required')

    const replay = await f.request('remove', request)
    assert.ok(replay.status >= 400, JSON.stringify(replay.body))
    assert.deepEqual(f.state.trashCalls, [backup.path], 'An existing original path requires a new confirmed operation, never an automatic Trash replay')
    assert.equal(await exists(backup.path), true)
  }))
}




for (const reverse of [false, true]) {
  test(`cross-session batch ${reverse ? 'reverse' : 'forward'} keeps input references after the referring backup moves`, () => fixture(async f => {
    const output = await f.file('cross-session-input.txt', 'shared input across selected groups')
    await f.append(presented(output))
    const other = await f.add([{ type: 'user/message', data: { content: [{ type: 'file', path: output, name: basename(output) }] } }])
    const outputBackup = await f.backup()
    const inputBackup = await f.backup(other)
    await f.drop()
    await f.drop(other)
    const items = [batchItem(inputBackup, 'session'), batchItem(outputBackup, 'generated')]
    if (reverse) items.reverse()
    const result = await f.success('remove-batch', { items })
    assert.equal(result.items.find(item => item.path === inputBackup.path).success, true)
    assertIncomplete(result.items.find(item => item.path === outputBackup.path).error, outputBackup, 'generated')
    assert.equal(await exists(outputBackup.path), true)
    assert.equal(await readFile(output, 'utf8'), 'shared input across selected groups')
    const cleanup = result.items.find(item => item.path === outputBackup.path).error.details.cleanup
    assert.equal(cleanup.removed, 0)
    assert.deepEqual(cleanup.failed, [])
    assert.ok(cleanup.retainedDetails.some(item => item.path === output && item.code === 'user-input-reference'))
  }))
}

for (const reverse of [false, true]) {
}

for (const reverse of [false, true]) {
}

for (const mode of ['single', 'batch']) {
  const perform = (f, item) => f.request(mode === 'single' ? 'remove' : 'remove-batch', mode === 'single' ? item : { items: [item] })
  const failed = (response, backup, scope) => {
    if (mode === 'single') {
      assert.equal(response.status, 409, JSON.stringify(response.body))
      return assertIncomplete(response.body.error, backup, scope)
    }
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.items[0].success, false)
    assert.equal(response.body.items[0].result?.trashed, undefined)
    assert.equal(response.body.items[0].result?.removedAt, undefined)
    return assertIncomplete(response.body.items[0].error, backup, scope)
  }

  for (const deletionScope of ['session', 'generated', 'attachments', 'all']) {
    test(`${mode} ${deletionScope} scope reaches Trash only after its selected cleanup completes`, () => fixture(async f => {
      const item = await f.bundle()
      const backup = await f.backup()
      const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
      await f.drop()
      f.state.trash = async (target, options) => {
        assert.equal(target, backup.path)
        assert.equal(await exists(item.output), !['generated', 'all'].includes(deletionScope))
        assert.equal(await exists(item.artifact.path), !['generated', 'all'].includes(deletionScope))
        assert.equal(await exists(item.upload), !['attachments', 'all'].includes(deletionScope))
        assert.equal(await readFile(item.original, 'utf8'), item.data)
        await assertTrashPayload(target, manifest)
        return fixtureTrash(target, options)
      }
      const response = await perform(f, batchItem(backup, deletionScope))
      assert.equal(response.status, 200, JSON.stringify(response.body))
      const removed = mode === 'single' ? response.body.removed : response.body.items[0].result
      if (mode === 'batch') assert.equal(response.body.items[0].success, true)
      assert.equal(removed.trashed, true)
      if (deletionScope === 'session') {
        assert.equal(removed.cleanup, undefined)
        assert.equal(removed.attachments, undefined)
        await assertSources(item)
      }
      assert.deepEqual(f.state.trashCalls, [backup.path])
    }))
  }

  for (const condition of ['changed generated source', 'changed registered source', 'changed upload', 'corrupt generated payload', 'corrupt registered payload', 'corrupt upload payload', 'corrupt manifest', 'unknown Host state']) {
  }

  for (const deletionScope of ['generated', 'attachments']) {
    test(`${mode} ${deletionScope} preflight checks every selected source before deleting the first`, () => fixture(async f => {
      const first = await f.bundle()
      const second = await f.bundle()
      const backup = await f.backup()
      const changed = deletionScope === 'generated' ? second.output : second.upload
      await writeFile(await f.owned(changed), 'changed last selected source', { mode: 0o600 })
      await f.drop()
      failed(await perform(f, batchItem(backup, deletionScope)), backup, deletionScope)
      await assertSources(first)
      for (const path of [second.output, second.artifact.path, second.upload]) assert.equal(await exists(path), true)
      assert.equal(await exists(backup.path), true)
      assert.deepEqual(f.state.trashCalls, [])
    }))

    test(`${mode} ${deletionScope} preflight catches unwritable source parents before deleting any category`, () => fixture(async f => {
      const item = await f.bundle()
      const backup = await f.backup()
      await f.drop()
      const parent = dirname(deletionScope === 'generated' ? item.output : item.upload)
      const originalMode = (await lstat(parent)).mode & 0o777
      await chmod(await f.owned(parent), 0o500)
      try {
        failed(await perform(f, batchItem(backup)), backup, 'all')
        await assertSources(item)
        assert.equal(await exists(backup.path), true)
        assert.deepEqual(f.state.trashCalls, [])
      } finally { await chmod(await f.owned(parent), originalMode) }
    }))

    test(`${mode} ${deletionScope} cleanup ignores corruption in an unselected category`, () => fixture(async f => {
      const item = await f.bundle()
      const backup = await f.backup()
      const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
      const key = deletionScope === 'generated' ? 'attachmentFiles' : 'generatedFiles'
      await writeFile(await f.owned(join(backup.path, manifest[key].entries[0].payload)), 'corrupt unselected payload')
      await f.drop()
      const response = await perform(f, batchItem(backup, deletionScope))
      assert.equal(response.status, 200, JSON.stringify(response.body))
      const removed = mode === 'single' ? response.body.removed : response.body.items[0].result
      if (mode === 'batch') assert.equal(response.body.items[0].success, true)
      assert.equal(removed.trashed, true)
      assert.equal(await exists(item.output), deletionScope !== 'generated')
      assert.equal(await exists(item.artifact.path), deletionScope !== 'generated')
      assert.equal(await exists(item.upload), deletionScope !== 'attachments')
      assert.equal(await readFile(item.original, 'utf8'), item.data)
    }))

    test(`${mode} ${deletionScope} shared references keep the selected backup`, () => fixture(async f => {
      const item = await f.bundle()
      const backup = await f.backup()
      const other = await f.add(deletionScope === 'generated' ? [presented(item.output)]
        : [{ type: 'user/message', data: { content: [item.ref] } }])
      const otherLog = await readFile(other.log, 'utf8')
      await f.drop()
      failed(await perform(f, batchItem(backup, deletionScope)), backup, deletionScope)
      await assertSources(item)
      assert.equal(await exists(backup.path), true)
      assert.equal(await readFile(other.log, 'utf8'), otherLog)
      assert.deepEqual(f.state.trashCalls, [])
    }))
  }

  for (const reference of ['generated', 'attachments']) {
  }

  test(`${mode} all-scope attachment observer protection is checked before generated cleanup`, () => fixture(async f => {
    const item = await f.bundle()
    const backup = await f.backup()
    await f.drop()
    // This public attachment service call creates a live-use pin through the
    // observer installed by apply; no external listener or real upload is used.
    f.services.get('attachments').imageHostPath(item.ref)
    failed(await perform(f, batchItem(backup)), backup, 'all')
    await assertSources(item)
    assert.equal(await exists(backup.path), true)
    assert.deepEqual(f.state.trashCalls, [])
  }))

  test(`${mode} a replaced backup directory never reaches Trash with the preflight authorization`, () => fixture(async f => {
    const item = await f.bundle()
    const backup = await f.backup()
    const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
    await f.drop()
    const remove = AttachmentCleanupStore.prototype.removeSelected
    const retained = join(f.root, 'externally-retained-original')
    let replaced = false
    AttachmentCleanupStore.prototype.removeSelected = async function (sessionId, ids, options) {
      const result = await remove.call(this, sessionId, ids, options)
      if (sessionId === f.id && result.removed > 0 && !replaced) {
        replaced = true
        await rename(await f.owned(backup.path), await f.owned(retained))
        await cp(retained, await f.owned(backup.path), { recursive: true, errorOnExist: true, force: false })
      }
      return result
    }
    let response
    try { response = await perform(f, batchItem(backup)) }
    finally { AttachmentCleanupStore.prototype.removeSelected = remove }
    assert.equal(replaced, true, 'Replace the directory after actual cleanup and before Trash')
    if (mode === 'single') assert.ok(response.status >= 400, JSON.stringify(response.body))
    else assert.equal(response.body.items[0].success, false)
    assert.deepEqual(f.state.trashCalls, [], 'A new directory identity cannot inherit preflight authorization')
    await assertTrashPayload(backup.path, manifest)
    await assertTrashPayload(retained, manifest)
    assert.equal(await readFile(item.original, 'utf8'), item.data)
  }))

  test(`${mode} a Trash refusal leaves an intact backup that can restore already cleaned sources`, () => fixture(async f => {
    const item = await f.bundle()
    const backup = await f.backup()
    const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
    const log = await readFile(f.log, 'utf8')
    await f.drop()
    f.state.trash = async target => {
      await assertSources(item, true)
      await assertTrashPayload(target, manifest)
      throw new Error('Fixture Trash refused after cleanup')
    }
    const request = batchItem(backup)
    const response = await perform(f, request)
    if (mode === 'single') assert.ok(response.status >= 400, JSON.stringify(response.body))
    else assert.equal(response.body.items[0].success, false)
    assert.equal(await exists(backup.path), true)
    await assertTrashPayload(backup.path, manifest)
    await assertSources(item, true)
    const replay = await perform(f, request)
    if (mode === 'single') assert.ok(replay.status >= 400, JSON.stringify(replay.body))
    else assert.equal(replay.body.items[0].success, false)
    assert.deepEqual(f.state.trashCalls, [backup.path])
    f.state.trash = fixtureTrash
    const { restored } = await f.success('restore', { path: backup.path })
    assert.equal(restored.backupConsumed, true)
    assert.equal(await readFile(f.log, 'utf8'), log)
    await assertSources(item)
    assert.equal((await f.artifacts.files(f.id))[0].id, item.artifact.id)
  }))


  test(`${mode} an unknown retained count never authorizes cleanup or Trash`, () => fixture(async f => {
    const item = await f.bundle()
    const backup = await f.backup()
    await f.drop()
    const remove = AttachmentCleanupStore.prototype.removeSelected
    AttachmentCleanupStore.prototype.removeSelected = async function (sessionId, ids, options) {
      if (sessionId === f.id) return { removed: 0, bytes: 0, retained: null, deferred: 0, failed: [] }
      return remove.call(this, sessionId, ids, options)
    }
    let details
    try { details = failed(await perform(f, batchItem(backup)), backup, 'all') }
    finally { AttachmentCleanupStore.prototype.removeSelected = remove }
    assert.equal(details.attachments.retained, null)
    await assertSources(item)
    assert.equal(await exists(backup.path), true)
    assert.deepEqual(f.state.trashCalls, [])
  }))

  test(`${mode} partial cleanup reports exactly the removed source count and bytes while keeping its backup`, () => fixture(async f => {
    const item = await f.bundle()
    const backup = await f.backup()
    await f.drop()
    const remove = SessionArtifactStore.prototype.removeSelected
    SessionArtifactStore.prototype.removeSelected = async function (sessionId, ids, options) {
      const result = await remove.call(this, sessionId, ids, options)
      if (sessionId === f.id && result.removed > 0) return {
        ...result, failed: [...result.failed, { id: sessionId, reason: 'Fixture post-unlink durability failure' }],
      }
      return result
    }
    let details
    try { details = failed(await perform(f, batchItem(backup)), backup, 'all') }
    finally { SessionArtifactStore.prototype.removeSelected = remove }
    const removed = (await Promise.all([item.output, item.artifact.path].map(exists))).filter(value => !value).length
    assert.ok(removed >= 1, 'The fixture records a real source unlink before reporting failure')
    assert.equal(details.cleanup.removed, removed)
    assert.equal(details.cleanup.bytes, removed * Buffer.byteLength(item.data))
    assert.ok(details.cleanup.failed.some(issue => /post-unlink durability failure/.test(issue.reason)))
    assert.equal(await exists(backup.path), true)
    assert.deepEqual(f.state.trashCalls, [])
    const { restored } = await f.success('restore', { path: backup.path })
    assert.equal(restored.backupConsumed, true)
    await assertSources(item)
  }))
}

for (const mode of ['single', 'batch']) {
  test(`${mode} completed operation receipt never recycles twice and refuses a replacement original path`, () => fixture(async f => {
    const backup = await f.backup()
    const item = batchItem(backup, 'session')
    const perform = () => f.request(mode === 'single' ? 'remove' : 'remove-batch', mode === 'single' ? item : { items: [item] })
    const value = response => mode === 'single' ? response.body.removed : response.body.items[0].result
    const first = await perform()
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.equal(value(first).trashed, true)
    const replay = await perform()
    assert.equal(replay.status, 200, JSON.stringify(replay.body))
    assert.equal(value(replay).trashPath, value(first).trashPath)
    assert.deepEqual(f.state.trashCalls, [backup.path])
    await mkdir(await f.owned(backup.path), { recursive: true, mode: 0o700 })
    const replacement = join(backup.path, 'replacement.txt')
    await writeFile(await f.owned(replacement), 'new original-path identity', { mode: 0o600 })
    const refused = await perform()
    if (mode === 'single') assert.ok(refused.status >= 400)
    else { assert.equal(refused.status, 200); assert.equal(refused.body.items[0].success, false) }
    assert.deepEqual(f.state.trashCalls, [backup.path])
    assert.equal(await readFile(replacement, 'utf8'), 'new original-path identity')
    assert.equal(await exists(value(first).trashPath), true)
  }))
}

test('shared originals are reported before confirmation, then kept while exclusive originals move to Trash', () => fixture(async f => {
  const shared = await f.bundle()
  const exclusive = await f.bundle()
  const backup = await f.backup()
  await f.drop()
  const other = await f.add()
  await f.append(presented(shared.output), other)
  await f.append({ type: 'user/message', data: { content: [shared.ref] } }, other)
  const request = { path: backup.path, deletionScope: 'all' }
  const first = await f.request('remove', request)
  assert.ok(first.status >= 400, JSON.stringify(first.body))
  const details = first.body.error.details
  assert.equal(details.sharedConfirmationRequired, true)
  assert.equal(details.backupRetained, true)
  assert.equal(Array.isArray(details.sharedRetained), true)
  assert.ok(details.sharedRetained.some(item => item.path === shared.output || item.id?.startsWith('generated:')))
  assert.ok(details.sharedRetained.some(item => item.id === `image:${shared.ref.attachmentId.slice(7)}`))
  assert.deepEqual(f.state.originalTrash, [])
  assert.deepEqual(f.state.trashCalls, [])
  assert.equal(await readFile(shared.output, 'utf8'), shared.data)
  assert.equal(await readFile(shared.upload, 'utf8'), shared.data)
  assert.equal(await readFile(shared.original, 'utf8'), shared.data)
  await assertSources(exclusive)
  assert.equal(await exists(backup.path), true)
  const response = await f.success('remove', { ...request, confirmShared: true })
  assert.equal(response.removed.trashed, true)
  assert.ok(response.removed.sharedRetained.length > 0)
  assert.equal(await readFile(shared.output, 'utf8'), shared.data)
  assert.equal(await readFile(shared.upload, 'utf8'), shared.data)
  assert.equal(await exists(exclusive.output), false)
  assert.equal(await exists(exclusive.upload), false)
  assert.equal(await exists(exclusive.artifact.path), false)
  assert.equal(await readFile(shared.original, 'utf8'), shared.data)
  assert.equal(await exists(shared.artifact.path), false)
  assert.deepEqual(new Set(f.state.originalTrash.map(item => item.path)), new Set([shared.artifact.path, exclusive.output, exclusive.upload, exclusive.artifact.path]))
  assert.equal(await exists(backup.path), false)
}))

test('successful restore moves its fixture backup to Trash', () => fixture(async f => {
  const item = await f.bundle()
  const backup = await f.backup()
  const log = await readFile(f.log, 'utf8')
  await f.drop()
  const { restored } = await f.success('restore', { path: backup.path })
  assert.equal(restored.backupConsumed, true)
  assert.equal(restored.backupTrashed, true)
  assert.equal(await exists(backup.path), false)
  assert.equal(await exists(dirname(backup.path)), false)
  assert.equal(await exists(join(f.home, '.fixture-trash')), true)
  assert.equal(await exists(restored.backupTrashPath), true)
  assert.equal(await readFile(f.log, 'utf8'), log)
  assert.deepEqual(f.state.trashCalls, [backup.path])
  await assertSources(item)
}))

test('batch shared preflight blocks every selected backup before any file or backup moves', () => fixture(async f => {
  const shared = await f.bundle()
  const primaryBackup = await f.backup()
  const second = await f.add()
  const secondItem = await f.bundle(second)
  const secondBackup = await f.backup(second)
  const reference = await f.add()
  await f.append(presented(shared.output), reference)
  await f.append({ type: 'user/message', data: { content: [shared.ref] } }, reference)
  await f.drop()
  await f.drop(second)
  const items = [
    { path: primaryBackup.path, deletionScope: 'all', operationId: `op-${randomUUID()}` },
    { path: secondBackup.path, deletionScope: 'all', operationId: `op-${randomUUID()}` },
  ]
  const response = await f.request('remove-batch', { items })
  const failed = response.body.items.filter(item => item.success === false)
  assert.ok(failed.some(item => item.error?.details?.sharedConfirmationRequired === true), JSON.stringify(response.body))
  assert.deepEqual(f.state.originalTrash, [], 'No original file moves before the complete batch is confirmed')
  assert.deepEqual(f.state.trashCalls, [], 'No backup moves before the complete batch is confirmed')
  assert.equal(await exists(primaryBackup.path), true)
  assert.equal(await exists(secondBackup.path), true)
  await assertSources(shared)
  await assertSources(secondItem)
}))

test('unsupported platform fails before filesystem or native Trash access, while an explicit adapter remains available', async () => {
  const source = [
    "import assert from 'node:assert/strict'",
    `import { assertBackupTrashSupported, trashBackupDirectory } from ${JSON.stringify(new URL('../backup-trash.js', import.meta.url).href)}`,
    "Object.defineProperty(process, 'platform', { value: 'linux' })",
    "assert.throws(() => assertBackupTrashSupported(), { code: 'session-backup/trash-unavailable' })",
    "await assert.rejects(trashBackupDirectory('/nonexistent-native-trash-must-not-run'), { code: 'session-backup/trash-unavailable' })",
    "assert.doesNotThrow(() => assertBackupTrashSupported({ trashBackup: async () => { throw new Error('capability check must not call the adapter') } }))",
    "assert.throws(() => assertBackupTrashSupported({ trashBackup: null }), { code: 'session-backup/trash-failed' })",
    "process.stdout.write('unsupported-platform-protected')",
  ].join('\n')
  const result = await execute(process.execPath, ['--input-type=module', '--eval', source], { timeout: 10000 })
  assert.equal(result.stdout, 'unsupported-platform-protected')
  assert.equal(result.stderr, '')
})
