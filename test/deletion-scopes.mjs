/** Per-request deletion scope regressions. All filesystem effects stay in canonical mkdtemp fixtures. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply, deleteSessionCascade } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore } from '../attachments.js'

const PREFIX = 'dsh-deletion-scopes-'
const API = '/api/session.backup'
const line = value => `${JSON.stringify(value)}\n`
const presented = path => ({ type: 'deliverables/presented', data: { files: [{ path }] } })
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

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
  const services = new Map()
  const routes = new Map()
  const effects = []
  const calls = []
  const state = { activity: [], beforeRemove: null, afterRemove: null, removeError: null, statError: null, removes: 0, stops: 0 }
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
      if (state.statError) throw state.statError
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
      state.removes++
      await state.beforeRemove?.(record)
      if (state.removeError) throw state.removeError
      await remove(record.dir, { recursive: true })
      await state.afterRemove?.(record)
    },
  }
  const sessions = {
    get: id => live.get(id),
    list: () => [...live.values()],
    async flush(session) { assert.ok(records.has(session.id)); calls.push('flush') },
    store: { get: id => live.has(id) ? { detach: () => { calls.push('detach'); live.delete(id) } } : undefined },
  }
  const attachmentRoot = join(home, 'attachments', 'v1')
  services.set('sessionPersistence', persistence)
  services.set('sessions', sessions)
  services.set('sessionQuery', { readTitle: async () => 'Deletion scope fixture' })
  services.set('attachments', {
    root: attachmentRoot,
    imageHostPath: ref => join(attachmentRoot, 'objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7)),
    fileHostPath: ref => join(attachmentRoot, 'files', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7), ref.name),
    async saveImage(ref) { return ref },
    async saveFile(ref) { return ref },
  })
  services.set('webServer', { port: undefined })
  services.set('schedule', { async deleteSessionTasks(id) { assert.ok(records.has(id)); calls.push('schedule') } })
  const entry = { id: `scope-fixture-${randomUUID()}`, config: { home, ...flags } }
  services.set('configEditor', { async edit(target, update) { assert.equal(target, entry); entry.config = update(structuredClone(entry.config)) } })
  const ctx = {
    fiber: { entry },
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    logger: { warn() {}, error() {} },
    async waterfall(event, { sessionId }) {
      assert.equal(event, 'workspace/session-activity')
      assert.ok(records.has(sessionId))
      calls.push('activity')
      return state.activity
    },
    async parallel(event, { sessionId }) {
      assert.equal(event, 'workspace/session-stop')
      assert.ok(records.has(sessionId))
      calls.push('stop')
      state.stops++
      state.activity = []
    },
    emit(event, id) { assert.equal(event, 'api-session/removed'); assert.ok(records.has(id)); calls.push('emit') },
    effect(fn) { effects.push(fn()) },
    connection: { fetch: { register(route) {
      assert.equal(routes.has(route.path), false)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    } } },
  }
  const remount = () => {
    for (const dispose of effects.splice(0)) dispose?.()
    apply(ctx, entry.config)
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
  const file = async (name, data = 'presented output bytes') => {
    const path = join(workspace, name)
    await writeFile(await owned(path), data, { mode: 0o600 })
    return path
  }
  const upload = async (data = 'uploaded original bytes') => {
    const sha256 = createHash('sha256').update(data).digest('hex')
    const ref = { attachmentId: `sha256:${sha256}`, bytes: Buffer.byteLength(data), mediaType: 'text/plain', name: 'upload.txt' }
    const path = join(attachmentRoot, 'file-objects', sha256.slice(0, 2), sha256)
    const aliases = [join(attachmentRoot, 'files', sha256.slice(0, 2), sha256, ref.name)]
    await mkdir(dirname(path), { recursive: true })
    await writeFile(await owned(path), data, { mode: 0o600 })
    await mkdir(dirname(aliases[0]), { recursive: true })
    await link(await owned(path), await owned(aliases[0]))
    return { path, aliases, data, ref }
  }
  const artifacts = new SessionArtifactStore(home)
  const uploads = new AttachmentCleanupStore(home, paths)
  const bundle = async () => {
    const output = await file('report.txt')
    await append(presented(output))
    const artifact = await services.get('sessionArtifacts').save(primary.id, 'registered.txt', 'registered artifact bytes')
    const item = await upload()
    await append({ type: 'user/message', data: { content: [item.ref] } })
    return { output, artifact, upload: item }
  }
  try {
    await run({
      ...primary, root, home, workspace, paths, records, live, ctx, state, calls, services, persistence,
      owned, remove, add, append, file, upload, bundle, artifacts, uploads, request, success, remount,
      direct: options => deleteSessionCascade(ctx, primary.id, { paths, ...options }),
      backups: async () => (await success('list', undefined, 'GET')).backups,
      settings: async () => (await success('cleanup-settings', undefined, 'GET')).settings,
    })
  } finally {
    for (const dispose of effects.splice(0)) dispose?.()
    await rm(await verifyRoot(), { recursive: true, force: true })
  }
}

async function assertPayloads(f, items) {
  const [backup, ...other] = await f.backups()
  assert.ok(backup)
  assert.equal(other.length, 0)
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.version, 4)
  const registered = manifest.artifactFiles.entries.find(row => row.id === items.artifact.id)
  assert.ok(registered, 'The final backup retains the registered artifact ID')
  assert.equal(await readFile(join(backup.path, registered.payload), 'utf8'), 'registered artifact bytes')
  const generated = manifest.generatedFiles.entries.find(row => row.path === items.output)
  assert.ok(generated, `The final backup contains the presented source: ${JSON.stringify(manifest.generatedFiles)}`)
  assert.equal(await readFile(join(backup.path, generated.payload), 'utf8'), 'presented output bytes')
  await f.artifacts.validateBackup(f.id, backup.path, manifest.artifactFiles)
  return backup
}

async function assertUploadsIntact(item) {
  for (const path of [item.path, ...item.aliases]) assert.equal(await readFile(path, 'utf8'), item.data)
}

const assertError = (result, status, code) => {
  assert.equal(result.status, status, JSON.stringify(result.body))
  assert.equal(result.body.error.code, code)
}
const both = { cleanupOnDelete: true, cleanupAttachmentsOnDelete: true }
const scopes = ['session', 'generated', 'attachments', 'all']
const cleansGenerated = scope => scope === 'generated' || scope === 'all'
const cleansUploads = scope => scope === 'attachments' || scope === 'all'

for (const mode of ['route', 'direct']) {
  for (const deletionScope of [undefined, 'session']) {
    test(`${mode} ${deletionScope ?? 'omitted'} scope preserves every source with both global switches on`, () => fixture(async f => {
      const items = await f.bundle()
      const options = { cleanupOnDelete: true, cleanupAttachmentsOnDelete: true, ...(deletionScope === undefined ? {} : { deletionScope }) }
      const deleted = mode === 'route' ? (await f.success('delete', { sessionId: f.id, ...options })).deleted : await f.direct(options)
      const { operationId, ...summary } = deleted
      if (mode === 'route') assert.match(operationId, /^op-/)
      else assert.equal(operationId, undefined)
      assert.deepEqual(summary, { deleted: true, deletionScope: 'session' })
      assert.equal(await exists(f.log), false)
      assert.equal(await readFile(items.output, 'utf8'), 'presented output bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered artifact bytes')
      await assertUploadsIntact(items.upload)
      assert.deepEqual(await f.artifacts.pending(), [])
      assert.deepEqual(await f.uploads.pending(), [])
      assert.equal((await f.artifacts.files(f.id))[0].id, items.artifact.id)
      await assertPayloads(f, items)
      const settings = await f.settings()
      assert.equal(settings.cleanupOnDelete, true)
      assert.equal(settings.cleanupAttachmentsOnDelete, true)
      assert.equal(f.state.removes, 1)
      assert.equal(f.state.stops, 0)
      const registry = join(f.home, 'session-artifacts', 'registry', `${f.id}.json`)
      const registeredBeforeRetry = await readFile(registry, 'utf8')
      const retry = await f.success('cleanup-retry', {})
      assert.deepEqual(retry.results, [], 'A payload backup cannot authorize retry after session-only deletion')
      assert.deepEqual(retry.settings.pending, [])
      assert.deepEqual(retry.settings.attachmentPending, [])
      assert.equal(await readFile(registry, 'utf8'), registeredBeforeRetry)
      assert.equal(await readFile(items.output, 'utf8'), 'presented output bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered artifact bytes')
      await assertUploadsIntact(items.upload)
      await assertPayloads(f, items)
    }, both))
  }
  for (const enabled of [false, true]) {
    test(`${mode} attachments scope preserves generated projects and registrations with both global switches ${enabled ? 'on' : 'off'}`, () => fixture(async f => {
      const items = await f.bundle()
      const project = join(f.workspace, 'generated-project')
      const projectFile = join(project, 'created.txt')
      const projectBytes = 'native generated project bytes'
      await mkdir(await f.owned(project), { mode: 0o700 })
      await writeFile(await f.owned(projectFile), projectBytes, { mode: 0o600 })
      const stamp = (info, keys) => Object.fromEntries(keys.map(key => [key, String(info[key])]))
      await f.append({ type: 'tool/call', data: { callId: 'scope-native-create', name: 'write', arguments: JSON.stringify({ file_path: projectFile, content: projectBytes }) } })
      await f.append({ type: 'tool/result', data: {
        message: { role: 'tool', toolCallId: 'scope-native-create', source: { kind: 'tool', callId: 'scope-native-create' }, content: [] },
        meta: {
          path: projectFile, operation: 'create', diffs: [],
          sessionBackupCreatedFiles: [{ path: projectFile, stamp: stamp(await lstat(projectFile, { bigint: true }), ['dev', 'ino', 'mode', 'nlink']) }],
          sessionBackupCreatedDirectories: [{ path: project, stamp: stamp(await lstat(project, { bigint: true }), ['dev', 'ino', 'mode']) }],
        },
      } })
      const registry = join(f.home, 'session-artifacts', 'registry', `${f.id}.json`)
      const registered = JSON.parse(await readFile(registry, 'utf8'))
      f.state.beforeRemove = async () => {
        assert.deepEqual(await f.artifacts.pending(), [], 'Attachments scope never grants generated cleanup before native deletion')
        assert.deepEqual(await f.uploads.pending(), [{ sessionId: f.id, count: 1 }])
      }
      const deleted = mode === 'route'
        ? (await f.success('delete', { sessionId: f.id, deletionScope: 'attachments' })).deleted
        : await f.direct({ deletionScope: 'attachments' })
      assert.equal(deleted.deleted, true)
      assert.equal(deleted.deletionScope, 'attachments')
      assert.equal(Object.hasOwn(deleted, 'cleanup'), false)
      assert.deepEqual(deleted.attachments, { removed: 0, bytes: 0, retained: 1, deferred: 0, failed: [] })
      assert.equal(await exists(f.log), false)
      assert.equal(f.state.removes, 1)
      const assertGeneratedIntact = async () => {
        assert.equal(await readFile(items.output, 'utf8'), 'presented output bytes')
        assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered artifact bytes')
        assert.equal(await readFile(projectFile, 'utf8'), projectBytes)
        assert.equal(await exists(project), true)
        assert.deepEqual(await f.artifacts.pending(), [])
        assert.deepEqual(JSON.parse(await readFile(registry, 'utf8')), registered)
        assert.equal((await f.artifacts.files(f.id))[0].id, items.artifact.id)
      }
      await assertGeneratedIntact()
      await assertUploadsIntact(items.upload)
      assert.deepEqual(await f.uploads.pending(), [{ sessionId: f.id, count: 1 }])
      const backup = await assertPayloads(f, items)
      const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
      assert.ok(manifest.generatedFiles.entries.some(row => row.path === projectFile), 'The preserved native-created file has a real backup payload')
      assert.ok(manifest.generatedFiles.directories.some(row => row.path === project), 'The generated project ownership record remains backed up')
      const settings = await f.settings()
      assert.equal(settings.cleanupOnDelete, enabled)
      assert.equal(settings.cleanupAttachmentsOnDelete, enabled)
      if (!enabled) assertError(await f.request('cleanup-retry', {}), 409, 'session-backup/conflict')
      await f.success('cleanup-settings', both)
      f.remount()
      const referenced = await f.success('cleanup-retry', {})
      assert.deepEqual(referenced.results, [{ sessionId: f.id, kind: 'attachments', removed: 0, bytes: 0, retained: 1, deferred: 0, failed: [] }])
      assert.deepEqual(referenced.settings.pending, [], 'A retained final backup cannot invent generated cleanup authorization')
      assert.deepEqual(referenced.settings.attachmentPending, [{ sessionId: f.id, count: 1 }])
      await assertGeneratedIntact()
      await assertUploadsIntact(items.upload)

      await f.success('cleanup-settings', { cleanupOnDelete: false, cleanupAttachmentsOnDelete: enabled })
      f.remount()
      const { removed } = await f.success('remove', { path: backup.path, deletionScope: 'attachments' })
      assert.equal(Object.hasOwn(removed, 'cleanup'), false, 'Attachments backup scope never grants generated cleanup')
      assert.equal(removed.deletionScope, 'attachments')
      assert.equal(await exists(backup.path), false)
      assert.deepEqual(removed.attachments, { removed: 1, bytes: Buffer.byteLength(items.upload.data), retained: 0, deferred: 0, failed: [] }, 'An explicit backup scope is independent of the retry settings')
      await f.success('cleanup-settings', { cleanupAttachmentsOnDelete: true })
      f.remount()
      const completed = await f.success('cleanup-retry', {})
      assert.deepEqual(completed.results, [])
      assert.deepEqual(completed.settings.pending, [])
      for (const path of [items.upload.path, ...items.upload.aliases]) assert.equal(await exists(path), false)
      assert.deepEqual(await f.uploads.pending(), [])
      await assertGeneratedIntact()
    }, { cleanupOnDelete: enabled, cleanupAttachmentsOnDelete: enabled }))
  }
  for (const deletionScope of ['generated', 'all']) {
    test(`${mode} explicit ${deletionScope} scope works with both global switches off`, () => fixture(async f => {
      const items = await f.bundle()
      const deleted = mode === 'route'
        ? (await f.success('delete', { sessionId: f.id, deletionScope, cleanupOnDelete: false, cleanupAttachmentsOnDelete: false })).deleted
        : await f.direct({ deletionScope, cleanupOnDelete: false, cleanupAttachmentsOnDelete: false })
      assert.equal(deleted.deletionScope, deletionScope)
      assert.equal(deleted.deleted, true)
      assert.deepEqual(deleted.cleanup, {
        removed: 2, bytes: items.artifact.bytes + Buffer.byteLength('presented output bytes'), retained: 0, failed: [],
      })
      assert.equal(await exists(items.output), false)
      assert.equal(await exists(items.artifact.path), false)
      assert.equal(await exists(f.log), false)
      await assertUploadsIntact(items.upload)
      assert.deepEqual(await f.artifacts.pending(), [])
      const pending = deletionScope === 'all' ? [{ sessionId: f.id, count: 1 }] : []
      assert.deepEqual(await f.uploads.pending(), pending)
      if (deletionScope === 'all') assert.deepEqual(deleted.attachments, { removed: 0, bytes: 0, retained: 1, deferred: 0, failed: [] })
      else assert.equal(Object.hasOwn(deleted, 'attachments'), false)
      const backup = await assertPayloads(f, items)
      const settings = await f.settings()
      assert.equal(settings.cleanupOnDelete, false)
      assert.equal(settings.cleanupAttachmentsOnDelete, false)
      assertError(await f.request('cleanup-retry', {}), 409, 'session-backup/conflict')
      const { removed } = await f.success('remove', { path: backup.path })
      assert.equal(removed.deletionScope, 'session')
      assert.equal(Object.hasOwn(removed, 'cleanup'), false, 'The default backup scope preserves generated sources')
      assert.equal(Object.hasOwn(removed, 'attachments'), false, 'The default backup scope preserves uploaded copies')
      assert.equal(await exists(backup.path), false)
      await assertUploadsIntact(items.upload)
      assert.deepEqual(await f.uploads.pending(), [], 'Default backup removal revokes the old all-scope upload intent')
    }))
  }
}

test('generated-only cleanup keeps durable zero-count authorization while a shared source is retained and retries after its reference disappears', () => fixture(async f => {
  const output = await f.file('generated-only.txt')
  await f.append(presented(output))
  const other = await f.add([presented(output)])
  const ledger = join(f.home, 'session-artifacts', 'registry', `${f.id}.json`)
  assert.equal(await exists(ledger), false, 'No registered artifact or cleanup ledger exists before deletion')
  const { deleted } = await f.success('delete', { sessionId: f.id, deletionScope: 'generated' })
  assert.equal(deleted.deletionScope, 'generated')
  assert.equal(deleted.cleanup.removed, 0)
  assert.equal(deleted.cleanup.bytes, 0)
  assert.equal(deleted.cleanup.retained, 1)
  assert.equal(await exists(f.log), false)
  assert.equal(await readFile(output, 'utf8'), 'presented output bytes')
  assert.deepEqual(JSON.parse(await readFile(ledger, 'utf8')), { version: 1, sessionId: f.id, pending: true, entries: [] })
  assert.deepEqual(await f.artifacts.pending(), [{ sessionId: f.id, count: 0 }])
  assert.deepEqual((await f.settings()).pending, [{ sessionId: f.id, count: 0 }])
  const [backup] = await f.backups()
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.deepEqual(manifest.artifactFiles.entries, [])
  const entry = manifest.generatedFiles.entries.find(row => row.path === output)
  assert.ok(entry)
  const sharedFailure = { id: entry.id, path: output, reason: `Another session or backup (${other.id}) references this file or folder` }
  assert.deepEqual(deleted.cleanup.failed, [sharedFailure])
  const payload = join(backup.path, entry.payload)
  assert.equal(await readFile(payload, 'utf8'), 'presented output bytes')

  f.remount()
  const retained = await f.success('cleanup-retry', {})
  assert.deepEqual(retained.results, [{ sessionId: f.id, removed: 0, bytes: 0, retained: 1, failed: [sharedFailure] }])
  assert.deepEqual(retained.settings.pending, [{ sessionId: f.id, count: 0 }])
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).pending, true)
  assert.equal(await readFile(output, 'utf8'), 'presented output bytes')

  await f.remove(other.dir, { recursive: true })
  f.live.delete(other.id)
  f.remount()
  const retry = await f.success('cleanup-retry', {})
  assert.deepEqual(retry.results, [{ sessionId: f.id, removed: 1, bytes: Buffer.byteLength('presented output bytes'), retained: 0, failed: [] }])
  assert.deepEqual(retry.settings.pending, [])
  assert.deepEqual(await f.artifacts.pending(), [])
  assert.equal(await exists(output), false)
  assert.equal(await readFile(payload, 'utf8'), 'presented output bytes', 'Retry preserves the recoverable backup')
  assert.equal(await exists(backup.path), true)
  assert.deepEqual((await f.success('cleanup-retry', {})).results, [], 'A completed intent is not regenerated from its retained backup')
}, { cleanupOnDelete: true }))

test('same-process session-only repeat revokes retained generated cleanup intent before a later retry', () => fixture(async f => {
  const output = await f.file('retained-before-repeat.txt')
  await f.append(presented(output))
  const other = await f.add([presented(output)])
  const ledger = join(f.home, 'session-artifacts', 'registry', `${f.id}.json`)
  const { deleted: first } = await f.success('delete', { sessionId: f.id, deletionScope: 'generated' })
  assert.equal(first.cleanup.removed, 0)
  assert.equal(first.cleanup.retained, 1)
  assert.equal(first.cleanup.failed.length, 1)
  assert.equal(first.cleanup.failed[0].path, output)
  assert.equal(first.cleanup.failed[0].reason, `Another session or backup (${other.id}) references this file or folder`)
  assert.equal(await exists(f.log), false)
  assert.equal(f.live.has(f.id), false)
  assert.deepEqual(await f.artifacts.pending(), [{ sessionId: f.id, count: 0 }])
  const before = JSON.parse(await readFile(ledger, 'utf8'))
  assert.deepEqual(before, { version: 1, sessionId: f.id, pending: true, entries: [] })
  const [backup] = await f.backups()
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  const entry = manifest.generatedFiles.entries.find(row => row.path === output)
  assert.ok(entry)
  const payload = join(backup.path, entry.payload)
  const archived = await readFile(payload, 'utf8')
  assert.equal(archived, 'presented output bytes')

  f.calls.length = 0
  const { deleted: narrowed } = await f.success('delete', { sessionId: f.id, deletionScope: 'session' })
  const { operationId, ...summary } = narrowed
  assert.match(operationId, /^op-/)
  assert.deepEqual(summary, { deleted: true, deletionScope: 'session' }, 'The same-process already-removed branch completes with the narrower scope')
  assert.equal(f.state.removes, 1, 'The repeat does not remove an already absent log again')
  assert.equal(f.calls.includes('activity'), false, 'This exercises the already-removed shortcut before the activity gate')
  assert.deepEqual(await f.artifacts.pending(), [])
  assert.deepEqual(JSON.parse(await readFile(ledger, 'utf8')), { ...before, pending: false })
  assert.equal(await readFile(output, 'utf8'), archived)

  await f.remove(other.dir, { recursive: true })
  f.live.delete(other.id)
  f.remount()
  const retry = await f.success('cleanup-retry', {})
  assert.deepEqual(retry.results, [], 'Removal of the former shared reference cannot revive revoked generated intent')
  assert.deepEqual(retry.settings.pending, [])
  assert.equal(await readFile(output, 'utf8'), archived)
  assert.equal(await readFile(payload, 'utf8'), archived)
  assert.equal(await exists(backup.path), true)
}, both))

test('cleanup retry rechecks a stale two-session pending snapshot after session-only revocation', { timeout: 15000 }, () => fixture(async f => {
  const records = [f.records.get(f.id), await f.add()].sort((left, right) => left.id < right.id ? -1 : 1)
  const sources = new Map()
  for (const [index, record] of records.entries()) {
    const data = `pending source ${index}`
    const path = await f.file(`pending-source-${index}.txt`, data)
    await f.append(presented(path), record)
    sources.set(record.id, { path, data })
  }
  const shared = await f.add([...sources.values()].map(source => presented(source.path)))
  for (const record of records) {
    const { deleted } = await f.success('delete', { sessionId: record.id, deletionScope: 'generated' })
    assert.equal(deleted.cleanup.removed, 0)
    assert.equal(deleted.cleanup.retained, 1)
    assert.equal(deleted.cleanup.failed.length, 1)
    assert.equal(deleted.cleanup.failed[0].reason, `Another session or backup (${shared.id}) references this file or folder`)
  }
  assert.deepEqual(await f.artifacts.pending(), records.map(record => ({ sessionId: record.id, count: 0 })))
  const backups = await f.backups()
  assert.equal(backups.length, 2)
  for (const backup of backups) {
    const source = sources.get(backup.sessionId)
    assert.ok(source)
    const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
    const entry = manifest.generatedFiles.entries.find(entry => entry.path === source.path)
    assert.ok(entry)
    source.payload = join(backup.path, entry.payload)
    assert.equal(await readFile(source.payload, 'utf8'), source.data)
  }
  await f.remove(shared.dir, { recursive: true })
  f.live.delete(shared.id)

  const [first, later] = records
  const snapshotRead = deferred()
  const releaseSnapshot = deferred()
  const originalPending = SessionArtifactStore.prototype.pending
  let staleSnapshot
  let gated = false
  // Hold only the completed discovery result, outside the native ledger/home
  // locks. Real deletion can revoke it before retry consumes the stale rows.
  SessionArtifactStore.prototype.pending = async function (...args) {
    const rows = await originalPending.apply(this, args)
    if (this.home === f.home && !gated) {
      gated = true
      staleSnapshot = rows
      snapshotRead.resolve()
      await releaseSnapshot.promise
    }
    return rows
  }
  const operations = []
  try {
    const retry = f.success('cleanup-retry', {})
    operations.push(retry)
    await snapshotRead.promise
    assert.deepEqual(staleSnapshot, records.map(record => ({ sessionId: record.id, count: 0 })))
    const ledger = join(f.home, 'session-artifacts', 'registry', `${later.id}.json`)
    assert.equal(JSON.parse(await readFile(ledger, 'utf8')).pending, true)
    const narrowed = await f.success('delete', { sessionId: later.id, deletionScope: 'session' })
    const { operationId, ...summary } = narrowed.deleted
    assert.match(operationId, /^op-/)
    assert.deepEqual(summary, { deleted: true, deletionScope: 'session' })
    assert.equal(JSON.parse(await readFile(ledger, 'utf8')).pending, false)
    assert.deepEqual(await originalPending.call(f.artifacts), [{ sessionId: first.id, count: 0 }])
    assert.equal(await readFile(sources.get(later.id).path, 'utf8'), sources.get(later.id).data)
    assert.equal(f.state.removes, 2, 'Session-only revocation does not repeat native log removal')
    assert.deepEqual(staleSnapshot, records.map(record => ({ sessionId: record.id, count: 0 })), 'Discovery still returns both original rows after the later intent was revoked')
    releaseSnapshot.resolve()
    const result = await retry
    assert.deepEqual(result.results, [first].map(record => ({
      sessionId: record.id, removed: 1, bytes: Buffer.byteLength(sources.get(record.id).data), retained: 0, failed: [],
    })), 'A revoked entry from the original pending snapshot is skipped')
    assert.deepEqual(result.settings.pending, [])
    assert.equal(await exists(sources.get(first.id).path), false)
    const retained = sources.get(later.id)
    assert.equal(await readFile(retained.path, 'utf8'), retained.data)
    for (const source of sources.values()) assert.equal(await readFile(source.payload, 'utf8'), source.data)
    assert.deepEqual(await f.artifacts.pending(), [])
    assert.equal(JSON.parse(await readFile(ledger, 'utf8')).pending, false, 'Retry does not recreate the cancelled authorization')
  } finally {
    releaseSnapshot.resolve()
    SessionArtifactStore.prototype.pending = originalPending
    await Promise.allSettled(operations)
  }
}, both))

for (const mode of ['route', 'direct']) {
  test(`${mode} invalid deletion scope values fail before any service, backup or pending-intent effect`, () => fixture(async f => {
    const items = await f.bundle()
    await f.artifacts.markPending(f.id)
    await f.uploads.capture(f.id, f.dir)
    const ledgers = [join(f.home, 'session-artifacts', 'registry', `${f.id}.json`), join(f.home, 'attachment-cleanup', 'registry', `${f.id}.json`)]
    const before = await Promise.all(ledgers.map(path => readFile(path, 'utf8')))
    const initialLog = await readFile(f.log, 'utf8')
    const originalLive = f.live.get(f.id)
    f.calls.length = 0
    const values = [null, false, true, 0, 1, '', 'ALL', 'generated ', 'unknown', [], ['all'], {}, { scope: 'all' }]
    if (mode === 'direct') values.push(Symbol('all'), 1n, NaN)
    for (const deletionScope of values) {
      if (mode === 'route') {
        assertError(await f.request('delete', { sessionId: f.id, deletionScope, stopActivity: true }), 400, 'session-backup/bad-request')
      } else {
        await assert.rejects(f.direct({ deletionScope, stopActivity: true }), error => error.code === 'session-backup/bad-request')
      }
      assert.deepEqual(f.calls, [], 'Validation precedes activity, stop, persistence, schedule, detach and removed events')
      assert.equal(await exists(f.paths.backupRoot), false, 'An invalid scope never creates a backup store')
      assert.equal(await readFile(f.log, 'utf8'), initialLog)
      assert.equal(f.live.get(f.id), originalLive)
      assert.deepEqual(await Promise.all(ledgers.map(path => readFile(path, 'utf8'))), before)
      assert.equal(await readFile(items.output, 'utf8'), 'presented output bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered artifact bytes')
      await assertUploadsIntact(items.upload)
    }
    assert.equal(f.state.removes, 0)
    assert.equal(f.state.stops, 0)
  }, both))
}

for (const deletionScope of scopes) {
  test(`busy refusal and stop-first retry keep ${deletionScope} scope`, () => fixture(async f => {
    const items = await f.bundle()
    const initialLog = await readFile(f.log, 'utf8')
    f.state.activity = [{ kind: 'turn' }]
    const refused = await f.request('delete', { sessionId: f.id, deletionScope })
    assertError(refused, 409, 'workspace/session-active')
    assert.deepEqual(refused.body.error.details.activity, [{ kind: 'turn' }])
    assert.equal(await readFile(f.log, 'utf8'), initialLog)
    assert.equal(await exists(f.paths.backupRoot), false)
    assert.deepEqual(await f.artifacts.pending(), [])
    assert.deepEqual(await f.uploads.pending(), [])
    assert.equal(f.state.removes, 0)
    assert.equal(f.state.stops, 0)
    f.state.beforeRemove = async () => {
      assert.equal(f.state.stops, 1)
      assert.equal(await exists(items.output), true)
      assert.equal(await exists(items.artifact.path), true)
      assert.deepEqual(await f.artifacts.pending(), cleansGenerated(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [])
      assert.deepEqual(await f.uploads.pending(), cleansUploads(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [])
      await assertPayloads(f, items)
    }
    const { deleted } = await f.success('delete', { sessionId: f.id, deletionScope, stopActivity: true })
    assert.equal(deleted.deletionScope, deletionScope)
    assert.equal(f.state.stops, 1)
    assert.equal(f.state.removes, 1)
    assert.equal(await exists(items.output), !cleansGenerated(deletionScope))
    assert.equal(await exists(items.artifact.path), !cleansGenerated(deletionScope))
    assert.equal(Object.hasOwn(deleted, 'cleanup'), cleansGenerated(deletionScope))
    assert.equal(Object.hasOwn(deleted, 'attachments'), cleansUploads(deletionScope))
    assert.deepEqual(await f.artifacts.pending(), [])
    assert.deepEqual(await f.uploads.pending(), cleansUploads(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [])
    await assertUploadsIntact(items.upload)
    assert.ok(f.calls.indexOf('stop') < f.calls.indexOf('remove'))
  }, deletionScope === 'session' ? both : {}))
}

for (const deletionScope of ['session', 'generated', 'attachments']) {
  test(`a narrower ${deletionScope} choice revokes stale intent from an uncertain failed all deletion before removing the log`, () => fixture(async f => {
    const items = await f.bundle()
    f.state.removeError = new Error('Fixture native removal outcome is unknown')
    f.state.beforeRemove = async () => { f.state.statError = new Error('Fixture state cannot yet be verified') }
    assertError(await f.request('delete', { sessionId: f.id, deletionScope: 'all' }), 500, 'session-backup/internal')
    assert.equal(await exists(f.log), true)
    assert.deepEqual(await f.artifacts.pending(), [{ sessionId: f.id, count: 1 }])
    assert.deepEqual(await f.uploads.pending(), [{ sessionId: f.id, count: 1 }])
    assert.equal(await exists(items.output), true)
    assert.equal(await exists(items.artifact.path), true)
    await assertUploadsIntact(items.upload)
    f.state.statError = null
    f.state.removeError = null
    let checked = false
    f.state.beforeRemove = async () => {
      assert.deepEqual(await f.uploads.pending(), cleansUploads(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [], 'Only an upload-cleaning scope keeps authorization before native removal')
      assert.deepEqual(await f.artifacts.pending(), cleansGenerated(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [])
      const ledger = JSON.parse(await readFile(join(f.home, 'attachment-cleanup', 'registry', `${f.id}.json`), 'utf8'))
      if (deletionScope === 'attachments') {
        assert.equal(ledger.entries.length, 1)
        const generated = JSON.parse(await readFile(join(f.home, 'session-artifacts', 'registry', `${f.id}.json`), 'utf8'))
        assert.equal(generated.pending, false, 'Switching failed all to attachments revokes its old generated authorization')
        assert.equal(generated.entries[0].id, items.artifact.id, 'Revocation preserves the registered object')
      } else assert.deepEqual(ledger, { version: 1, sessionId: f.id, entries: [] })
      assert.equal(await exists(f.log), true)
      await assertUploadsIntact(items.upload)
      checked = true
    }
    const { deleted } = await f.success('delete', { sessionId: f.id, deletionScope })
    assert.equal(checked, true)
    assert.equal(deleted.deletionScope, deletionScope)
    assert.equal(Object.hasOwn(deleted, 'attachments'), cleansUploads(deletionScope))
    assert.equal(await exists(f.log), false)
    assert.equal(await exists(items.artifact.path), !cleansGenerated(deletionScope))
    assert.equal(await exists(items.output), !cleansGenerated(deletionScope))
    assert.deepEqual(await f.artifacts.pending(), [])
    assert.deepEqual(await f.uploads.pending(), cleansUploads(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [])
    const backup = await assertPayloads(f, items)
    if (deletionScope === 'attachments') {
      await f.success('cleanup-settings', both)
      f.remount()
      const referenced = await f.success('cleanup-retry', {})
      assert.ok(referenced.results.every(row => row.kind === 'attachments'), 'Retry cannot resurrect the revoked generated authorization')
      assert.deepEqual(referenced.settings.pending, [])
      assert.equal(await readFile(items.output, 'utf8'), 'presented output bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered artifact bytes')
      await assertUploadsIntact(items.upload)
      await f.success('cleanup-settings', { cleanupOnDelete: false, cleanupAttachmentsOnDelete: false })
      f.remount()
    }
    const { removed } = await f.success('remove', { path: backup.path, deletionScope: deletionScope === 'attachments' ? 'attachments' : 'session' })
    if (deletionScope === 'attachments') assert.deepEqual(removed.attachments, { removed: 1, bytes: Buffer.byteLength(items.upload.data), retained: 0, deferred: 0, failed: [] })
    await f.success('cleanup-settings', { cleanupAttachmentsOnDelete: true })
    f.remount()
    const retry = await f.success('cleanup-retry', {})
    assert.deepEqual(retry.settings.pending, [])
    assert.deepEqual(retry.settings.attachmentPending, [])
    if (deletionScope === 'attachments') {
      assert.deepEqual(retry.results, [], 'Explicit backup cleanup already completed; retry adds no new authorization')
      assert.equal(await readFile(items.output, 'utf8'), 'presented output bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered artifact bytes')
      assert.equal((await f.artifacts.files(f.id))[0].id, items.artifact.id)
      for (const path of [items.upload.path, ...items.upload.aliases]) assert.equal(await exists(path), false)
    } else {
      assert.deepEqual(retry.results, [], 'A later enabled retry does not resurrect the revoked upload intent')
      await assertUploadsIntact(items.upload)
    }
  }))
}

for (const deletionScope of ['generated', 'all']) {
  test(`explicit ${deletionScope} retains changed files and shared presented/upload sources with global switches off`, () => fixture(async f => {
    const items = await f.bundle()
    const shared = await f.file('shared.txt', 'shared generated bytes')
    await f.append(presented(shared))
    const other = await f.add([presented(shared), { type: 'user/message', data: { content: [items.upload.ref] } }])
    const otherLog = await readFile(other.log, 'utf8')
    const unrelated = await f.file('unrelated.txt', 'unregistered workspace bytes')
    f.state.afterRemove = async () => {
      await writeFile(await f.owned(items.artifact.path), 'changed registered bytes')
      await writeFile(await f.owned(items.output), 'changed presented bytes')
    }
    const { deleted } = await f.success('delete', { sessionId: f.id, deletionScope })
    assert.equal(deleted.deletionScope, deletionScope)
    assert.equal(deleted.cleanup.removed, 0)
    assert.equal(deleted.cleanup.bytes, 0)
    assert.equal(deleted.cleanup.retained, 3)
    assert.ok(deleted.cleanup.failed.some(row => row.id === items.artifact.id && /changed|modified|replaced/i.test(row.reason)))
    assert.equal(await readFile(items.artifact.path, 'utf8'), 'changed registered bytes')
    assert.equal(await readFile(items.output, 'utf8'), 'changed presented bytes')
    assert.equal(await readFile(shared, 'utf8'), 'shared generated bytes')
    assert.equal(await readFile(unrelated, 'utf8'), 'unregistered workspace bytes')
    assert.equal(await readFile(other.log, 'utf8'), otherLog)
    assert.equal(f.live.has(other.id), true)
    await assertUploadsIntact(items.upload)
    await assertPayloads(f, items)
    assert.deepEqual(await f.uploads.pending(), deletionScope === 'all' ? [{ sessionId: f.id, count: 1 }] : [])
  }))
}

for (const deletionScope of scopes) {
  test(`in-flight ${deletionScope} deletion joins matching options and rejects differing scope or stop options`, { timeout: 15000 }, () => fixture(async f => {
    const items = await f.bundle()
    const entered = deferred()
    const release = deferred()
    const operations = []
    f.state.beforeRemove = async () => { entered.resolve(); await release.promise }
    try {
      const initial = f.request('delete', { sessionId: f.id, ...(deletionScope === 'session' ? {} : { deletionScope }) })
      operations.push(initial)
      await entered.promise
      let joinedSettled = false
      const joined = f.request('delete', { sessionId: f.id, deletionScope }).then(result => { joinedSettled = true; return result })
      operations.push(joined)
      for (const other of scopes.filter(value => value !== deletionScope)) {
        const conflict = await f.request('delete', { sessionId: f.id, deletionScope: other })
        assertError(conflict, 409, 'session-backup/conflict')
        assert.match(conflict.body.error.message, /different options/)
      }
      assertError(await f.request('delete', { sessionId: f.id, deletionScope, stopActivity: true }), 409, 'session-backup/conflict')
      assertError(await f.request('delete', { sessionId: f.id, deletionScope: 'invalid' }), 400, 'session-backup/bad-request')
      assert.equal(joinedSettled, false, 'Matching callers wait for the existing native removal')
      assert.equal(f.state.removes, 1)
      assert.equal(f.state.stops, 0)
      assert.equal(f.calls.includes('emit'), false)
      assert.equal(await exists(f.log), true)
      assert.equal(await exists(items.output), true)
      assert.equal(await exists(items.artifact.path), true)
      await assertUploadsIntact(items.upload)
      const ledger = join(f.home, 'attachment-cleanup', 'registry', `${f.id}.json`)
      if (cleansUploads(deletionScope)) {
        assert.equal(JSON.parse(await readFile(ledger, 'utf8')).entries.length, 1)
      } else assert.equal(await exists(ledger), false, 'A conflicting wider caller cannot queue uploads')
      assert.deepEqual(await f.artifacts.pending(), cleansGenerated(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [], 'A conflicting scope cannot grant generated cleanup')
      release.resolve()
      const [first, same] = await Promise.all([initial, joined])
      assert.equal(first.status, 200, JSON.stringify(first.body))
      assert.equal(same.status, first.status)
      const firstId = first.body.deleted.operationId
      const sameId = same.body.deleted.operationId
      assert.match(firstId, /^op-/)
      assert.match(sameId, /^op-/)
      assert.notEqual(sameId, firstId, 'each independently tracked request retains its own operation identifier')
      const { operationId: _firstId, ...firstResult } = first.body.deleted
      const { operationId: _sameId, ...sameResult } = same.body.deleted
      assert.deepEqual(sameResult, firstResult, 'matching requests join the same destructive result')
      assert.equal(first.body.deleted.deletionScope, deletionScope)
      assert.equal(f.state.removes, 1)
      assert.equal(f.calls.filter(call => call === 'emit').length, 1)
      assert.equal(await exists(f.log), false)
      assert.equal(await exists(items.artifact.path), !cleansGenerated(deletionScope))
      assert.equal(await exists(items.output), !cleansGenerated(deletionScope))
      assert.deepEqual(await f.artifacts.pending(), [])
      assert.deepEqual(await f.uploads.pending(), cleansUploads(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [])
    } finally {
      release.resolve()
      await Promise.allSettled(operations)
    }
  }))
}

test('cancelPending clears only the chosen upload ledger and preserves shared canonical and alias bytes', () => fixture(async f => {
  const item = await f.upload('shared journaled upload')
  await f.append({ type: 'user/message', data: { content: [item.ref] } })
  const other = await f.add([{ type: 'user/message', data: { content: [item.ref] } }])
  await f.uploads.capture(f.id, f.dir)
  await f.uploads.capture(other.id, other.dir)
  const otherLedger = join(f.home, 'attachment-cleanup', 'registry', `${other.id}.json`)
  const before = await readFile(otherLedger, 'utf8')
  await f.uploads.cancelPending(f.id)
  await f.uploads.cancelPending(f.id)
  assert.deepEqual(await f.uploads.pending(), [{ sessionId: other.id, count: 1 }])
  assert.equal(await readFile(otherLedger, 'utf8'), before)
  await assertUploadsIntact(item)
  assert.equal(await exists(f.log), true)
  assert.equal(await exists(other.log), true)
}))
