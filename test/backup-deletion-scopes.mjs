/** Backup-removal scope regressions. Every filesystem effect stays in a verified mkdtemp fixture. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply, removeBackup } from '../index.js'
import { fixtureTrash, fixtureTrashItem } from './fixtures/trash.mjs'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore } from '../attachments.js'
import { validateAttachmentPayload } from '../attachment-payload.js'
import { OperationStore } from '../operations.js'

const PREFIX = 'dsh-backup-deletion-scopes-'
const API = '/api/session.backup'
const line = value => `${JSON.stringify(value)}\n`
const presented = path => ({ type: 'deliverables/presented', data: { files: [{ path }] } })
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const scopes = ['session', 'generated', 'attachments', 'all']
const cleansGenerated = scope => scope === 'generated' || scope === 'all'
const cleansUploads = scope => scope === 'attachments' || scope === 'all'
const both = { cleanupOnDelete: true, cleanupAttachmentsOnDelete: true }
const batchItem = (backup, deletionScope) => ({ path: backup.path, deletionScope, operationId: `op-${randomUUID()}` })

async function fixture(run, flags = {}) {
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
    assert.equal(await realpath(ancestor), ancestor, 'Fixture mutations must not follow redirected parents')
    return target
  }
  const remove = async (path, options = {}) => rm(await owned(path), options)
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  await mkdir(home, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  const paths = { home, sessionsRoot: join(home, 'sessions'), backupRoot: join(home, 'backups', 'sessions'), storagesRoot: join(home, 'storages') }
  const records = new Map()
  const live = new Map()
  const sessionEntries = new WeakMap()
  const services = new Map()
  const routes = new Map()
  const effects = []
  const calls = []
  const add = async (events = []) => {
    const id = `session-${randomUUID()}`
    const header = { type: 'session', id, cwd: workspace, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }
    const dir = join(paths.sessionsRoot, 'fixture-project', id)
    const log = join(dir, 'session.v4.jsonl')
    await mkdir(dir, { recursive: true })
    await writeFile(log, [header, ...events].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 })
    const record = { id, header, dir, log, revision: 1 }
    records.set(id, record)
    live.set(id, { id, seq: 0 })
    return record
  }
  const primary = await add()
  const append = async (event, record = primary) => {
    await appendFile(record.log, line(event))
    record.revision++
  }
  const persistence = {
    config: { root: paths.sessionsRoot },
    async stat(id) {
      calls.push('stat')
      const record = records.get(id)
      return record && await exists(record.log) ? { header: record.header, revision: record.revision } : undefined
    },
    async list() {
      calls.push('list')
      const result = []
      for (const record of records.values()) if (await exists(record.log)) result.push({ header: record.header, revision: record.revision })
      return result
    },
    async open(id) {
      calls.push('open')
      const record = records.get(id)
      assert.ok(record, 'Persistence opens fixture sessions only')
      return {
        header: record.header,
        async read(offset, limit) {
          const events = (await readFile(record.log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).slice(1)
          return { events: events.slice(offset, offset + limit) }
        },
        close: async () => {},
      }
    },
    async remove(id) {
      const record = records.get(id)
      assert.ok(record, 'Native deletion addresses fixture sessions only')
      calls.push('remove')
      await remove(record.dir, { recursive: true })
    },
  }
  services.set('sessionPersistence', persistence)
  services.set('sessions', {
    get: id => live.get(id), list: () => [...live.values()],
    async flush(session) { assert.ok(records.has(session.id)); calls.push('flush'); return true },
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
  services.set('sessionQuery', { readTitle: async () => ({ title: 'Backup deletion scope fixture' }) })
  const attachmentRoot = join(home, 'attachments', 'v1')
  services.set('attachments', {
    root: attachmentRoot,
    imageHostPath: ref => join(attachmentRoot, 'objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7)),
    fileHostPath: ref => join(attachmentRoot, 'files', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7), ref.name),
    async saveImage(ref) { return ref }, async saveFile(ref) { return ref },
  })
  services.set('webServer', { port: undefined })
  services.set('schedule', { async catalog() { calls.push('schedule'); return [] }, async edit() { assert.fail() } })
  const entry = { id: `backup-scope-fixture-${randomUUID()}`, config: { home, ...flags } }
  services.set('configEditor', { async edit(target, update) { assert.equal(target, entry); entry.config = update(structuredClone(entry.config)) } })
  const ctx = {
    fiber: { entry }, get: key => services.get(key), provide: (key, value) => services.set(key, value),
    logger: { warn() {}, error() {} }, waterfall: async () => [], parallel: async () => {}, emit() {},
    effect(fn) { effects.push(fn()) },
    connection: { fetch: { register(route) {
      assert.equal(routes.has(route.path), false)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    } } },
  }
  const remount = () => {
    for (const dispose of effects.splice(0)) dispose?.()
    apply(ctx, entry.config, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
  }
  remount()
  const request = async (action, body, method = 'POST') => {
    const path = `${API}.${action}`
    const route = routes.get(path)
    assert.ok(route, `Actual apply() route registered: ${path}`)
    assert.ok(route.methods.includes(method))
    const response = await route.fetch(new Request(`http://fixture.invalid${path}`, {
      method, ...(method === 'GET' ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) }),
    }))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.match(response.headers.get('content-type'), /^application\/json/)
    return { status: response.status, body: await response.json() }
  }
  const success = async (action, body, method) => {
    const result = await request(action, body, method)
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  const file = async (name, data) => {
    const path = join(workspace, name)
    await writeFile(await owned(path), data, { mode: 0o600 })
    return path
  }
  const upload = async (data = 'DSH uploaded copy bytes', kind = 'file', names = ['upload.txt']) => {
    const sha256 = createHash('sha256').update(data).digest('hex')
    const ref = {
      attachmentId: `sha256:${sha256}`, bytes: Buffer.byteLength(data),
      ...(kind === 'file' ? { mediaType: 'text/plain', name: names[0] } : { mediaType: 'image/png', width: 1, height: 1 }),
    }
    const path = join(attachmentRoot, kind === 'file' ? 'file-objects' : 'objects', sha256.slice(0, 2), sha256)
    const aliases = kind === 'file' ? names.map(name => join(attachmentRoot, 'files', sha256.slice(0, 2), sha256, name)) : []
    await mkdir(dirname(path), { recursive: true })
    await writeFile(await owned(path), data, { mode: 0o600 })
    for (const alias of aliases) {
      await mkdir(dirname(alias), { recursive: true })
      await link(await owned(path), await owned(alias))
    }
    const original = await file(`user-upload-original-${kind}.txt`, data)
    return { path, aliases, original, data, ref }
  }
  const artifacts = new SessionArtifactStore(home)
  const uploads = new AttachmentCleanupStore(home, paths)
  const bundle = async () => {
    const output = await file('report.txt', 'presented source bytes')
    await append(presented(output))
    const artifact = await services.get('sessionArtifacts').save(primary.id, 'registered.txt', 'registered source bytes')
    const item = await upload()
    await append({ type: 'user/message', data: { content: [item.ref, { type: 'file', path: item.original, name: basename(item.original) }] } })
    return { output, artifact, upload: item }
  }
  const backups = async () => (await success('list', undefined, 'GET')).backups
  try {
    await run({
      ...primary, root, home, workspace, paths, records, live, ctx, calls, services,
      owned, remove, add, append, file, upload, bundle, artifacts, uploads, request, success, remount, backups,
      backup: async (options = {}) => (await success('create', { sessionId: primary.id, ...options })).backup,
      removeBackup: async (mode, path, options = {}) => mode === 'route'
        ? (await success('remove', { path, ...options })).removed
        : removeBackup(path, { ...paths, ctx, ...options, trashBackup: fixtureTrash, trashItem: fixtureTrashItem }),
      incomplete: async (mode, path, deletionScope) => {
        let details
        if (mode === 'route') {
          const response = await request('remove', { path, deletionScope })
          assertError(response, 409, 'session-backup/cleanup-incomplete')
          details = assertRetained(response.body.error, path, deletionScope)
        } else await assert.rejects(removeBackup(path, { ...paths, ctx, deletionScope, trashBackup: fixtureTrash, trashItem: fixtureTrashItem }), error => {
          details = assertRetained(error, path, deletionScope)
          return true
        })
        assert.equal(await exists(path), true)
        return details
      },
      dropSession: async (record = primary) => { await remove(record.dir, { recursive: true }); live.delete(record.id) },
    })
  } finally {
    for (const dispose of effects.splice(0)) dispose?.()
    await rm(await verifyRoot(), { recursive: true, force: true })
  }
}

async function payloads(backup, items) {
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.version, 4)
  assert.equal(manifest.sessionId, backup.sessionId)
  const generated = manifest.generatedFiles.entries.find(row => row.path === items.output)
  const registered = manifest.artifactFiles.entries.find(row => row.id === items.artifact.id)
  assert.ok(generated, 'The backup contains a verified generated-source payload')
  assert.ok(registered, 'The backup contains the original registered artifact ID')
  const paths = [join(backup.path, generated.payload), join(backup.path, registered.payload)]
  assert.equal(await readFile(paths[0], 'utf8'), 'presented source bytes')
  assert.equal(await readFile(paths[1], 'utf8'), 'registered source bytes')
  const uploadPaths = manifest.attachmentFiles.entries.map(row => join(backup.path, row.payload))
  const uploadBytes = await Promise.all(uploadPaths.map(path => readFile(path, 'utf8')))
  assert.ok(uploadBytes.includes(items.upload.data), 'The backup contains actual uploaded bytes independently of public attachment storage')
  const checked = await validateAttachmentPayload(backup.path, manifest.attachmentFiles)
  assert.equal(checked.legacy, false)
  const aliasPaths = manifest.attachmentFiles.entries.flatMap(row => row.aliases.map(alias => join(backup.path, alias.payload)))
  paths.push(...uploadPaths, ...aliasPaths)
  return { paths, manifest }
}

async function assertUpload(item, retained) {
  for (const path of [item.path, ...item.aliases]) {
    assert.equal(await exists(path), retained)
    if (retained) assert.equal(await readFile(path, 'utf8'), item.data)
  }
  assert.equal(await readFile(item.original, 'utf8'), item.data, 'The local upload original is never part of DSH-copy cleanup')
}
const assertError = (result, status, code) => {
  assert.equal(result.status, status, JSON.stringify(result.body))
  assert.equal(result.body.error.code, code)
}
const assertRetained = (error, path, deletionScope) => {
  assert.equal(error.code, 'session-backup/cleanup-incomplete', JSON.stringify(error))
  assert.equal(error.details.backupRetained, true)
  assert.equal(error.details.path, path)
  assert.equal(error.details.deletionScope, deletionScope)
  assert.equal(typeof error.details.reason, 'string')
  assert.ok(error.details.reason.length > 0)
  assert.equal(error.details.trashed, undefined)
  assert.equal(error.details.removedAt, undefined)
  return error.details
}
const retainedItem = (item, backup, scope) => {
  assert.equal(item.success, false, JSON.stringify(item))
  assert.equal(item.result?.trashed, undefined)
  assert.equal(item.result?.removedAt, undefined)
  return assertRetained(item.error, backup.path, scope)
}

for (const reverse of [false, true]) {
  test(`batch ${reverse ? 'reverse' : 'forward'} removal cleans a populated snapshot beside an empty snapshot`, () => fixture(async f => {
    const empty = await f.backup({ beforeDelete: false })
    const output = await f.file('later-output.txt', 'later generated bytes')
    await f.append(presented(output))
    const artifact = await f.services.get('sessionArtifacts').save(f.id, 'later-object.txt', 'registered bytes')
    const populated = await f.backup({ beforeDelete: false })
    await f.dropSession()
    const items = [batchItem(populated, 'generated'), batchItem(empty, 'session')]
    if (reverse) items.reverse()
    const result = await f.success('remove-batch', { items })
    assert.ok(result.items.every(item => item.success))
    assert.deepEqual(result.items.map(item => item.operationId), items.map(item => item.operationId))
    assert.equal(await exists(output), false)
    assert.equal(await exists(artifact.path), false)
    assert.equal((await f.backups()).length, 0)
    const operations = (await f.success('operations', undefined, 'GET')).operations.filter(item => items.some(request => request.operationId === item.operationId))
    assert.equal(operations.length, 2)
    assert.ok(operations.every(item => item.status === 'completed' && item.authorization.batch.length === 2))
  }))

  for (const secondScope of ['session', 'generated']) {
    test(`batch ${reverse ? 'reverse' : 'forward'} complementary snapshots preserve each ${secondScope} authorization`, () => fixture(async f => {
      const firstFile = await f.file('first.txt', 'first source')
      await f.append(presented(firstFile))
      const first = await f.backup({ beforeDelete: false })
      const secondFile = await f.file('second.txt', 'second source')
      await writeFile(await f.owned(f.log), [f.header, presented(secondFile)].map(JSON.stringify).join(String.fromCharCode(10)) + String.fromCharCode(10))
      f.records.get(f.id).revision++
      const second = await f.backup({ beforeDelete: false })
      const manifests = await Promise.all([first, second].map(item => readFile(join(item.path, 'backup.json'), 'utf8').then(JSON.parse)))
      assert.deepEqual(manifests.map(item => item.generatedFiles.entries.map(entry => entry.path)), [[firstFile], [secondFile]])
      await f.dropSession()
      const items = [batchItem(first, 'generated'), batchItem(second, secondScope)]
      if (reverse) items.reverse()
      const result = await f.success('remove-batch', { items })
      assert.ok(result.items.every(item => item.success))
      assert.equal(await exists(firstFile), false)
      assert.equal(await exists(secondFile), secondScope === 'session')
    }))
  }

  test(`batch ${reverse ? 'reverse' : 'forward'} uploads survive an empty item scope until their final reference is removed`, () => fixture(async f => {
    const empty = await f.backup({ beforeDelete: false })
    const upload = await f.upload()
    await f.append({ type: 'user/message', data: { content: [upload.ref] } })
    const populated = await f.backup({ beforeDelete: false })
    await f.dropSession()
    const items = [batchItem(populated, 'attachments'), batchItem(empty, 'session')]
    if (reverse) items.reverse()
    const result = await f.success('remove-batch', { items })
    assert.ok(result.items.every(item => item.success))
    assert.equal(result.items.reduce((sum, item) => sum + (item.result.attachments?.removed ?? 0), 0), 1)
    await assertUpload(upload, false)
  }))
}

test('batch removal keeps sources protected by an unselected backup', () => fixture(async f => {
  const output = await f.file('shared.txt', 'shared source')
  await f.append(presented(output))
  const unselected = await f.backup({ beforeDelete: false })
  await f.append({ type: 'assistant/message', data: { content: 'new revision' } })
  const selected = await f.backup({ beforeDelete: false })
  await f.dropSession()
  const result = await f.success('remove-batch', { items: [batchItem(selected, 'generated')] })
  assert.equal(retainedItem(result.items[0], selected, 'generated').cleanupSkipped.code, 'retained-backup')
  assert.equal(await exists(output), true)
  assert.equal(await exists(selected.path), true)
  assert.equal(await exists(unselected.path), true)
}))

test('batch authorization stays inside each session and each selected upload snapshot', () => fixture(async f => {
  const firstUpload = await f.upload('first upload')
  await f.append({ type: 'user/message', data: { content: [firstUpload.ref] } })
  const first = await f.backup({ beforeDelete: false })
  const secondUpload = await f.upload('second upload', 'image')
  await writeFile(await f.owned(f.log), [f.header, { type: 'user/message', data: { content: [secondUpload.ref] } }].map(JSON.stringify).join(String.fromCharCode(10)) + String.fromCharCode(10))
  f.records.get(f.id).revision++
  const second = await f.backup({ beforeDelete: false })
  const otherOutput = await f.file('other-session.txt', 'other source')
  const other = await f.add([presented(otherOutput)])
  const otherBackup = (await f.success('create', { sessionId: other.id, beforeDelete: false })).backup
  await f.dropSession()
  await f.dropSession(other)
  const items = [batchItem(first, 'attachments'), batchItem(otherBackup, 'session'), batchItem(second, 'session')]
  const result = await f.success('remove-batch', { items })
  assert.ok(result.items.every(item => item.success))
  await assertUpload(firstUpload, false)
  await assertUpload(secondUpload, true)
  assert.equal(await exists(otherOutput), true)
  const operations = (await f.success('operations', undefined, 'GET')).operations
  const otherOperation = operations.find(item => item.operationId === items[1].operationId)
  assert.deepEqual(otherOperation.authorization.batch, [items[1]])
}))

test('an unreadable selected snapshot conservatively protects all group generated sources', () => fixture(async f => {
  const output = await f.file('verified.txt', 'verified source')
  await f.append(presented(output))
  const first = await f.backup({ beforeDelete: false })
  await f.append({ type: 'assistant/message', data: { content: 'another snapshot' } })
  const second = await f.backup({ beforeDelete: false })
  await writeFile(await f.owned(join(second.path, 'backup.json')), 'invalid manifest')
  await f.dropSession()
  const result = await f.success('remove-batch', { items: [batchItem(first, 'generated'), batchItem(second, 'session')] })
  const details = retainedItem(result.items[0], first, 'generated')
  assert.ok(details.cleanup.failed.length > 0)
  assert.equal(result.items[1].success, true)
  assert.equal(await exists(first.path), true)
  assert.equal(await exists(output), true)
}))

test('batch removal continues after an attachment preflight failure without deleting any selected source', () => fixture(async f => {
  const empty = await f.backup({ beforeDelete: false })
  const output = await f.file('partial.txt', 'partial cleanup')
  await f.append(presented(output))
  const populated = await f.backup({ beforeDelete: false })
  await f.dropSession()
  const original = AttachmentCleanupStore.prototype.removeSelected
  AttachmentCleanupStore.prototype.removeSelected = async function (sessionId, ids, options) {
    if (sessionId === f.id && options?.preflight) throw new Error('Fixture attachment preflight failed')
    return original.call(this, sessionId, ids, options)
  }
  let result
  const items = [batchItem(populated, 'all'), batchItem(empty, 'session')]
  try { result = await f.success('remove-batch', { items }) }
  finally { AttachmentCleanupStore.prototype.removeSelected = original }
  const details = retainedItem(result.items[0], populated, 'all')
  assert.match(details.reason, /Fixture attachment preflight failed/)
  assert.equal(details.cleanup?.removed ?? 0, 0)
  assert.equal(await exists(output), true)
  assert.equal(await exists(populated.path), true)
  assert.equal(result.items[1].success, true)
  assert.equal(await exists(empty.path), false)
  const operations = (await f.success('operations', undefined, 'GET')).operations
  assert.equal(operations.find(item => item.operationId === items[0].operationId).status, 'failed')
  const checked = await f.success('operation-check', { operationId: items[0].operationId })
  assert.equal(checked.assessment.canRetryCaches, false)
  assert.notEqual(checked.assessment.status, 'completed')
}))

test('batch refused operations keep their surviving backup references protective', () => fixture(async f => {
  const output = await f.file('refused.txt', 'protected by refused item')
  await f.append(presented(output))
  const first = await f.backup({ beforeDelete: false })
  await f.append({ type: 'assistant/message', data: { content: 'another revision' } })
  const refused = await f.backup({ beforeDelete: false })
  await f.dropSession()
  const operationId = `op-${randomUUID()}`
  assert.equal((await f.request('remove', { path: refused.path, deletionScope: 'invalid', operationId })).status, 400)
  const result = await f.success('remove-batch', { items: [batchItem(first, 'generated'), { path: refused.path, deletionScope: 'session', operationId }] })
  assert.equal(retainedItem(result.items[0], first, 'generated').cleanupSkipped.code, 'retained-backup')
  assert.equal(result.items[1].success, false)
  assert.equal(await exists(output), true)
  assert.equal(await exists(refused.path), true)
}))

test('batch and single removal reject a conflicting operation id without reversing their locks', () => fixture(async f => {
  const output = await f.file('concurrent.txt', 'concurrent source')
  await f.append(presented(output))
  const backup = await f.backup({ beforeDelete: false })
  await f.dropSession()
  let entered
  let release
  const paused = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const original = SessionArtifactStore.prototype.validateBackup
  let first = true
  SessionArtifactStore.prototype.validateBackup = async function (sessionId, directory, ...args) {
    if (first && sessionId === f.id && directory === backup.path) { first = false; entered(); await gate }
    return original.call(this, sessionId, directory, ...args)
  }
  const item = batchItem(backup, 'generated')
  let timeout
  try {
    const batch = f.success('remove-batch', { items: [item] })
    await paused
    const single = f.request('remove', item)
    for (let attempt = 0; attempt < 100; attempt++) {
      const record = (await f.success('operations', undefined, 'GET')).operations.find(row => row.operationId === item.operationId)
      if (record) break
      await new Promise(resolve => setImmediate(resolve))
    }
    release()
    const [batchResult, singleResult] = await Promise.race([Promise.all([batch, single]), new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Fixture lock deadlock')), 3000) })])
    assert.equal(batchResult.items[0].success, true)
    assert.equal(batchResult.items[0].result.path, backup.path)
    assertError(singleResult, 409, 'session-backup/operation-conflict')
  } finally { release(); clearTimeout(timeout); SessionArtifactStore.prototype.validateBackup = original }
}))

for (const reverse of [false, true]) {
  test(`batch ${reverse ? 'reverse' : 'forward'} removes owned directories after files from all selected snapshots`, () => fixture(async f => {
    const directory = join(f.workspace, 'owned-output')
    await mkdir(await f.owned(directory), { mode: 0o700 })
    const firstFile = await f.file('owned-output/first.txt', 'first file')
    const info = await lstat(directory, { bigint: true })
    const stamp = Object.fromEntries(['dev', 'ino', 'mode'].map(key => [key, String(info[key])]))
    await f.append({ type: 'tool/call', data: { callId: 'owned-create', name: 'write', arguments: JSON.stringify({ file_path: firstFile, content: 'first file' }) } })
    await f.append({ type: 'tool/result', data: { message: { role: 'tool', toolCallId: 'owned-create', source: { kind: 'tool', callId: 'owned-create' }, content: [] },
      meta: { path: firstFile, operation: 'create', sessionBackupCreatedDirectories: [{ path: directory, stamp }] } } })
    await f.append(presented(firstFile))
    const first = await f.backup({ beforeDelete: false })
    const secondFile = await f.file('owned-output/second.txt', 'second file')
    await f.append(presented(secondFile))
    const second = await f.backup({ beforeDelete: false })
    await f.dropSession()
    const items = [batchItem(first, 'generated'), batchItem(second, 'generated')]
    if (reverse) items.reverse()
    const result = await f.success('remove-batch', { items })
    assert.ok(result.items.every(item => item.success))
    assert.equal(await exists(directory), false)
    assert.equal(result.items.reduce((sum, item) => sum + (item.result.cleanup.directoriesRemoved ?? 0), 0), 1)
  }))
}

for (const failure of ['preflight', 'receipt']) {
  for (const reverse of [false, true]) {
  }
}


for (const protection of ['live', 'shared', 'changed', 'corrupt']) {
  test(`batch removal retains ${protection} generated sources`, () => fixture(async f => {
    const output = await f.file('protected.txt', 'protected source')
    await f.append(presented(output))
    const backup = await f.backup({ beforeDelete: false })
    if (protection === 'shared') await f.add([presented(output)])
    if (protection === 'changed') await writeFile(await f.owned(output), 'changed after backup')
    if (protection === 'corrupt') {
      const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
      await writeFile(await f.owned(join(backup.path, manifest.generatedFiles.entries[0].payload)), 'corrupt snapshot')
    }
    if (protection !== 'live') await f.dropSession()
    const result = await f.success('remove-batch', { items: [batchItem(backup, 'generated')] })
    retainedItem(result.items[0], backup, 'generated')
    assert.equal(await exists(output), true)
    assert.equal(await exists(backup.path), true)
  }))
}

test('batch validation happens before mutation and an operation cannot delete a replacement backup', () => fixture(async f => {
  const backup = await f.backup({ beforeDelete: false })
  const item = batchItem(backup, 'session')
  const invalid = await f.request('remove-batch', { items: [item, { ...batchItem(backup, 'session'), deletionScope: 'invalid' }] })
  assertError(invalid, 400, 'session-backup/bad-request')
  assert.equal(await exists(backup.path), true)
  const duplicates = await f.request('remove-batch', { items: [item, { ...item, operationId: `op-${randomUUID()}` }] })
  assertError(duplicates, 400, 'session-backup/bad-request')
  assert.equal(await exists(backup.path), true)
  const result = await f.success('remove-batch', { items: [item] })
  assert.equal(result.items[0].success, true)
  const replay = await f.success('remove-batch', { items: [item] })
  assert.equal(replay.items[0].success, true)
  await mkdir(await f.owned(backup.path), { recursive: true })
  await writeFile(await f.owned(join(backup.path, 'replacement.txt')), 'new backup identity')
  const replacement = await f.success('remove-batch', { items: [item] })
  assert.equal(replacement.items[0].success, false)
  assert.match(replacement.items[0].error.message, /exists again/)
  assert.equal(await exists(join(backup.path, 'replacement.txt')), true)
}))

for (const mode of ['route', 'direct']) {
  for (const cleanupOnDelete of [false, true]) for (const cleanupAttachmentsOnDelete of [false, true]) {
    for (const requested of [undefined, ...scopes]) {
      const scope = requested ?? 'session'
    }
  }


  for (const source of ['memory', 'directory']) {
    test(`${mode} backup removal distinguishes ${source}-only session evidence from retained files`, () => fixture(async f => {
      const backup = await f.backup()
      if (source === 'memory') await f.remove(f.dir, { recursive: true })
      else f.live.delete(f.id)
      f.records.delete(f.id)
      const details = await f.incomplete(mode, backup.path, 'generated')
      assert.deepEqual(details.cleanupSkipped, { code: 'session-exists', source })
      assert.equal(details.cleanup?.removed ?? 0, 0)
      assert.equal(source === 'memory' ? f.live.has(f.id) : await exists(f.dir), true)
    }, both))
  }

  test(`${mode} failed session verification retains even an empty selected cleanup backup`, () => fixture(async f => {
    const backup = await f.backup()
    f.services.get('sessionPersistence').stat = async () => { throw new Error('fixture session state unreadable') }
    const details = await f.incomplete(mode, backup.path, 'generated')
    assert.equal(await exists(f.log), true)
    assert.equal(details.cleanupSkipped, undefined)
    assert.match(details.reason, /fixture session state unreadable/)
    assert.equal(details.cleanup?.removed ?? 0, 0)
  }, both))

  for (const state of ['missing', 'changed']) {
    test(`${mode} ${state} registered files are not reported as verified retained files`, () => fixture(async f => {
      const artifact = await f.services.get('sessionArtifacts').save(f.id, 'registered.txt', 'registered source bytes')
      const backup = await f.backup()
      if (state === 'missing') await f.remove(artifact.path)
      else await writeFile(await f.owned(artifact.path), 'changed source bytes', { mode: 0o600 })
      const details = await f.incomplete(mode, backup.path, 'generated')
      assert.equal(await exists(f.log), true)
      assert.deepEqual(details.cleanupSkipped, { code: 'session-exists', source: 'persistence' })
      assert.equal(details.cleanup?.removed ?? 0, 0)
      const [registered] = await f.artifacts.files(f.id)
      assert.equal(registered.available, false)
      assert.equal(registered.status, state === 'missing' ? 'missing' : 'unsafe')
      if (state === 'missing') assert.equal(await exists(artifact.path), false)
      else assert.equal(await readFile(artifact.path, 'utf8'), 'changed source bytes')
      assert.equal((await f.artifacts.files(f.id))[0].id, artifact.id, 'Reporting does not rewrite ownership records')
    }, both))
  }


  for (const deletionScope of scopes) {
    test(`${mode} ${deletionScope} empty live-session backup keeps its scope-specific removal boundary`, () => fixture(async f => {
      const backup = await f.backup()
      const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
      for (const key of ['generatedFiles', 'artifactFiles', 'attachmentFiles']) assert.equal(manifest[key].entries.length, 0)
      const log = await readFile(f.log, 'utf8')
      const result = deletionScope === 'session'
        ? await f.removeBackup(mode, backup.path, { deletionScope })
        : await f.incomplete(mode, backup.path, deletionScope)
      assert.equal(await exists(backup.path), deletionScope !== 'session')
      assert.equal(await readFile(f.log, 'utf8'), log)
      if (deletionScope !== 'session') {
        assert.deepEqual(result.cleanupSkipped, { code: 'session-exists', source: 'persistence' })
        assert.equal(result.cleanup?.removed ?? 0, 0)
      } else {
        assert.equal(result.cleanup, undefined)
        assert.equal(result.attachments, undefined)
      }
    }, both))

  }

  for (const deletionScope of ['session', 'generated', 'attachments']) {
  }



  for (const condition of ['legacy', 'corrupt alias', 'unknown version']) {
  }
}

test('a shared reference cannot hide a changed registered artifact during backup removal', () => fixture(async f => {
  const artifact = await f.services.get('sessionArtifacts').save(f.id, 'changed-shared.txt', 'original registered bytes')
  const backup = await f.backup()
  await f.add([presented(artifact.path)])
  await writeFile(artifact.path, 'changed registered bytes', { mode: 0o600 })
  await f.dropSession()
  const details = await f.incomplete('route', backup.path, 'generated')
  assert.equal(details.cleanup.removed, 0)
  assert.equal(details.cleanup.retained, 1)
  assert.ok(details.cleanup.failed.length > 0)
  assert.equal(details.cleanup.retainedDetails, undefined)
  assert.equal(await readFile(artifact.path, 'utf8'), 'changed registered bytes')
}, both))

for (const mode of ['single', 'batch', 'manual', 'automatic']) {
  for (const reference of ['live delivery', 'live input', 'retained backup']) {
  }
}

for (const mode of ['single', 'batch', 'manual', 'automatic']) {
  for (const method of ['list', 'open']) {
  }
}


test('contents route reports explicit display paths without granting deletion and reports legacy gaps honestly', () => fixture(async f => {
  const items = await f.bundle()
  const backup = await f.backup()
  const { contents } = await f.success('contents', { path: backup.path })
  assert.equal(contents.available, true)
  assert.deepEqual(contents.declared, { generated: true, artifacts: true, attachments: true })
  assert.deepEqual(contents.includedCounts, { generated: 1, artifacts: 1, attachments: 1 })
  assert.ok(contents.items.some(item => item.category === 'generated' && item.names.includes('report.txt')))
  assert.ok(contents.items.some(item => item.category === 'artifacts' && item.names.includes('registered.txt')))
  assert.ok(contents.items.some(item => item.category === 'attachments' && item.names.includes('upload.txt')))
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.deepEqual(contents.items.find(item => item.category === 'generated').sourcePaths, [items.output])
  for (const item of contents.items) {
    const entry = manifest[{ generated: 'generatedFiles', artifacts: 'artifactFiles', attachments: 'attachmentFiles' }[item.category]].entries[0]
    assert.equal(item.backupPath, join(backup.path, entry.payload), 'the displayed copy path belongs to this exact snapshot')
    if (item.category !== 'generated') assert.deepEqual(item.sourcePaths, [], 'unknown original locations are not invented')
    for (const path of [...item.sourcePaths, item.backupPath]) {
      const rejected = await f.request('remove', { path, deletionScope: 'all' })
      assert.ok(rejected.status >= 400, 'displayed source and payload paths are not validated backup identifiers')
    }
  }
  for (const path of [items.artifact.path, items.upload.path, items.upload.original]) {
    assert.equal(JSON.stringify(contents).includes(path), false, 'unrecorded source paths and user upload original locations remain unknown')
  }
  assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
  assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
  await assertUpload(items.upload, true)
  await payloads(backup, items)
  manifest.version = 3
  delete manifest.attachmentFiles
  await writeFile(await f.owned(manifestPath), line(manifest), { mode: 0o600 })
  const legacy = (await f.success('contents', { path: backup.path })).contents
  assert.equal(legacy.available, true)
  assert.equal(legacy.declared.generated, true)
  assert.equal(legacy.declared.attachments, false)
  await f.remove(manifestPath)
  const unavailable = (await f.success('contents', { path: backup.path })).contents
  assert.equal(unavailable.available, false)
  assert.deepEqual(unavailable.includedCounts, { generated: 0, artifacts: 0, attachments: 0 })
  assert.deepEqual(unavailable.items, [])
  const outside = await f.request('contents', { path: join(f.root, 'outside') })
  assertError(outside, 404, 'session-backup/not-found')
}, both))

test('contents route distinguishes empty and skipped snapshots from included files and owned directories', () => fixture(async f => {
  const backup = await f.backup()
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const save = async () => {
    await writeFile(await f.owned(manifestPath), line(manifest), { mode: 0o600 })
    return (await f.success('contents', { path: backup.path })).contents
  }
  manifest.generatedFiles = { entries: [], directories: [], skipped: [] }
  manifest.artifactFiles = { entries: [], skipped: [] }
  manifest.attachmentFiles = { entries: [] }
  const empty = await save()
  assert.deepEqual(empty.declared, { generated: true, artifacts: true, attachments: true })
  assert.deepEqual(empty.counts, { generated: 0, artifacts: 0, attachments: 0 })
  assert.deepEqual(empty.includedCounts, empty.counts)
  assert.deepEqual(empty.items, [])
  manifest.generatedFiles.skipped = [{ name: 'not-backed-up.txt' }]
  manifest.artifactFiles.skipped = [{ name: 'unreadable-artifact.txt' }]
  const skipped = await save()
  assert.deepEqual(skipped.counts, { generated: 1, artifacts: 1, attachments: 0 })
  assert.deepEqual(skipped.includedCounts, { generated: 0, artifacts: 0, attachments: 0 })
  assert.ok(skipped.items.every(item => item.included === false))
  manifest.generatedFiles.directories = [{ name: 'owned-output-directory' }]
  const directory = await save()
  assert.deepEqual(directory.counts, { generated: 2, artifacts: 1, attachments: 0 })
  assert.deepEqual(directory.includedCounts, { generated: 1, artifacts: 0, attachments: 0 })
  assert.ok(directory.items.some(item => item.category === 'generated' && item.kind === 'directory' && item.included === true))
}, both))

test('contents included counts cover every category beyond the display limit without counting skipped items', () => fixture(async f => {
  const backup = await f.backup()
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.generatedFiles = {
    entries: Array.from({ length: 501 }, (_, index) => ({ name: `output-${index}.txt` })),
    directories: [{ name: 'output-directory' }],
    skipped: [{ name: 'skipped-output.txt' }],
  }
  manifest.artifactFiles = { entries: [{ name: 'artifact.txt' }], skipped: [{ name: 'skipped-artifact.txt' }] }
  manifest.attachmentFiles = { entries: [{ name: 'upload.txt' }] }
  await writeFile(await f.owned(manifestPath), line(manifest), { mode: 0o600 })
  const { contents } = await f.success('contents', { path: backup.path })
  assert.equal(contents.items.length, 500)
  assert.equal(contents.truncated, true)
  assert.ok(contents.items.every(item => item.category === 'generated'))
  assert.deepEqual(contents.counts, { generated: 503, artifacts: 2, attachments: 1 })
  assert.deepEqual(contents.includedCounts, { generated: 502, artifacts: 1, attachments: 1 })
}, both))


test('corrupt v4 attachment payload refuses restore before writing logs or other missing sources and retains the backup', () => fixture(async f => {
  const items = await f.bundle()
  const { deleted } = await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  assert.equal(deleted.cleanup, undefined)
  assert.equal(deleted.attachments, undefined)
  assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
  assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
  await assertUpload(items.upload, true)
  const [backup] = await f.backups()
  const { manifest } = await payloads(backup, items)
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal(plan.count, 3)
  assert.equal((await f.success('cleanup-remove', { token: plan.token, confirmed: true })).result.removed, 3)
  await payloads(backup, items)
  const entry = manifest.attachmentFiles.entries[0]
  assert.ok(entry)
  const payload = join(backup.path, entry.payload)
  await writeFile(await f.owned(payload), 'corrupt archived attachment', { mode: 0o600 })
  await assertUpload(items.upload, false)
  const refused = await f.request('restore', { path: backup.path })
  assert.ok(refused.status >= 400, JSON.stringify(refused.body))
  assert.equal(await exists(backup.path), true)
  assert.equal(await readFile(payload, 'utf8'), 'corrupt archived attachment')
  assert.equal(await exists(f.log), false)
  assert.equal(await exists(items.output), false)
  assert.equal(await exists(items.artifact.path), false)
  await assertUpload(items.upload, false)
}, both))

test('v4 missing attachment metadata fails closed while a legacy v3 backup can still restore its log and generated source', () => fixture(async f => {
  const output = await f.file('legacy-generated.txt', 'legacy generated bytes')
  await f.append(presented(output))
  const backup = await f.backup()
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  assert.equal(manifest.version, 4)
  assert.ok(manifest.attachmentFiles)
  assert.equal(await readFile(join(backup.path, manifest.generatedFiles.entries[0].payload), 'utf8'), 'legacy generated bytes')
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal(plan.count, 1)
  assert.equal((await f.success('cleanup-remove', { token: plan.token, confirmed: true })).result.removed, 1)
  delete manifest.attachmentFiles
  await writeFile(await f.owned(manifestPath), line(manifest), { mode: 0o600 })
  await f.dropSession()
  const refused = await f.request('restore', { path: backup.path })
  assert.ok(refused.status >= 400, JSON.stringify(refused.body))
  assert.equal(await exists(backup.path), true)
  assert.equal(await exists(f.log), false)
  assert.equal(await exists(output), false)
  manifest.version = 3
  await writeFile(await f.owned(manifestPath), line(manifest), { mode: 0o600 })
  const [legacy] = await f.backups()
  assert.equal(legacy.version, 3)
  assert.deepEqual(legacy.payloads, { generated: true, artifacts: true, attachments: false }, 'The actual list route does not invent attachment payload support for legacy backups')
  const { restored } = await f.success('restore', { path: backup.path })
  assert.equal(restored.sessionId, f.id)
  assert.equal(restored.backupConsumed, true)
  assert.equal(restored.attachmentFiles.legacy, true)
  assert.equal(await exists(f.log), true)
  assert.equal(await readFile(output, 'utf8'), 'legacy generated bytes')
}))

test('batch removal records failed cache verification and offers a bounded cache retry', () => fixture(async f => {
  const backup = await f.backup()
  await f.dropSession()
  const persistence = f.services.get('sessionPersistence')
  const originalStat = persistence.stat
  let invalidations = 0
  f.services.set('sessionProjectionCache', { async invalidate(id) { assert.equal(id, f.id); invalidations++ } })
  persistence.stat = async () => { throw new Error('Fixture cache verification unavailable') }
  const item = batchItem(backup, 'session')
  const result = await f.success('remove-batch', { items: [item] })
  assert.equal(result.items[0].success, true)
  assert.equal(await exists(backup.path), false)
  assert.ok(result.items[0].result.warnings?.some(reason => /Fixture cache verification unavailable/u.test(reason)))
  assert.equal(invalidations, 0)
  persistence.stat = originalStat
  const checked = await f.success('operation-check', { operationId: item.operationId })
  assert.deepEqual(checked.operation.receipt, { path: backup.path, trashed: true, trashPath: result.items[0].result.trashPath })
  assert.equal(checked.assessment.status, 'cleanup-pending', 'A confirmed Trash move does not hide the pending cache cleanup')
  assert.equal(checked.assessment.canRetryCaches, true)
  const retried = await f.success('operation-retry', { operationId: item.operationId })
  assert.equal(invalidations, 1)
  assert.deepEqual(retried.operation.receipt, checked.operation.receipt)
  assert.equal(retried.assessment.status, 'completed')
  assert.equal(retried.assessment.canRetryCaches, false)
}))

test('a restored complete log without attachment evidence can safely retry workspace registration', () => fixture(async f => {
  const backup = await f.backup()
  await f.dropSession()
  let unavailable = true
  let attaches = 0
  const workspace = { id: 'fixture-restored-workspace', path: f.workspace, async attachSession(id) { assert.equal(id, f.id); attaches++ } }
  f.services.set('workspaceRegistry', {
    async readSessionHeader(id) { assert.equal(id, f.id); return f.header },
    list() { if (unavailable) throw new Error('Fixture registration interrupted'); return [workspace] },
  })
  const operationId = `op-${randomUUID()}`
  const restored = await f.request('restore', { path: backup.path, operationId })
  assert.equal(restored.status, 500)
  assert.equal(await exists(f.log), true)
  assert.equal(await exists(backup.path), true)
  assert.equal(attaches, 0)
  const checked = await f.success('operation-check', { operationId })
  assert.equal(checked.assessment.status, 'attachment-pending')
  assert.equal(checked.assessment.canRetryAttachment, true)
  unavailable = false
  const retried = await f.success('operation-retry', { operationId })
  assert.equal(attaches, 1)
  assert.equal(retried.assessment.status, 'completed')
  assert.equal(retried.assessment.canRetryAttachment, false)
  assert.equal(await exists(backup.path), true, 'Registration retry never consumes the retained backup')
}))

test('a reused explicit snapshot is assessed against its published path', () => fixture(async f => {
  const first = await f.backup({ beforeDelete: false })
  const operationId = `op-${randomUUID()}`
  const reused = await f.backup({ beforeDelete: false, operationId })
  assert.equal(reused.reused, true)
  assert.equal(reused.path, first.path)
  const checked = await f.success('operation-check', { operationId })
  assert.equal(checked.assessment.status, 'completed')
  assert.equal(await exists(first.path), true)
}))

for (const mode of ['route', 'direct']) {

  test(`${mode} single removal reports an already missing registered source without counting it as retained`, () => fixture(async f => {
    const artifact = await f.services.get('sessionArtifacts').save(f.id, 'missing.txt', 'already gone')
    const backup = await f.backup()
    await f.remove(artifact.path)
    await f.dropSession()
    const result = await f.removeBackup(mode, backup.path, { deletionScope: 'generated' })
    assert.equal(result.cleanup.removed, 0)
    assert.equal(result.cleanup.retained, 0)
    assert.equal(result.cleanup.missing, 1)
    assert.deepEqual(result.cleanup.failed, [])
    assert.deepEqual(await f.artifacts.files(f.id), [])
  }))

  for (const condition of ['legacy metadata', 'missing manifest', 'corrupt payload']) {
  }
}
