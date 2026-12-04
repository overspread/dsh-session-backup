/** Backup-retention lifecycle regressions. Every mutation stays in one verified temporary fixture. */
import assert from 'node:assert/strict'
import test from 'node:test'
import fsPromises, { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply, removeBackup } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'

const PREFIX = 'dsh-backup-retention-'
const API = '/api/session.backup'
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const line = value => `${JSON.stringify(value)}\n`
const artifactRef = (id, artifact) => ({ sessionId: id, source: 'artifacts', id: artifact.id })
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
    assert.equal(await realpath(ancestor), ancestor, 'A fixture mutation must not follow a redirected ancestor')
    return target
  }
  const remove = async (path, options = {}) => rm(await owned(path), options)
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  await mkdir(home, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  const paths = {
    home,
    sessionsRoot: join(home, 'sessions'),
    backupRoot: join(home, 'backups', 'sessions'),
    storagesRoot: join(home, 'storages'),
  }
  const records = new Map()
  const live = new Map()
  const members = new Set()
  const services = new Map()
  const routes = new Map()
  const effects = []
  const warnings = []
  const cacheCalls = { spill: [], projection: [], workspace: [] }
  const state = { statError: null, beforeFlush: null }
  const createSession = async () => {
    const id = `session-${randomUUID()}`
    const dir = join(paths.sessionsRoot, 'fixture-project', id)
    const log = join(dir, 'session.v4.jsonl')
    const spill = join(home, 'spill-fixture', id)
    const projection = join(paths.storagesRoot, 'session_projcache', 'sessions', `${id}.json`)
    await mkdir(dir, { recursive: true })
    await mkdir(spill, { recursive: true })
    await mkdir(dirname(projection), { recursive: true })
    await writeFile(log, line({ type: 'session', id, cwd: workspace }), { mode: 0o600 })
    await writeFile(join(spill, 'result.txt'), 'cached tool result', { mode: 0o600 })
    await writeFile(projection, '{}\n', { mode: 0o600 })
    const record = { id, dir, log, spill, projection }
    records.set(id, record)
    live.set(id, { id, seq: 0 })
    members.add(id)
    return record
  }
  const primary = await createSession()
  const persistence = {
    config: { root: paths.sessionsRoot },
    async stat(id) {
      if (state.statError) throw state.statError
      const record = records.get(id)
      return record && await exists(record.log) ? { header: { id, cwd: workspace } } : undefined
    },
    async list() {
      const result = []
      for (const record of records.values()) {
        if (await exists(record.log)) result.push({ header: { id: record.id, cwd: workspace } })
      }
      return result
    },
    async open(id) {
      assert.ok(records.has(id), 'Lease and public read probes address fixture sessions only')
      return {
        header: { id, cwd: workspace },
        async read(offset, limit) {
          const events = (await readFile(records.get(id).log, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).slice(1)
          return { events: events.slice(offset, offset + limit) }
        },
        close: async () => {},
      }
    },
    async remove(id) {
      const record = records.get(id)
      assert.ok(record, 'Native removal addresses fixture sessions only')
      await remove(record.dir, { recursive: true })
    },
  }
  const sessions = {
    get: id => live.get(id),
    list: () => [...live.values()],
    async flush(session) {
      assert.ok(records.has(session.id))
      await state.beforeFlush?.(session)
    },
    store: { get: id => live.has(id) ? { detach: () => live.delete(id) } : undefined },
  }
  const workspaceRecord = {
    id: 'fixture-workspace', path: workspace,
    get sessionIds() { return [...members] },
    async attachSession(id) { assert.ok(await persistence.stat(id)); members.add(id) },
  }
  services.set('sessionPersistence', persistence)
  services.set('sessions', sessions)
  services.set('sessionQuery', { readTitle: async id => records.has(id) ? 'Fixture session' : undefined })
  services.set('workspaceRegistry', {
    list: () => [workspaceRecord],
    async readSessionHeader(id) {
      assert.ok(await persistence.stat(id))
      return { id, cwd: workspace }
    },
    async pinSession(id) { assert.ok(members.has(id)) },
    async unaccountSession(id) { cacheCalls.workspace.push(id); members.delete(id) },
  })
  services.set('spillStore', { async removeSession(id) {
    const record = records.get(id)
    assert.ok(record)
    cacheCalls.spill.push(id)
    await remove(record.spill, { recursive: true, force: true })
  } })
  services.set('sessionProjectionCache', { async invalidate(id) {
    const record = records.get(id)
    assert.ok(record)
    cacheCalls.projection.push(id)
    await remove(record.projection, { force: true })
  } })
  const attachmentRoot = join(home, 'attachments', 'v1')
  services.set('attachments', {
    root: attachmentRoot,
    imageHostPath: ref => join(attachmentRoot, 'objects', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7)),
    fileHostPath: ref => join(attachmentRoot, 'files', ref.attachmentId.slice(7, 9), ref.attachmentId.slice(7), ref.name),
  })
  services.set('webServer', { port: undefined })
  const entry = { id: `retention-fixture-${randomUUID()}`, config: { home, ...flags } }
  services.set('configEditor', { async edit(target, update) {
    assert.equal(target, entry)
    entry.config = update(structuredClone(entry.config))
  } })
  const ctx = {
    fiber: { entry },
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    logger: { warn: value => warnings.push(String(value)), error: value => warnings.push(String(value)) },
    waterfall: async () => [], parallel: async () => {}, emit() {},
    effect(runEffect) { effects.push(runEffect()) },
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
    return { status: response.status, data: await response.json() }
  }
  const success = async (action, body, method) => {
    const result = await request(action, body, method)
    assert.equal(result.status, 200, JSON.stringify(result.data))
    return result.data
  }
  const upload = async (data = 'fixture upload') => {
    const sha256 = createHash('sha256').update(data).digest('hex')
    const ref = { attachmentId: `sha256:${sha256}`, bytes: Buffer.byteLength(data), mediaType: 'image/png', width: 1, height: 1 }
    const path = join(attachmentRoot, 'objects', sha256.slice(0, 2), sha256)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, data, { mode: 0o600 })
    return { path, ref }
  }
  const store = new SessionArtifactStore(home)
  try {
    await run({
      ...primary, root, home, workspace, paths, ctx, services, state, live, members, warnings, cacheCalls,
      owned, remove, createSession, request, success, upload, store, remount,
      attach: (item, record = primary) => appendFile(record.log, line({ historical: { request: { content: [item.ref] } } })),
      save: (name = 'generated.txt', data = 'fixture artifact') => services.get('sessionArtifacts').save(primary.id, name, data),
      backups: async () => (await success('list', undefined, 'GET')).backups,
      settings: async () => (await success('cleanup-settings', undefined, 'GET')).settings,
    })
  } finally {
    for (const dispose of effects.splice(0)) dispose?.()
    await rm(await verifyRoot(), { recursive: true, force: true })
  }
}

