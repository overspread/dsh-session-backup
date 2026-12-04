/** Backup-removal scope regressions. Every filesystem effect stays in a verified mkdtemp fixture. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply, removeBackup } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore } from '../attachments.js'

const PREFIX = 'dsh-backup-deletion-scopes-'
const API = '/api/session.backup'
const line = value => `${JSON.stringify(value)}\n`
const presented = path => ({ type: 'deliverables/presented', data: { files: [{ path }] } })
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const scopes = ['session', 'generated', 'attachments', 'all']
const cleansGenerated = scope => scope === 'generated' || scope === 'all'
const cleansUploads = scope => scope === 'attachments' || scope === 'all'
const both = { cleanupOnDelete: true, cleanupAttachmentsOnDelete: true }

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
    async flush(session) { assert.ok(records.has(session.id)); calls.push('flush') },
    store: { get: id => live.has(id) ? { detach: () => live.delete(id) } : undefined },
  })
  services.set('sessionQuery', { readTitle: async () => 'Backup deletion scope fixture' })
  const attachmentRoot = join(home, 'attachments', 'v1')
  services.set('attachments', {
    root: attachmentRoot,
    imageHostPath: ref => join(attachmentRoot, 'objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7)),
    fileHostPath: ref => join(attachmentRoot, 'files', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7), ref.name),
    async saveImage(ref) { return ref }, async saveFile(ref) { return ref },
  })
  services.set('webServer', { port: undefined })
  services.set('schedule', { async deleteSessionTasks(id) { assert.ok(records.has(id)); calls.push('schedule') } })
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
      settings: async () => (await success('cleanup-settings', undefined, 'GET')).settings,
      backup: async (options = {}) => (await success('create', { sessionId: primary.id, ...options })).backup,
      removeBackup: async (mode, path, options = {}) => mode === 'route'
        ? (await success('remove', { path, ...options })).removed
        : removeBackup(path, { ...paths, ctx, ...options }),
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
  paths.push(...uploadPaths)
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

for (const mode of ['route', 'direct']) {
  for (const cleanupOnDelete of [false, true]) for (const cleanupAttachmentsOnDelete of [false, true]) {
    for (const requested of [undefined, ...scopes]) {
      const scope = requested ?? 'session'
      test(`${mode} backup ${requested ?? 'omitted'} scope ignores settings generated=${cleanupOnDelete}, attachments=${cleanupAttachmentsOnDelete}`, () => fixture(async f => {
        const items = await f.bundle()
        const backup = await f.backup()
        const archived = await payloads(backup, items)
        await f.dropSession()
        const removed = await f.removeBackup(mode, backup.path, {
          ...(requested === undefined ? {} : { deletionScope: requested }),
          cleanupOnDelete: !cleansGenerated(scope), cleanupAttachmentsOnDelete: !cleansUploads(scope),
        })
        assert.equal(removed.deletionScope, scope)
        assert.equal(removed.path, backup.path)
        assert.equal(await exists(backup.path), false)
        for (const path of archived.paths) assert.equal(await exists(path), false, 'Removing any scope discards the backup payload')
        assert.equal(await exists(items.output), !cleansGenerated(scope))
        assert.equal(await exists(items.artifact.path), !cleansGenerated(scope))
        if (!cleansGenerated(scope)) {
          assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
          assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
          assert.equal((await f.artifacts.files(f.id))[0].id, items.artifact.id)
          assert.ok(!(removed.warnings ?? []).some(reason => /cleanup.*(?:disabled|setting.*off)/iu.test(reason)), 'An unselected generated category is not a cleanup-policy failure')
        }
        assert.equal(Object.hasOwn(removed, 'cleanup'), cleansGenerated(scope))
        assert.equal(Object.hasOwn(removed, 'attachments'), cleansUploads(scope))
        if (cleansGenerated(scope)) assert.equal(removed.cleanup.removed, 2)
        if (cleansUploads(scope)) assert.equal(removed.attachments.removed, 1)
        await assertUpload(items.upload, !cleansUploads(scope))
        const settings = await f.settings()
        assert.equal(settings.cleanupOnDelete, cleanupOnDelete)
        assert.equal(settings.cleanupAttachmentsOnDelete, cleanupAttachmentsOnDelete)
        assert.deepEqual(settings.pending, [])
        assert.deepEqual(settings.attachmentPending, [])
        await f.success('cleanup-settings', both)
        f.remount()
        const retry = await f.success('cleanup-retry', {})
        assert.deepEqual(retry.results, [], 'Enabling retry after backup removal cannot invent authorization')
        assert.equal(await exists(items.output), !cleansGenerated(scope))
        assert.equal(await exists(items.artifact.path), !cleansGenerated(scope))
        await assertUpload(items.upload, !cleansUploads(scope))
      }, { cleanupOnDelete, cleanupAttachmentsOnDelete }))
    }
  }

  test(`${mode} invalid backup scope fails before probing paths, services, or existing cleanup intent`, () => fixture(async f => {
    const items = await f.bundle()
    const backup = await f.backup()
    const archived = await payloads(backup, items)
    await f.artifacts.markPending(f.id)
    await f.uploads.capture(f.id, backup.path)
    const ledgers = [join(f.home, 'session-artifacts', 'registry', `${f.id}.json`), join(f.home, 'attachment-cleanup', 'registry', `${f.id}.json`)]
    const before = await Promise.all(ledgers.map(path => readFile(path, 'utf8')))
    const log = await readFile(f.log, 'utf8')
    const values = [null, false, true, 0, 1, '', 'ALL', 'generated ', 'unknown', [], ['all'], {}, { scope: 'all' }]
    if (mode === 'direct') values.push(Symbol('all'), 1n, NaN)
    f.calls.length = 0
    for (const deletionScope of values) for (const path of [backup.path, join(f.root, 'outside-backup-store')]) {
      if (mode === 'route') assertError(await f.request('remove', { path, deletionScope }), 400, 'session-backup/bad-request')
      else await assert.rejects(f.removeBackup(mode, path, { deletionScope }), { code: 'session-backup/bad-request' })
      assert.deepEqual(f.calls, [], 'Validation must precede all persistence and live-session probes')
      assert.deepEqual(await Promise.all(ledgers.map(path => readFile(path, 'utf8'))), before)
      assert.equal(await readFile(f.log, 'utf8'), log)
      assert.equal(await exists(backup.path), true)
      for (const path of archived.paths) assert.equal(await exists(path), true)
      assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
      await assertUpload(items.upload, true)
    }
  }, both))

  for (const source of ['memory', 'directory']) {
    test(`${mode} backup removal distinguishes ${source}-only session evidence from retained files`, () => fixture(async f => {
      const backup = await f.backup()
      if (source === 'memory') await f.remove(f.dir, { recursive: true })
      else f.live.delete(f.id)
      f.records.delete(f.id)
      const removed = await f.removeBackup(mode, backup.path, { deletionScope: 'generated' })
      assert.equal(await exists(backup.path), false)
      assert.deepEqual(removed.cleanupSkipped, { code: 'session-exists', source })
      assert.deepEqual(removed.warnings ?? [], [])
      assert.equal(removed.cleanup.retained, 0)
      assert.deepEqual(removed.cleanup.failed, [])
      assert.equal(source === 'memory' ? f.live.has(f.id) : await exists(f.dir), true)
    }, both))
  }

  test(`${mode} failed session verification stays a warning after successful empty-backup removal`, () => fixture(async f => {
    const backup = await f.backup()
    f.services.get('sessionPersistence').stat = async () => { throw new Error('fixture session state unreadable') }
    const removed = await f.removeBackup(mode, backup.path, { deletionScope: 'generated' })
    assert.equal(await exists(backup.path), false)
    assert.equal(await exists(f.log), true)
    assert.equal(removed.cleanupSkipped, undefined)
    assert.deepEqual(removed.warnings, ['fixture session state unreadable'])
    assert.equal(removed.cleanup.retained, 0)
  }, both))

  for (const state of ['missing', 'changed']) {
    test(`${mode} ${state} registered files are not reported as verified retained files`, () => fixture(async f => {
      const artifact = await f.services.get('sessionArtifacts').save(f.id, 'registered.txt', 'registered source bytes')
      const backup = await f.backup()
      if (state === 'missing') await f.remove(artifact.path)
      else await writeFile(await f.owned(artifact.path), 'changed source bytes', { mode: 0o600 })
      const removed = await f.removeBackup(mode, backup.path, { deletionScope: 'generated' })
      assert.equal(await exists(backup.path), false)
      assert.equal(await exists(f.log), true)
      assert.deepEqual(removed.cleanupSkipped, { code: 'session-exists', source: 'persistence' })
      assert.equal(removed.cleanup.referenced, 0)
      assert.equal(removed.cleanup.retained, state === 'missing' ? 0 : null)
      assert.equal(removed.cleanup.failed.length, state === 'missing' ? 0 : 1)
      if (state === 'missing') assert.equal(removed.cleanup.missing, 1)
      else assert.equal(await readFile(artifact.path, 'utf8'), 'changed source bytes')
      assert.equal((await f.artifacts.files(f.id))[0].id, artifact.id, 'Reporting does not rewrite ownership records')
    }, both))
  }

  test(`${mode} unreadable artifact inventory remains a failure alongside normal session protection`, () => fixture(async f => {
    const backup = await f.backup()
    const registry = join(f.home, 'session-artifacts', 'registry', `${f.id}.json`)
    await mkdir(dirname(registry), { recursive: true })
    await writeFile(await f.owned(registry), '{invalid fixture inventory', { mode: 0o600 })
    const removed = await f.removeBackup(mode, backup.path, { deletionScope: 'generated' })
    assert.equal(await exists(backup.path), false)
    assert.equal(await exists(f.log), true)
    assert.deepEqual(removed.cleanupSkipped, { code: 'session-exists', source: 'persistence' })
    assert.equal(removed.cleanup.retained, null, 'An unreadable inventory is unknown, never an empty inventory')
    assert.equal(removed.cleanup.failed.length, 1)
    assert.equal(await readFile(registry, 'utf8'), '{invalid fixture inventory')
  }, both))

  for (const deletionScope of scopes) {
    test(`${mode} ${deletionScope} empty backup removal reports skipped cleanup without inventing retained files or failures`, () => fixture(async f => {
      const backup = await f.backup()
      const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
      for (const key of ['generatedFiles', 'artifactFiles', 'attachmentFiles']) assert.equal(manifest[key].entries.length, 0)
      const log = await readFile(f.log, 'utf8')
      const removed = await f.removeBackup(mode, backup.path, { deletionScope })
      assert.equal(await exists(backup.path), false)
      assert.equal(await readFile(f.log, 'utf8'), log)
      assert.deepEqual(removed.warnings ?? [], [])
      assert.deepEqual(removed.cleanupSkipped, { code: 'session-exists', source: 'persistence' })
      if (cleansGenerated(deletionScope)) {
        assert.equal(removed.cleanup.removed, 0)
        assert.equal(removed.cleanup.retained, 0)
        assert.deepEqual(removed.cleanup.failed, [])
      }
    }, both))

    test(`${mode} ${deletionScope} backup removal preserves the persisted live session and all its source files`, () => fixture(async f => {
      const items = await f.bundle()
      const backup = await f.backup()
      const log = await readFile(f.log, 'utf8')
      const removed = await f.removeBackup(mode, backup.path, { deletionScope })
      assert.equal(removed.deletionScope, deletionScope)
      assert.equal(await exists(backup.path), false)
      assert.equal(await readFile(f.log, 'utf8'), log)
      assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
      await assertUpload(items.upload, true)
      assert.equal((await f.artifacts.files(f.id))[0].id, items.artifact.id)
      assert.deepEqual(removed.cleanupSkipped, { code: 'session-exists', source: 'persistence' })
      assert.deepEqual(removed.warnings ?? [], [])
      if (cleansGenerated(deletionScope)) {
        assert.match(removed.retainedReason, /still exists/)
        assert.equal(removed.cleanup.retained, 1, 'Only the verified registered-object inventory is counted here')
        assert.deepEqual(removed.cleanup.failed, [])
      }
      if (cleansUploads(deletionScope)) assert.equal(removed.attachments.retained, 1)
      await f.success('cleanup-retry', {})
      assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
      await assertUpload(items.upload, true)
    }, both))
  }

  for (const deletionScope of ['session', 'generated', 'attachments']) {
    test(`${mode} narrowing old all intent to ${deletionScope} revokes unselected categories before post-removal retry`, () => fixture(async f => {
      const items = await f.bundle()
      const backup = await f.backup()
      await f.artifacts.markPending(f.id)
      await f.uploads.capture(f.id, backup.path)
      assert.deepEqual(await f.artifacts.pending(), [{ sessionId: f.id, count: 1 }])
      assert.deepEqual(await f.uploads.pending(), [{ sessionId: f.id, count: 1 }])
      const removed = await f.removeBackup(mode, backup.path, { deletionScope })
      assert.equal(removed.deletionScope, deletionScope)
      assert.equal(await exists(backup.path), false)
      assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
      assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
      await assertUpload(items.upload, true)
      assert.deepEqual(await f.artifacts.pending(), cleansGenerated(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [])
      assert.deepEqual(await f.uploads.pending(), cleansUploads(deletionScope) ? [{ sessionId: f.id, count: 1 }] : [])
      await f.dropSession()
      f.remount()
      const retry = await f.success('cleanup-retry', {})
      if (!cleansGenerated(deletionScope)) {
        assert.ok(retry.results.every(row => row.kind === 'attachments'))
        assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
        assert.equal((await f.artifacts.files(f.id))[0].id, items.artifact.id)
      } else assert.equal(await exists(items.artifact.path), false)
      assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes', 'Retry cannot rediscover an unregistered source from a deleted backup')
      await assertUpload(items.upload, !cleansUploads(deletionScope))
      assert.deepEqual(retry.settings.pending, [])
      assert.deepEqual(retry.settings.attachmentPending, [])
      if (deletionScope === 'session') assert.deepEqual(retry.results, [])
    }, both))
  }

  test(`${mode} all backup removal retains changed sources and uploads referenced by another session`, () => fixture(async f => {
    const items = await f.bundle()
    const backup = await f.backup()
    const other = await f.add([presented(items.output), { type: 'user/message', data: { content: [items.upload.ref] } }])
    await writeFile(await f.owned(items.artifact.path), 'user replaced registered bytes', { mode: 0o600 })
    await f.dropSession()
    const otherLog = await readFile(other.log, 'utf8')
    const removed = await f.removeBackup(mode, backup.path, { deletionScope: 'all' })
    assert.equal(removed.cleanup.removed, 0)
    assert.ok(removed.cleanup.retained >= 2)
    assert.ok(removed.cleanup.failed.length > 0)
    assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
    assert.equal(await readFile(items.artifact.path, 'utf8'), 'user replaced registered bytes')
    assert.equal(removed.attachments.removed, 0)
    assert.equal(removed.attachments.retained, 1)
    await assertUpload(items.upload, true)
    assert.equal(await readFile(other.log, 'utf8'), otherLog)
    assert.equal(f.live.has(other.id), true)
    await f.success('cleanup-retry', {})
    assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
    assert.equal(await readFile(items.artifact.path, 'utf8'), 'user replaced registered bytes')
    await assertUpload(items.upload, true)
  }, both))

  test(`${mode} all backup removal preserves another backup's generated sources, upload references and payloads`, () => fixture(async f => {
    const items = await f.bundle()
    const first = await f.backup({ beforeDelete: false })
    await f.append({ type: 'fixture/later-event' })
    const second = await f.backup({ beforeDelete: false })
    assert.notEqual(first.path, second.path)
    const remaining = await payloads(second, items)
    await f.dropSession()
    const removed = await f.removeBackup(mode, first.path, { deletionScope: 'all' })
    assert.equal(removed.attachments.removed, 0)
    assert.equal(removed.attachments.retained, 1)
    assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
    await assertUpload(items.upload, true)
    assert.equal(await exists(second.path), true)
    for (const path of remaining.paths) assert.equal(await exists(path), true)
    await f.success('cleanup-retry', {})
    assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes', 'Removing one copy must not queue source cleanup past the remaining backup')
    await assertUpload(items.upload, true)
    await payloads(second, items)
  }, both))
}

test('restoring the retained backup recovers generated files at original paths and artifacts under their original IDs', () => fixture(async f => {
  const items = await f.bundle()
  const { deleted } = await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  assert.equal(deleted.cleanup.removed, 2)
  const [backup] = await f.backups()
  await payloads(backup, items)
  assert.equal(await exists(items.output), false)
  assert.equal(await exists(items.artifact.path), false)
  await assertUpload(items.upload, true)
  const { restored } = await f.success('restore', { path: backup.path })
  assert.equal(restored.sessionId, f.id)
  assert.equal(restored.target, f.dir)
  assert.equal(restored.backupConsumed, true)
  assert.deepEqual(restored.generatedFiles, { restored: 1, existing: 0 })
  assert.deepEqual(restored.artifactFiles, { restored: 1, existing: 0 })
  assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
  assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
  const [registered] = await f.artifacts.files(f.id)
  assert.equal(registered.id, items.artifact.id)
  assert.deepEqual(registered.paths, [items.artifact.path])
  assert.equal(await exists(f.log), true)
  await assertUpload(items.upload, true)
  await f.success('cleanup-retry', {})
  assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
  assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
  await assertUpload(items.upload, true)
}, both))

test('read-only contents route lists sanitized snapshot categories and reports legacy gaps honestly', () => fixture(async f => {
  const items = await f.bundle()
  const backup = await f.backup()
  const { contents } = await f.success('contents', { path: backup.path })
  assert.equal(contents.available, true)
  assert.deepEqual(contents.declared, { generated: true, artifacts: true, attachments: true })
  assert.deepEqual(contents.includedCounts, { generated: 1, artifacts: 1, attachments: 1 })
  assert.ok(contents.items.some(item => item.category === 'generated' && item.names.includes('report.txt')))
  assert.ok(contents.items.some(item => item.category === 'artifacts' && item.names.includes('registered.txt')))
  assert.ok(contents.items.some(item => item.category === 'attachments' && item.names.includes('upload.txt')))
  for (const path of [items.output, items.artifact.path, items.upload.path, items.upload.original]) {
    assert.equal(JSON.stringify(contents).includes(path), false, 'display data must not disclose or use raw mutation paths')
  }
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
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

test('v4 backup restores missing DSH image and file copies plus every recorded filename alias before consuming the backup', () => fixture(async f => {
  const items = await f.bundle()
  const secondName = 'second-upload-name.txt'
  const image = await f.upload('image bytes retained inside the backup', 'image')
  await f.append({ type: 'user/message', data: { content: [image.ref, { ...items.upload.ref, name: secondName }] } })
  const secondAlias = join(dirname(items.upload.aliases[0]), secondName)
  await link(await f.owned(items.upload.path), await f.owned(secondAlias))
  items.upload.aliases.push(secondAlias)
  const { deleted } = await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  assert.equal(deleted.attachments.removed, 0)
  assert.equal(deleted.attachments.retained, 2)
  const [backup] = await f.backups()
  assert.equal(backup.version, 4)
  assert.deepEqual(backup.payloads, { generated: true, artifacts: true, attachments: true }, 'The actual list route declares the v4 payload capabilities')
  const { manifest } = await payloads(backup, items)
  assert.equal(manifest.attachmentFiles.entries.length, 2)
  for (const item of [items.upload, image]) {
    for (const path of [item.path, ...item.aliases]) await f.remove(path)
    assert.equal(await readFile(item.original, 'utf8'), item.data)
  }
  const { restored } = await f.success('restore', { path: backup.path })
  assert.equal(restored.sessionId, f.id)
  assert.equal(restored.backupConsumed, true)
  assert.equal(restored.attachmentFiles.restored, 2)
  assert.equal(restored.attachmentFiles.existing, 0)
  assert.equal(restored.attachmentFiles.legacy, false)
  await assertUpload(items.upload, true)
  await assertUpload(image, true)
  assert.equal(await readFile(items.output, 'utf8'), 'presented source bytes')
  assert.equal(await readFile(items.artifact.path, 'utf8'), 'registered source bytes')
  const [registered] = await f.artifacts.files(f.id)
  assert.equal(registered.id, items.artifact.id)
  assert.deepEqual(registered.paths, [items.artifact.path])
  assert.equal(await exists(join(f.dir, '.attachment-files')), false, 'Internal payloads are not copied into the restored session log directory')
  assert.equal(await exists(backup.path), false)
  await f.success('cleanup-retry', {})
  await assertUpload(items.upload, true)
  await assertUpload(image, true)
}, both))

test('corrupt v4 attachment payload refuses restore before writing logs or other missing sources and retains the backup', () => fixture(async f => {
  const items = await f.bundle()
  await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  const [backup] = await f.backups()
  const { manifest } = await payloads(backup, items)
  const entry = manifest.attachmentFiles.entries[0]
  assert.ok(entry)
  const payload = join(backup.path, entry.payload)
  await writeFile(await f.owned(payload), 'corrupt archived attachment', { mode: 0o600 })
  for (const path of [items.upload.path, ...items.upload.aliases]) await f.remove(path)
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
  delete manifest.attachmentFiles
  await writeFile(await f.owned(manifestPath), line(manifest), { mode: 0o600 })
  await f.dropSession()
  await f.remove(output)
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