async function assertPayload(f, backup, artifact, data = 'fixture artifact') {
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.version, 4)
  const entry = manifest.artifactFiles.entries.find(entry => entry.id === artifact.id)
  assert.ok(entry, 'the backup preserves the registered artifact id')
  assert.equal(entry.payload, `.artifact-files/${artifact.id}`)
  assert.equal(entry.bytes, artifact.bytes)
  assert.equal(entry.sha256, createHash('sha256').update(data).digest('hex'))
  await f.store.validateBackup(f.id, backup.path, manifest.artifactFiles)
  const path = join(backup.path, entry.payload)
  assert.deepEqual(await readFile(path), Buffer.from(data))
  return path
}

/** Keep a real source to exercise fail-closed retry paths independently of successful automatic cleanup. */
async function deleteWithoutCleanup(f) {
  await f.success('cleanup-settings', { cleanupOnDelete: false })
  f.remount()
  await f.success('delete', { sessionId: f.id, deletionScope: 'session' })
  await f.success('cleanup-settings', { cleanupOnDelete: true })
  f.remount()
  await f.store.markPending(f.id)
}

async function assertCaches(f, retained) {
  assert.equal(await exists(f.spill), retained, 'Spill cache follows backup/live retention')
  assert.equal(await exists(f.projection), retained, 'Projection cache follows backup/live retention')
}

/** Inject only a fixture backup-directory read failure; never change permissions or user data. */
async function withUnreadableDirectory(path, run) {
  const original = fsPromises.readdir
  let calls = 0
  fsPromises.readdir = async (target, ...args) => {
    if (typeof target === 'string' && resolve(target) === resolve(path)) {
      calls += 1
      throw Object.assign(new Error('Injected fixture backup-directory read failure'), { code: 'EACCES' })
    }
    return await original(target, ...args)
  }
  syncBuiltinESMExports()
  try { await run(); assert.ok(calls > 0, 'The retention check attempted the protected directory') }
  finally { fsPromises.readdir = original; syncBuiltinESMExports() }
}

const both = { cleanupOnDelete: true, cleanupAttachmentsOnDelete: true }

test('automatic deletion archives artifacts while retaining uploads and derived caches', () => fixture(async f => {
  const artifact = await f.save()
  const upload = await f.upload()
  await f.attach(upload)
  const { deleted } = await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  assert.equal(await exists(f.log), false)
  assert.equal(f.members.has(f.id), false, 'Workspace membership is removed immediately')
  assert.deepEqual(f.cacheCalls.workspace, [f.id])
  assert.deepEqual(f.cacheCalls.spill, [])
  assert.deepEqual(f.cacheCalls.projection, [])
  const [backup] = await f.backups()
  const payload = await assertPayload(f, backup, artifact)
  assert.deepEqual(deleted.cleanup, { removed: 1, bytes: artifact.bytes, retained: 0, failed: [] })
  assert.equal(deleted.attachments.removed, 0)
  assert.equal(await exists(artifact.path), false)
  assert.equal(await exists(join(f.home, 'session-artifacts', 'registry', `${f.id}.json`)), false)
  assert.equal(await exists(upload.path), true)
  assert.deepEqual((await f.settings()).pending, [])
  const detail = await f.success('cleanup-files', { sessionId: f.id })
  const row = detail.files.find(file => file.id === artifact.id)
  assert.equal(row.status, 'backup-only')
  assert.equal(row.readOnly, true)
  assert.equal(row.available, true)
  assert.deepEqual(row.paths, [payload])
  assert.equal((await f.request('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })).status, 409, 'backup-only rows cannot be selected for object removal')
  await f.success('cleanup-retry', {})
  await assertPayload(f, backup, artifact)
  assert.equal(await exists(artifact.path), false)
  assert.equal(await exists(upload.path), true)
  await assertCaches(f, true)
}, both))

test('removing the last backup with all scope reclaims eligible files and derived caches but preserves originals', () => fixture(async f => {
  const artifact = await f.save()
  const upload = await f.upload()
  const unregistered = await f.upload('unregistered original upload')
  const original = join(f.workspace, 'original.txt')
  await writeFile(original, 'user original', { mode: 0o600 })
  await f.attach(upload)
  await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  const [backup] = await f.backups()
  const payload = await assertPayload(f, backup, artifact)
  const { removed } = await f.success('remove', { path: backup.path, deletionScope: 'all' })
  assert.equal(await exists(backup.path), false)
  assert.equal(await exists(payload), false, 'backup removal discards its archived bytes')
  assert.equal(removed.cleanup.removed, 0, 'the registered object was already collected after session deletion')
  assert.equal(removed.attachments.removed, 1)
  assert.equal(await exists(artifact.path), false)
  assert.equal(await exists(upload.path), false)
  assert.equal(await exists(unregistered.path), true)
  assert.equal(await readFile(original, 'utf8'), 'user original')
  assert.deepEqual((await f.settings()).pending, [])
  assert.deepEqual((await f.settings()).attachmentPending, [])
  await assertCaches(f, false)
}, both))

test('multiple backups hold independent artifact payloads while uploads and caches wait for the final copy', () => fixture(async f => {
  const artifact = await f.save()
  const upload = await f.upload()
  await f.attach(upload)
  const first = (await f.success('create', { sessionId: f.id, beforeDelete: false })).backup
  await appendFile(f.log, line({ type: 'later event' }))
  const second = (await f.success('create', { sessionId: f.id, beforeDelete: false })).backup
  assert.notEqual(first.path, second.path)
  const firstPayload = await assertPayload(f, first, artifact)
  const secondPayload = await assertPayload(f, second, artifact)
  await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  assert.equal((await f.backups()).length, 2)
  assert.equal(await exists(artifact.path), false)
  const { removed: retained } = await f.success('remove', { path: first.path, deletionScope: 'all' })
  assert.equal(retained.cleanup.removed, 0)
  assert.equal(retained.cleanup.retained, 0, 'the remaining backup protects caches without retaining an already-collected object')
  assert.equal(typeof retained.retainedReason, 'string')
  assert.ok(retained.retainedReason.length > 0)
  assert.deepEqual(retained.cleanupSkipped, { code: 'retained-backup' })
  assert.deepEqual(retained.warnings ?? [], [], 'another backup is normal protection, not a failed cleanup')
  assert.equal(await exists(firstPayload), false)
  assert.equal(await exists(secondPayload), true)
  await assertPayload(f, second, artifact)
  assert.equal(await exists(upload.path), true)
  await assertCaches(f, true)
  await f.success('remove', { path: second.path, deletionScope: 'all' })
  assert.equal(await exists(secondPayload), false)
  assert.equal(await exists(artifact.path), false)
  assert.equal(await exists(upload.path), false)
  await assertCaches(f, false)
}, both))

test('restore consumes the backup and its persisted live session continues to protect files and caches', () => fixture(async f => {
  const artifact = await f.save()
  const upload = await f.upload()
  await f.attach(upload)
  await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  const [backup] = await f.backups()
  await assertPayload(f, backup, artifact)
  assert.equal(await exists(artifact.path), false, 'restoration recovers a collected source from its payload')
  const { restored } = await f.success('restore', { path: backup.path })
  assert.equal(restored.backupConsumed, true)
  assert.deepEqual(restored.artifactFiles, { restored: 1, existing: 0 })
  const [registered] = await f.store.files(f.id)
  assert.equal(registered.id, artifact.id)
  assert.deepEqual(registered.paths, [artifact.path])
  assert.equal(await readFile(artifact.path, 'utf8'), 'fixture artifact')
  assert.equal(await exists(f.log), true)
  assert.deepEqual((await f.settings()).pending, [])
  await f.success('cleanup-retry', {})
  const fresh = (await f.success('create', { sessionId: f.id })).backup
  const { removed } = await f.success('remove', { path: fresh.path, deletionScope: 'generated' })
  assert.equal(removed.cleanup.removed, 0)
  assert.equal(removed.cleanup.retained, 1, 'a persisted live session reports its protected artifact count')
  assert.match(removed.retainedReason, /still exists/)
  assert.deepEqual(removed.cleanupSkipped, { code: 'session-exists', source: 'persistence' })
  assert.deepEqual(removed.warnings ?? [], [], 'a live session is normal protection, not a failed cleanup')
  assert.equal((await f.backups()).length, 0)
  assert.equal(await exists(artifact.path), true)
  assert.equal(await exists(upload.path), true)
  await assertCaches(f, true)
}, both))

test('default-off file settings ignore request overrides while final-backup deletion still clears derived caches', () => fixture(async f => {
  const artifact = await f.save()
  const upload = await f.upload()
  await f.attach(upload)
  await f.success('delete', { sessionId: f.id, cleanupOnDelete: true, cleanupAttachmentsOnDelete: true })
  await assertCaches(f, true)
  const [backup] = await f.backups()
  const payload = await assertPayload(f, backup, artifact)
  assert.equal((await f.store.files(f.id))[0].id, artifact.id, 'disabled cleanup preserves the registry together with its source')
  const { removed } = await f.success('remove', { path: backup.path, cleanupOnDelete: true, cleanupAttachmentsOnDelete: true })
  assert.equal(await exists(payload), false)
  assert.equal((await f.store.files(f.id))[0].id, artifact.id)
  assert.equal(Object.hasOwn(removed, 'cleanup'), false)
  assert.equal(Object.hasOwn(removed, 'attachments'), false)
  assert.equal(await exists(artifact.path), true)
  assert.equal(await exists(upload.path), true)
  assert.deepEqual((await f.settings()).pending, [])
  assert.equal((await f.request('cleanup-retry', {})).status, 409)
  await assertCaches(f, false)
}))

for (const [label, flags] of [
  ['artifact-only', { cleanupOnDelete: true, cleanupAttachmentsOnDelete: false }],
  ['upload-only', { cleanupOnDelete: false, cleanupAttachmentsOnDelete: true }],
]) {
  test(`${label} explicit scope selects only its file category when the final backup is removed`, () => fixture(async f => {
    const artifact = await f.save()
    const upload = await f.upload()
    await f.attach(upload)
    await f.success('delete', { sessionId: f.id, deletionScope: 'session' })
    const [backup] = await f.backups()
    await f.success('remove', { path: backup.path, deletionScope: flags.cleanupOnDelete ? 'generated' : 'attachments' })
    assert.equal(await exists(artifact.path), !flags.cleanupOnDelete)
    assert.equal(await exists(upload.path), !flags.cleanupAttachmentsOnDelete)
    await assertCaches(f, false)
  }, flags))
}

for (const scope of ['selected', 'all']) {
  test(`manual ${scope} removal requires confirmation and keeps the archived payload`, () => fixture(async f => {
    const artifact = await f.save()
    const { backup } = await f.success('create', { sessionId: f.id })
    const payload = await assertPayload(f, backup, artifact)
    const detail = await f.success('cleanup-files', { sessionId: f.id })
    assert.equal(detail.files.find(file => file.id === artifact.id).status, 'backed-up')
    const { plan } = await f.success('cleanup-remove-preview', { scope, ...(scope === 'selected' ? { items: [artifactRef(f.id, artifact)] } : {}) })
    assert.equal(plan.files.find(file => file.id === artifact.id).status, 'backed-up')
    assert.equal((await f.request('cleanup-remove', { token: plan.token })).status, 400, 'a preview token alone cannot authorize removal')
    assert.equal(await exists(artifact.path), true)
    const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
    assert.equal(result.removed, 1)
    assert.equal(result.retained, 0)
    assert.equal(await exists(artifact.path), false)
    assert.equal(await exists(f.log), true)
    await assertPayload(f, backup, artifact)
    const row = (await f.success('cleanup-files', { sessionId: f.id })).files.find(file => file.id === artifact.id)
    assert.equal(row.status, 'backup-only')
    assert.equal(row.readOnly, true)
    assert.deepEqual(row.paths, [payload])
    assert.equal((await f.request('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })).status, 409)
    assert.deepEqual((await f.settings()).pending, [])
  }))
}

test('a backup created after the manual preview invalidates its snapshot before confirmation unlinks', () => fixture(async f => {
  const artifact = await f.save()
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })
  const { backup } = await f.success('create', { sessionId: f.id })
  const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.equal(await exists(artifact.path), true)
  await assertPayload(f, backup, artifact)
  const { plan: fresh } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })
  assert.equal((await f.success('cleanup-remove', { token: fresh.token, confirmed: true })).result.removed, 1)
  assert.equal(await exists(artifact.path), false)
  await assertPayload(f, backup, artifact)
}))

test('manual removal without a backup still allows a live session and disabled automatic settings', () => fixture(async f => {
  const artifact = await f.save()
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })
  const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(result.removed, 1)
  assert.equal(await exists(artifact.path), false)
  assert.equal(await exists(f.log), true)
  assert.deepEqual((await f.settings()).pending, [])
  await assertCaches(f, true)
}))

test('a valid legacy backup without artifact payloads retains its registered objects until removal', () => fixture(async f => {
  const artifact = await f.save()
  await deleteWithoutCleanup(f)
  const [backup] = await f.backups()
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.version = 2
  delete manifest.artifactFiles
  delete manifest.generatedFiles
  await f.remove(join(backup.path, '.artifact-files'), { recursive: true })
  await writeFile(await f.owned(manifestPath), `${JSON.stringify(manifest)}\n`, { mode: 0o600 })
  const retry = await f.success('cleanup-retry', {})
  const result = retry.results.find(row => row.sessionId === f.id && row.kind !== 'attachments')
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.match(result.failed[0].reason, /verified payload/)
  assert.equal(await readFile(artifact.path, 'utf8'), 'fixture artifact')
  assert.equal((await f.store.files(f.id))[0].id, artifact.id)
  await assertCaches(f, true)
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })
  assert.equal((await f.success('cleanup-remove', { token: plan.token, confirmed: true })).result.removed, 0)
  assert.equal(await exists(artifact.path), true)
  await f.success('remove', { path: backup.path, deletionScope: 'generated' })
  assert.equal(await exists(artifact.path), false)
  await assertCaches(f, false)
}, { cleanupOnDelete: true }))

test('a backup directory without a manifest protects unarchived registered artifacts and caches until explicitly removed', () => fixture(async f => {
  const artifact = await f.save()
  await deleteWithoutCleanup(f)
  const [backup] = await f.backups()
  const legacy = join(dirname(backup.path), 'legacy-without-manifest')
  await mkdir(await f.owned(legacy))
  await writeFile(join(legacy, 'notes.txt'), 'retained legacy backup', { mode: 0o600 })
  await f.success('remove', { path: backup.path, deletionScope: 'generated' })
  await f.success('cleanup-retry', {})
  assert.equal(await exists(artifact.path), true)
  await assertCaches(f, true)
  await f.success('remove', { path: legacy, deletionScope: 'generated' })
  assert.equal(await exists(artifact.path), false)
  await assertCaches(f, false)
}, { cleanupOnDelete: true }))

test('a symlinked backup group fails closed for retry and a previously approved manual removal', () => fixture(async f => {
  const artifact = await f.save()
  await deleteWithoutCleanup(f)
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })
  const group = join(f.paths.backupRoot, f.id)
  const relocated = join(f.root, 'retained-group')
  await rename(await f.owned(group), await f.owned(relocated))
  await symlink(relocated, await f.owned(group))
  await f.success('cleanup-retry', {})
  const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.equal(await exists(artifact.path), true)
  await assertCaches(f, true)
}, { cleanupOnDelete: true }))

test('an unreadable backup group is never interpreted as an empty backup group', () => fixture(async f => {
  const artifact = await f.save()
  await deleteWithoutCleanup(f)
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })
  await withUnreadableDirectory(join(f.paths.backupRoot, f.id), async () => {
    await f.success('cleanup-retry', {})
    const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
    assert.equal(result.removed, 0)
    assert.equal(result.retained, 1)
    assert.equal(await exists(artifact.path), true)
    await assertCaches(f, true)
  })
}, { cleanupOnDelete: true }))

test('filesystem-only backup removal cannot automatically collect registered artifacts or caches without a Host context', () => fixture(async f => {
  const artifact = await f.save()
  await deleteWithoutCleanup(f)
  const [backup] = await f.backups()
  await removeBackup(backup.path, { ...f.paths, deletionScope: 'generated', cleanupOnDelete: true })
  assert.equal(await exists(backup.path), false)
  assert.equal(await exists(artifact.path), true)
  assert.deepEqual((await f.settings()).pending, [{ sessionId: f.id, count: 1 }])
  await assertCaches(f, true)
}, { cleanupOnDelete: true }))

test('a failed live-session absence probe retains registered artifacts and caches after the last backup is removed', () => fixture(async f => {
  const artifact = await f.save()
  await deleteWithoutCleanup(f)
  const [backup] = await f.backups()
  f.state.statError = new Error('Injected fixture persistence failure')
  await f.success('remove', { path: backup.path, deletionScope: 'generated' })
  assert.equal(await exists(backup.path), false, 'A follow-up cleanup refusal cannot disguise successful backup removal')
  assert.equal(await exists(artifact.path), true)
  await assertCaches(f, true)
}, { cleanupOnDelete: true }))

test('shared uploads survive final-backup removal while unrelated-session resources remain intact', () => fixture(async f => {
  const artifact = await f.save()
  const upload = await f.upload('shared upload')
  const other = await f.createSession()
  await f.attach(upload)
  await f.attach(upload, other)
  await f.success('delete', { sessionId: f.id, deletionScope: 'all' })
  const [backup] = await f.backups()
  await f.success('remove', { path: backup.path, deletionScope: 'all' })
  assert.equal(await exists(artifact.path), false)
  assert.equal(await exists(upload.path), true)
  assert.equal(await exists(other.log), true)
  assert.equal(await exists(other.spill), true)
  assert.equal(await exists(other.projection), true)
  assert.equal(f.members.has(other.id), true)
  await assertCaches(f, false)
}, both))

test('manual artifact confirmation waits for a same-group backup and then removes only the archived source', { timeout: 15000 }, () => fixture(async f => {
  const artifact = await f.save()
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(f.id, artifact)] })
  const entered = deferred()
  const release = deferred()
  f.state.beforeFlush = async () => { entered.resolve(); await release.promise }
  let backingUp
  let removing
  let timer
  try {
    backingUp = f.success('create', { sessionId: f.id })
    await entered.promise
    removing = f.success('cleanup-remove', { token: plan.token, confirmed: true })
    const early = await Promise.race([
      removing.then(() => 'settled'),
      new Promise(done => { timer = setTimeout(() => done('waiting'), 100) }),
    ])
    assert.equal(early, 'waiting', 'The manual unlink cannot bypass the backup-group lock')
    assert.equal(await exists(artifact.path), true)
    release.resolve()
    const [{ backup }, { result }] = await Promise.all([backingUp, removing])
    assert.equal(result.removed, 1)
    assert.equal(result.retained, 0)
    assert.equal((await f.backups()).length, 1)
    assert.equal(await exists(artifact.path), false)
    await assertPayload(f, backup, artifact)
  } finally {
    clearTimeout(timer)
    release.resolve()
    await Promise.allSettled([backingUp, removing].filter(Boolean))
  }
}))
