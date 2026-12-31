import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { realpathSync } from 'node:fs'
import test from 'node:test'
import { SESSION_TRASH_RETENTION_MS, SessionTrashStore, trashPathPlan } from '../session-trash.js'
import { trashFilesystem } from '../trash-filesystem.js'

function fixture(run) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-session-trash-'))
  let now = 1000
  const trash = join(root, 'trash')
  const store = new SessionTrashStore(trash, { now: () => now })
  const start = (scope = 'all') => store.begin([{ sessionId: 'session-fixture' }], scope)
  const file = (name, contents = name) => {
    const path = join(root, name)
    writeFileSync(path, contents, { mode: 0o600 })
    return path
  }
  const commit = (entry, rows) => store.commit(entry, rows.map(([path, category]) => trashPathPlan(path, category)), () => {})
  try { return run({ root, trash, store, start, file, commit, advance: ms => { now += ms } }) }
  finally { rmSync(root, { recursive: true, force: true }) }
}

for (const scope of ['session', 'attachments', 'generated', 'all']) {
  test('round trip with ' + scope, () => fixture(({ store, start, file, commit }) => {
    const log = file('log')
    const upload = file('upload')
    const generated = file('generated')
    const selected = [[log, 'session']]
    if (scope === 'attachments' || scope === 'all') selected.push([upload, 'attachments'])
    if (scope === 'generated' || scope === 'all') selected.push([generated, 'generated'])
    const entry = commit(start(scope), selected)
    for (const path of [log, upload, generated]) assert.equal(existsSync(path), !selected.some(([source]) => source === path))
    assert.equal(store.restore(entry.id).scope, scope)
    assert.ok(store.purge(entry.id))
    for (const path of [log, upload, generated]) assert.ok(existsSync(path))
  }))
}

test('a failure after rename rolls back the entire batch', () => fixture(({ store, start, file, commit }) => {
  const first = file('first')
  const second = file('second')
  store.move = (path, move) => {
    renameSync(move.path, join(path, 'moved', move.slot))
    if (move.path === second) throw new Error('injected after rename')
  }
  const tx = start()
  assert.throws(() => commit(tx, [[first, 'session'], [second, 'session']]), /injected/)
  assert.equal(readFileSync(first, 'utf8'), 'first')
  assert.equal(readFileSync(second, 'utf8'), 'second')
  assert.equal(store.reconcile(tx.record.id), 'preparing')
  assert.ok(store.purge(tx.record.id))
}))

test('startup reconciles an interrupted nested move and an interrupted restore', () => fixture(({ root, trash, store, start, file, commit }) => {
  const setState = (tx, state) => {
    tx.record.state = state
    writeFileSync(join(tx.path, 'record.json'), JSON.stringify(tx.record))
  }
  const folder = join(root, 'output')
  mkdirSync(folder)
  const leaf = file('output/report.txt')
  const tx = start()
  commit(tx, [[leaf, 'generated'], [folder, 'generated']])
  setState(tx, 'restoring')
  const restarted = new SessionTrashStore(trash, { now: () => 1000 })
  assert.equal(restarted.reconcile(tx.record.id), 'deleted')
  renameSync(join(tx.path, 'moved', '1'), folder)
  setState(tx, 'restoring')
  assert.equal(restarted.reconcile(tx.record.id), 'deleted')
  assert.equal(existsSync(folder), false)
  setState(tx, 'moving')
  assert.equal(restarted.reconcile(tx.record.id), 'preparing')
  assert.equal(readFileSync(leaf, 'utf8'), 'output/report.txt')
}))

test('exactly 168 hours expires restore and permits purge', () => fixture(({ store, start, file, commit, advance }) => {
  const entry = commit(start(), [[file('log'), 'session']])
  advance(SESSION_TRASH_RETENTION_MS - 1)
  assert.equal(store.purge(entry.id), false)
  advance(1)
  assert.throws(() => store.restore(entry.id), /expired/)
  assert.equal(store.purge(entry.id), true)
  assert.deepEqual(store.list(), [])
}))

test('restoring preserves hard links and a second deletion starts a new clock', () => fixture(({ root, store, start, file, commit, advance }) => {
  const object = file('upload')
  const alias = join(root, 'alias')
  linkSync(object, alias)
  const rows = [[object, 'attachments'], [alias, 'attachments']]
  const entry = commit(start(), rows)
  advance(20_000)
  store.restore(entry.id)
  assert.equal(lstatSync(object).ino, lstatSync(alias).ino)
  store.purge(entry.id)
  const second = commit(start(), rows)
  assert.equal(second.expiresAt, entry.expiresAt + 20_000)
  assert.ok(store.purge(second.id, { early: true }))
}))

test('an occupied restore path leaves every object in trash', () => fixture(({ store, start, file, commit }) => {
  const first = file('first')
  const second = file('second')
  const entry = commit(start(), [[first, 'session'], [second, 'session']])
  file('first', 'new content')
  assert.throws(() => store.restore(entry.id), /destination/)
  assert.equal(readFileSync(first, 'utf8'), 'new content')
  assert.equal(existsSync(second), false)
  assert.equal(store.list()[0].state, 'deleted')
}))

test('unexpected nested contents refuse the entire purge', () => fixture(({ store, start, file, commit }) => {
  const tx = start()
  const snapshot = join(tx.path, 'snapshots', 'session-fixture')
  mkdirSync(snapshot, { recursive: true })
  writeFileSync(join(snapshot, 'owned'), 'backup')
  store.recordSnapshots(tx, [trashPathPlan(snapshot, 'snapshot')])
  const entry = commit(tx, [[file('log'), 'session']])
  writeFileSync(join(snapshot, 'foreign'), 'keep')
  assert.throws(() => store.purge(entry.id, { early: true }), /changed|unrecognized/i)
  assert.equal(readFileSync(join(snapshot, 'foreign'), 'utf8'), 'keep')
  assert.equal(readFileSync(join(snapshot, 'owned'), 'utf8'), 'backup')
  assert.equal(store.list()[0].state, 'deleted')
}))

test('a damaged entry does not hide healthy entries', () => fixture(({ store, start, file, commit }) => {
  const damaged = start()
  writeFileSync(join(damaged.path, 'record.json'), '{incomplete')
  const healthy = commit(start(), [[file('log'), 'session']])
  const errors = []
  assert.deepEqual(store.list(id => errors.push(id)).map(row => row.id), [healthy.id])
  assert.deepEqual(errors, [damaged.record.id])
}))

async function serviceFixture(run, configureFilesystem) {
  const { apply, createSessionTrashService } = await import('../index.js')
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-session-service-'))
  const sessionsRoot = join(home, 'sessions')
  const records = new Map()
  const routes = new Map()
  const listeners = new Map()
  const releases = []
  const held = new Set()
  const calls = []
  const workspace = {
    id: 'workspace', sessionIds: [],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.unshift(id) },
    async insertSessionBefore(id, before) {
      if (this.failOrder) throw new Error('workspace order unavailable')
      await this.detachSession(id)
      this.sessionIds.splice(before === undefined ? this.sessionIds.length : this.sessionIds.indexOf(before), 0, id)
    },
    async detachSession(id) { this.sessionIds = this.sessionIds.filter(item => item !== id) },
  }
  const registry = { list: () => [workspace], pinnedSessionIds: [], archivedSessionIds: [],
    async unaccountSession(id) {
      await workspace.detachSession(id)
      this.pinnedSessionIds = this.pinnedSessionIds.filter(item => item !== id)
      this.archivedSessionIds = this.archivedSessionIds.filter(item => item !== id)
    },
    async pinSession(id) { this.pinnedSessionIds.unshift(id) },
    async archiveSession(id) { this.archivedSessionIds.push(id) },
  }
  const persistence = {
    config: { root: sessionsRoot },
    async stat(id) { const row = records.get(id); return row && existsSync(row.log) ? { header: row.header, revision: lstatSync(row.log, { bigint: true }).mtimeNs.toString() } : undefined },
    async list() { return (await Promise.all([...records.keys()].map(id => this.stat(id)))).filter(Boolean) },
    async reserveDeletion(id) { assert.ok(!held.has(id)); held.add(id); return { release: async () => { held.delete(id) } } },
    notifyFlushed(id) { calls.push(id) },
  }
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), 'dsh-session-output-'))
  const add = (id, events = [], lineage = {}) => {
    const directory = join(sessionsRoot, 'project', id)
    mkdirSync(directory, { recursive: true })
    const log = join(directory, 'session.v4.jsonl')
    const header = { type: 'session', id, cwd, version: 4, createdAt: 1, ...lineage }
    writeFileSync(log, [header, ...events].map(JSON.stringify).join('\n') + '\n')
    records.set(id, { header, log })
    if (header.origin !== 'subagent' && header.origin !== 'side') workspace.sessionIds.push(id)
    return log
  }
  const root = join(home, 'attachments', 'v1')
  const hash = ref => ref.attachmentId.slice('sha256:'.length)
  const attachmentPath = (bucket, sha) => join(root, bucket, sha.slice(0, 2), sha)
  const services = { sessionPersistence: persistence, workspaceRegistry: registry, webServer: { port: undefined }, attachments: {
    root,
    imageHostPath: ref => attachmentPath('objects', hash(ref)),
    fileHostPath: ref => join(attachmentPath('files', hash(ref)), ref.name),
  } }
  const putUpload = (contents = 'uploaded byte content') => {
    const sha = createHash('sha256').update(contents).digest('hex')
    const name = 'upload.txt'
    const path = attachmentPath('file-objects', sha)
    const alias = join(attachmentPath('files', sha), name)
    mkdirSync(dirname(path), { recursive: true })
    mkdirSync(dirname(alias), { recursive: true })
    writeFileSync(path, contents, { mode: 0o600 })
    linkSync(path, alias)
    const ref = { attachmentId: 'sha256:' + sha, bytes: Buffer.byteLength(contents), mediaType: 'text/plain', name }
    return { path, alias, contents, event: { type: 'user/message', data: { content: [{ attachment: ref }] } } }
  }
  const nativeWrite = async id => {
    const record = records.get(id)
    const path = join(cwd, id + '.txt')
    const content = 'native generated contents'
    const callId = randomUUID()
    const args = { file_path: path, content }
    const session = { id, header: record.header, cwd }
    const result = await listeners.get('tools/execute')({ name: 'write', arguments: args, agent: { session }, signal: new AbortController().signal }, async () => {
      writeFileSync(path, content)
      return { isError: false, value: { path, operation: 'create', before: null, after: content }, content: [], meta: { path, operation: 'create', diffs: [] } }
    })
    for (const row of [
      { type: 'tool/call', data: { callId, name: 'write', arguments: JSON.stringify(args) } },
      { type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: result.content }, meta: result.meta } },
    ]) appendFileSync(record.log, JSON.stringify(row) + '\n')
    return { path, content }
  }
  const ctx = { get: key => services[key], provide: (key, value) => { services[key] = value },
    logger: { error() {}, warn() {} }, waterfall: async () => [], parallel: async () => {}, emit() {},
    on: (name, fn) => { listeners.set(name, fn); return () => listeners.delete(name) },
    effect: fn => releases.push(fn()), connection: { fetch: { register(route) { routes.set(route.path, route) } } } }
  let now = 1000
  apply(ctx, { home }, { sessionTrash: { now: () => now, filesystem: configureFilesystem?.(home) }, trashBackup: () => { throw new Error('unexpected system Trash') } })
  const request = async (suffix, body) => {
    const path = '/api/session.backup.' + suffix
    const res = await routes.get(path).fetch(new Request('http://localhost' + path,
      body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }))
    return { status: res.status, data: await res.json() }
  }
  const ok = async (...args) => {
    const { status, data } = await request(...args)
    assert.equal(status, 200, JSON.stringify(data))
    return data
  }
  const stopTimers = () => { for (const release of releases.splice(0).reverse()) release?.() }
  // Sweep at controlled points to exercise recovery without timer races.
  const restart = () => createSessionTrashService(ctx, { home, sessionsRoot, backupRoot: join(home, 'backups', 'sessions'), storagesRoot: join(home, 'storages') }, { now: () => now })
  try { await run({ home, cwd, add, request, ok, workspace, registry, services, calls, held, putUpload, nativeWrite, restart, advance: ms => { now += ms } }) }
  finally {
    stopTimers()
    for (const path of [home, cwd]) rmSync(path, { recursive: true, force: true })
  }
}

test('HTTP preview is non-destructive, expires, and binds the entire selection', () => serviceFixture(async f => {
  const a = f.add('session-a')
  const b = f.add('session-b')
  f.add('session-c')
  const request = { sessionIds: ['session-b', 'session-a'] }
  const canceled = await f.ok('trash-delete-preview', request)
  assert.deepEqual((await f.ok('trash-list')).entries, [])
  assert.ok(existsSync(a) && existsSync(b))
  f.advance(300_000)
  assert.equal((await f.request('trash-delete', { token: canceled.token })).status, 409)
  const stale = await f.ok('trash-delete-preview', request)
  appendFileSync(a, JSON.stringify({ type: 'fixture', data: {} }) + '\n')
  assert.equal((await f.request('trash-delete', { token: stale.token })).status, 409)
  const prepared = await f.ok('trash-delete-preview', request)
  const receipt = await f.ok('trash-delete', { token: prepared.token })
  assert.deepEqual(receipt.sessionIds, ['session-a', 'session-b'])
  assert.ok(!existsSync(a) && !existsSync(b))
  assert.deepEqual(f.workspace.sessionIds, ['session-c'])
  assert.equal((await f.request('trash-delete', { token: prepared.token })).status, 409)
  assert.equal((await f.request('trash-purge', { id: receipt.trash.id })).status, 400)
  await f.ok('trash-restore', { id: receipt.trash.id })
  assert.deepEqual(f.workspace.sessionIds, ['session-a', 'session-b', 'session-c'])
  assert.ok(existsSync(a) && existsSync(b))
  assert.deepEqual((await f.ok('trash-list')).entries, [])
}))

test('registered generated file can be restored and selected again', () => serviceFixture(async f => {
  f.add('session-artifact')
  const artifact = await f.services.sessionArtifacts.save('session-artifact', 'report.txt', 'owned report')
  const request = { sessionIds: ['session-artifact'], deletionScope: 'generated' }
  const plan = await f.ok('trash-delete-preview', request)
  assert.equal(plan.files.length, 1)
  const [path] = plan.files.map(row => row.path)
  const receipt = await f.ok('trash-delete', { token: plan.token })
  assert.equal(existsSync(path), false)
  await f.ok('trash-restore', { id: receipt.trash.id })
  assert.equal(readFileSync(path, 'utf8'), 'owned report')
  f.advance(10)
  const again = await f.ok('trash-delete-preview', request)
  const second = await f.ok('trash-delete', { token: again.token })
  assert.equal(second.trash.expiresAt, receipt.trash.expiresAt + 10)
  assert.ok(artifact)
}))

for (const scope of ['session', 'attachments', 'generated', 'all']) {
  test('HTTP round trip with real uploaded and workspace file paths for ' + scope, () => serviceFixture(async f => {
    const upload = f.putUpload()
    const id = 'session-scope'
    const log = f.add(id, [upload.event])
    const generated = await f.nativeWrite(id)
    const selected = new Map()
    if (scope === 'attachments' || scope === 'all') for (const path of [upload.path, upload.alias]) selected.set(path, 'attachments')
    if (scope === 'generated' || scope === 'all') selected.set(generated.path, 'generated')
    const before = readFileSync(log, 'utf8')
    const plan = await f.ok('trash-delete-preview', { sessionIds: [id], deletionScope: scope })
    assert.deepEqual(new Map(plan.files.map(({ path, category }) => [path, category])), selected)
    const receipt = await f.ok('trash-delete', { token: plan.token })
    assert.equal(existsSync(log), false)
    for (const path of [upload.path, upload.alias, generated.path]) assert.equal(existsSync(path), !selected.has(path), path)
    await f.ok('trash-restore', { id: receipt.trash.id })
    assert.equal(readFileSync(log, 'utf8'), before)
    assert.equal(readFileSync(generated.path, 'utf8'), generated.content)
    assert.equal(readFileSync(upload.path, 'utf8'), upload.contents)
    assert.equal(lstatSync(upload.path).ino, lstatSync(upload.alias).ino)
    assert.equal(f.held.size, 0)
  }))
}

test('HTTP refuses an upload shared outside the selection even if the reference appeared after preview', () => serviceFixture(async f => {
  const upload = f.putUpload()
  const log = f.add('session-owner', [upload.event])
  const request = { sessionIds: ['session-owner'], deletionScope: 'attachments' }
  const plan = await f.ok('trash-delete-preview', request)
  const other = f.add('session-reader', [upload.event])
  for (const response of [await f.request('trash-delete', { token: plan.token }), await f.request('trash-delete-preview', request)]) {
    assert.equal(response.status, 409)
    assert.equal(response.data.error.code, 'session-backup/trash-shared')
    assert.ok(response.data.error.details.conflicts.some(row => row.category === 'attachments' && row.sessionId === 'session-reader'))
  }
  for (const path of [log, other, upload.path, upload.alias]) assert.ok(existsSync(path))
  const both = await f.ok('trash-delete-preview', { ...request, sessionIds: ['session-reader', 'session-owner'] })
  await f.ok('trash-delete', { token: both.token })
  for (const path of [log, other, upload.path, upload.alias]) assert.equal(existsSync(path), false)
}))

test('HTTP early purge requires confirmation and preserves a manual backup with the same upload', () => serviceFixture(async f => {
  const id = 'session-history'
  const upload = f.putUpload()
  f.add(id, [upload.event])
  const { backup } = await f.ok('create', { sessionId: id })
  const plan = await f.ok('trash-delete-preview', { sessionIds: [id], deletionScope: 'attachments' })
  const receipt = await f.ok('trash-delete', { token: plan.token })
  const trashId = receipt.trash.id
  assert.equal((await f.request('trash-purge', { id: trashId, confirmed: false })).status, 400)
  assert.ok((await f.ok('trash-purge', { id: trashId, confirmed: true })).purged)
  assert.ok(existsSync(backup.path))
  assert.equal((await f.ok('list')).backups[0].path, backup.path)
  assert.equal((await f.ok('trash-list')).entries.length, 0)
  assert.equal(existsSync(upload.path), false)
}))

test('startup retains an incomplete unverified snapshot and lists its diagnostic', () => serviceFixture(async f => {
  const log = f.add('session-preparing')
  const service = f.restart()
  const tx = service.store.begin([{ sessionId: 'session-preparing' }], 'session')
  const snapshot = join(tx.path, 'snapshots', 'session-preparing')
  mkdirSync(snapshot, { recursive: true })
  service.store.recordSnapshots(tx, [trashPathPlan(snapshot, 'snapshot')])
  const partial = join(snapshot, 'partial')
  writeFileSync(partial, 'unverified')
  await f.restart().sweep()
  assert.ok(existsSync(log))
  assert.equal(readFileSync(partial, 'utf8'), 'unverified')
  const { entries } = await f.ok('trash-list')
  assert.equal(entries.find(row => row.id === tx.record.id)?.state, 'preparing')
  assert.match(entries.find(row => row.id === tx.record.id)?.warnings?.[0], /members changed/)
}))

test('an intervening restart preserves pending artifact identity repair', () => serviceFixture(async f => {
  const id = 'session-repair'
  const log = f.add(id)
  await f.services.sessionArtifacts.save(id, 'report.txt', 'artifact')
  const plan = await f.ok('trash-delete-preview', { sessionIds: [id], deletionScope: 'generated' })
  const path = plan.files[0].path
  const service = f.restart()
  const tx = service.store.begin([{ sessionId: id }], 'generated')
  const { SessionArtifactStore } = await import('../artifacts.js')
  const artifacts = new SessionArtifactStore(f.home)
  const [artifact] = await artifacts.planSessionTrash(id)
  service.store.update(tx.record.id, { state: 'moving', moves: [{ ...trashPathPlan(path, 'generated'), slot: '0', artifactId: artifact.id, sessionId: id }] })
  renameSync(path, join(tx.path, 'moved', '0'))
  assert.equal(service.store.reconcile(tx.record.id), 'preparing')
  assert.throws(() => service.store.purge(tx.record.id), /repair is still pending/)
  await f.restart().sweep()
  assert.equal((await artifacts.planSessionTrash(id))[0].path, path)
  assert.equal(existsSync(tx.path), false)
  assert.ok(existsSync(log))
}))

test('restore refuses a different workspace owner and can retry an interrupted registration', () => serviceFixture(async f => {
  const log = f.add('session-archived')
  f.add('session-pinned')
  f.add('session-remaining')
  f.registry.archivedSessionIds = ['session-archived']
  f.registry.pinnedSessionIds = ['session-pinned']
  const plan = await f.ok('trash-delete-preview', { sessionIds: ['session-archived', 'session-pinned'] })
  const { trash } = await f.ok('trash-delete', { token: plan.token })
  f.registry.list = () => [f.workspace, { id: 'elsewhere', sessionIds: [], accounts: id => id === 'session-archived' }]
  assert.equal((await f.request('trash-restore', { id: trash.id })).status, 409)
  assert.equal(existsSync(log), false)
  f.registry.list = () => [f.workspace]
  f.workspace.failOrder = true
  assert.equal((await f.request('trash-restore', { id: trash.id })).status, 500)
  assert.ok(existsSync(log))
  assert.equal((await f.ok('trash-list')).entries[0].restoreComplete, false)
  f.workspace.failOrder = false
  await f.ok('trash-restore', { id: trash.id })
  assert.deepEqual(f.workspace.sessionIds, ['session-archived', 'session-pinned', 'session-remaining'])
  assert.deepEqual(f.registry.archivedSessionIds, ['session-archived'])
  assert.deepEqual(f.registry.pinnedSessionIds, ['session-pinned'])
  assert.equal(f.held.size, 0)
}))

test('file comparison is read-only, collapses aliases and checks only the reviewed categories', () => serviceFixture(async f => {
  const upload = f.putUpload()
  const id = 'session-compare'
  f.add(id, [upload.event])
  f.add('session-second', [upload.event])
  const output = await f.nativeWrite(id)
  const { files, versions, token } = await f.ok('trash-files', { sessionIds: [id] })
  assert.equal(token, undefined)
  assert.equal(files.length, 2)
  assert.equal(files[0].name, 'upload.txt')
  assert.equal(files[0].bytes, Buffer.byteLength(upload.contents))
  assert.deepEqual(files[0].paths.sort(), [upload.path, upload.alias].sort())
  assert.equal(files[1].category, 'generated')
  assert.deepEqual(files[1].paths, [output.path])
  const sessionIds = ['session-second', id]
  const batch = await f.ok('trash-files', { sessionIds })
  assert.deepEqual(batch.versions, versions)
  assert.equal(batch.files.length, 2)
  const stale = { ...versions, generated: 'stale' }
  for (const deletionScope of ['session', 'attachments']) {
    assert.ok((await f.ok('trash-delete-preview', { sessionIds, deletionScope, versions: stale })).token)
  }
  for (const deletionScope of ['all', 'generated']) {
    const changed = await f.request('trash-delete-preview', { sessionIds, deletionScope, versions: stale })
    assert.equal(changed.status, 409)
    assert.equal(changed.data.error.code, 'session-backup/trash-list-changed')
  }
  assert.equal((await f.ok('trash-list')).entries.length, 0)
  const preview = await f.ok('trash-delete-preview', { sessionIds, deletionScope: 'all', versions })
  assert.ok((await f.ok('trash-delete', { token: preview.token })).deleted)
  for (const path of [upload.path, upload.alias, output.path]) assert.equal(existsSync(path), false)
}))

function nativeHistory(path) {
  const tool = (name, args, meta) => {
    const callId = randomUUID()
    return [
      { type: 'tool/call', data: { name, callId, arguments: JSON.stringify({ file_path: path, ...args }) } },
      { type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: false }, meta: { path, ...meta } } },
    ]
  }
  const edit = (oldText, newText) => tool('edit', { old_string: oldText, new_string: newText, replace_all: false },
    { diffs: [{ path, oldText: ' ' + oldText, newText: ' ' + newText }] })
  return [...tool('write', { content: '草稿 alpha' }, { operation: 'create' }), ...edit('alpha', 'beta'), ...edit('beta', '$& 终稿')]
}

test('native create followed by contextual edits verifies and restores the final literal bytes', () => serviceFixture(async f => {
  const path = join(f.cwd, 'edited.md')
  const id = 'session-edited'
  const content = '草稿 $& 终稿'
  const log = f.add(id, nativeHistory(path))
  writeFileSync(path, content)
  const { files, issues, versions } = await f.ok('trash-files', { sessionIds: [id] })
  assert.deepEqual(issues, [])
  assert.deepEqual(files.map(row => row.paths), [[path]])
  const preview = await f.ok('trash-delete-preview', { sessionIds: [id], deletionScope: 'generated', versions })
  const receipt = await f.ok('trash-delete', { token: preview.token })
  assert.equal(existsSync(path), false)
  await f.ok('trash-restore', { id: receipt.trash.id })
  assert.equal(readFileSync(path, 'utf8'), content)
  assert.ok(existsSync(log))
}))

test('comparison isolates changed and missing files while all four deletion scopes fail closed', () => serviceFixture(async f => {
  const upload = f.putUpload()
  const path = join(f.cwd, 'edited.md')
  const other = join(f.cwd, 'missing.md')
  const sessionIds = ['session-edited', 'session-missing']
  const logs = [f.add(sessionIds[0], [upload.event, ...nativeHistory(path)]), f.add(sessionIds[1], nativeHistory(other))]
  const good = await f.nativeWrite(sessionIds[0])
  writeFileSync(path, 'external changes')
  const { files, issues } = await f.ok('trash-files', { sessionIds })
  assert.deepEqual(files.map(row => row.name).sort(), ['session-edited.txt', 'upload.txt'])
  assert.deepEqual(issues, [
    { category: 'generated', sessionId: sessionIds[0], path, code: 'content' },
    { category: 'generated', sessionId: sessionIds[1], path: other, code: 'missing' },
  ])
  for (const deletionScope of ['generated', 'all', 'session', 'attachments']) {
    const preview = await f.request('trash-delete-preview', { sessionIds, deletionScope })
    const result = preview.status === 200 ? await f.request('trash-delete', { token: preview.data.token }) : preview
    assert.equal(result.status, 409)
    assert.equal(result.data.error.code, 'session-backup/trash-coverage')
    assert.deepEqual(result.data.error.details.files, [issues[0]])
    assert.equal(readFileSync(path, 'utf8'), 'external changes')
    assert.equal(existsSync(other), false)
    for (const file of [...logs, good.path, upload.path, upload.alias]) assert.ok(existsSync(file))
    assert.equal((await f.ok('trash-list')).entries.length, 0)
    assert.equal(f.held.size, 0)
  }
}))

test('failed, unmatched, ambiguous or inconsistent edits cannot establish ownership', () => serviceFixture(async f => {
  const cases = [events => events.splice(0, 2), events => { events[3].data.message.isError = true },
    events => { events[3].data.message.source.callId = 'different' },
    events => { events[3].data.meta.diffs[0].newText = ' another result' },
    events => { events[3].data.meta.diffs[0].path += '.elsewhere' },
    events => { events[1].data.meta.operation = 'update' },
    events => { events[0].data.arguments = events[0].data.arguments.replace('草稿 alpha', '草稿 alpha alpha') }]
  for (const [i, change] of cases.entries()) {
    const path = join(f.cwd, 'output-' + i)
    const events = nativeHistory(path)
    change(events)
    const id = 'session-invalid-' + i
    f.add(id, events)
    writeFileSync(path, '草稿 $& 终稿' + (i === cases.length - 1 ? ' alpha' : ''))
    const inventory = await f.ok('trash-files', { sessionIds: [id] })
    assert.deepEqual(inventory.files, [])
  }
}))

function ptcCreate(path, content) {
  const callId = randomUUID()
  const data = { parentCallId: callId, rootCallId: callId, subCallId: randomUUID(), name: 'write', arguments: { file_path: path, content } }
  return [
    { type: 'tool/call', data: { name: 'run_code', callId, arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', data: structuredClone(data) },
    { type: 'tool/ptc-dispatch', data: { ...data, isError: false, meta: { path, operation: 'create', diffs: [] } } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: false } } },
  ]
}

test('only a unique successful run_code create with matching start and result proves file contents', () => serviceFixture(async f => {
  const invalid = [e => e.shift(), e => e.pop(), e => { e[3].data.message.isError = true },
    e => { e[3].data.message.source.callId = 'other' }, e => { e[1].data.arguments.content = 'other' },
    e => { delete e[2].data.arguments.content }, e => { e[1].data.parentCallId = 'other' },
    e => { e[2].data.rootCallId = 'other' }, e => { e[2].data.meta.sessionBackupCreatedFiles = [] },
    e => e.splice(1, 0, e[1]), e => e.push(e[2]), e => e.unshift(e[0]), e => e.push(e[3])]
  for (const [i, alter] of invalid.entries()) {
    const path = join(f.cwd, 'invalid-' + i)
    const events = ptcCreate(path, 'same bytes')
    alter(events)
    const id = 'session-ptc-' + i
    f.add(id, events)
    writeFileSync(path, 'same bytes')
    const result = await f.ok('trash-files', { sessionIds: [id] })
    assert.deepEqual(result.files, [], 'case ' + i)
    assert.equal(result.review, undefined)
    assert.equal(result.issues[0].code, 'identity')
  }
  const path = join(f.cwd, 'verified.svg')
  const id = 'session-ptc-ok'
  f.add(id, ptcCreate(path, '核实'))
  writeFileSync(path, '核实')
  const preview = await f.ok('trash-delete-preview', { sessionIds: [id], deletionScope: 'generated' })
  const receipt = await f.ok('trash-delete', { token: preview.token })
  assert.equal(existsSync(path), false)
  await f.ok('trash-restore', { id: receipt.trash.id })
  assert.equal(readFileSync(path, 'utf8'), '核实')
}))

for (const deletionScope of ['session', 'attachments']) {
  test('reviewed current bytes are isolated from removal, restore and purge for ' + deletionScope, () => serviceFixture(async f => {
    const id = 'session-ptc-project'
    const sessionIds = [id]
    const upload = f.putUpload()
    const files = Array.from({ length: 8 }, (_, i) => join(f.cwd, 'project-' + i + '.txt'))
    const log = f.add(id, [upload.event, ...files.flatMap(path => ptcCreate(path, 'initial'))])
    files.forEach((path, i) => writeFileSync(path, i < 2 ? 'initial' : 'updated-' + i))
    const inventory = await f.ok('trash-files', { sessionIds })
    assert.equal(inventory.files.filter(x => x.category === 'generated').length, 2)
    assert.equal(inventory.issues.length, 6)
    assert.equal(inventory.review.files.length, 6)
    const keepChangedVersion = inventory.review.version
    for (const scope of ['session', 'attachments', 'generated', 'all']) {
      const failed = await f.request('trash-delete-preview', { sessionIds, deletionScope: scope })
      assert.equal(failed.status, 409)
      assert.equal(failed.data.error.details.reviewChanges, true)
      if (scope === 'generated' || scope === 'all') {
        assert.equal((await f.request('trash-delete-preview', { sessionIds, deletionScope: scope, keepChangedVersion })).status, 400)
      }
    }
    const body = { sessionIds, deletionScope, keepChangedVersion, versions: inventory.versions }
    const stale = await f.ok('trash-delete-preview', body)
    assert.ok(stale.files.every(row => row.category === 'attachments'))
    writeFileSync(files[3], 'updated-X')
    assert.equal((await f.request('trash-delete', { token: stale.token })).status, 409)
    assert.equal((await f.request('trash-delete-preview', body)).data.error.code, 'session-backup/trash-list-changed')
    assert.ok(existsSync(log) && existsSync(upload.path))
    assert.equal((await f.ok('trash-list')).entries.length, 0)
    body.keepChangedVersion = (await f.ok('trash-files', { sessionIds })).review.version
    const preview = await f.ok('trash-delete-preview', body)
    const { trash } = await f.ok('trash-delete', { token: preview.token })
    assert.equal(existsSync(log), false)
    assert.equal(existsSync(upload.path), deletionScope === 'session')
    const folder = join(f.home, 'session-trash', trash.id, 'snapshots', id)
    const retained = JSON.parse(readFileSync(join(folder, 'retained.json')))
    assert.equal(retained.length, 6)
    for (const item of retained) {
      assert.deepEqual(readFileSync(join(folder, 'retained', item.id)), readFileSync(item.path))
    }
    const manifest = JSON.parse(readFileSync(join(folder, 'session', 'backup.json')))
    assert.deepEqual(manifest.generatedFiles.entries.map(row => row.path), files.slice(0, 2))
    assert.ok(files.every(path => existsSync(path)))
    writeFileSync(files[3], 'newer work')
    if (deletionScope === 'session') await f.ok('trash-purge', { id: trash.id, confirmed: true })
    else await f.ok('trash-restore', { id: trash.id })
    assert.equal(existsSync(log), deletionScope === 'attachments')
    assert.ok(existsSync(upload.path))
    assert.equal(existsSync(folder), false)
    assert.equal(readFileSync(files[3], 'utf8'), 'newer work')
  }))
}

function nativeTool(name, args, meta) {
  const callId = randomUUID()
  return [
    { type: 'tool/call', data: { name, callId, arguments: JSON.stringify(args) } },
    { type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: false }, meta } },
  ]
}

function absentHistory(path, text) {
  return nativeTool('write', { file_path: path, content: text }, { path, operation: 'create' })
}

function patchHistory(path, from, to) {
  const input = ['*** Begin Patch', '*** Update File: ' + path, '@@', '-' + from, '+' + to, '*** End Patch'].join('\n')
  return nativeTool('apply_patch', { input }, { stopped: false, diffs: [{ path, oldText: from, newText: to }] })
}

function fullRead(path, ...lines) {
  return nativeTool('read', { file_path: path }, { path, offset: 1, totalLines: lines.length,
    lines: lines.map((text, index) => ({ number: index + 1, text })) })
}

test('file comparison reveals current files and opens only the real containing folders of reviewed absent files', () => serviceFixture(async f => {
  const opened = []
  f.services.desktopFiles = {
    hostDesktop: () => ({ available: true, fileManager: 'finder' }),
    open: async (target, signal) => { assert.equal(signal.aborted, false); opened.push(target); return { opened: true } },
  }
  const upload = f.putUpload()
  const id = 'session-reveal'
  const missing = join(f.cwd, 'missing.md')
  const missingParent = join(f.cwd, 'absent-directory', 'missing.md')
  const log = f.add(id, [upload.event, ...absentHistory(missing, 'recorded\n'), ...absentHistory(missingParent, 'recorded\n')])
  const output = await f.nativeWrite(id)
  const sessionIds = [id]
  const inventory = await f.ok('trash-files', { sessionIds })
  assert.equal(inventory.desktop.fileManager, 'finder')
  assert.deepEqual(inventory.review?.files.map(row => [row.path, row.revealParent]).sort(), [[missing, true], [missingParent, false]].sort())
  const act = (path, target) => f.request('trash-file-reveal', { sessionIds, path, target })
  for (const path of [output.path, upload.path, upload.alias]) assert.equal((await act(path, 'item')).status, 200)
  assert.equal((await act(missing, 'parent')).status, 200)
  for (const [path, target] of [[missing, 'item'], [missingParent, 'parent'], [f.cwd, 'item'], [output.path, 'parent'], [log, 'item']]) {
    assert.equal((await act(path, target)).status, 409)
  }
  assert.equal((await act(output.path, 'open')).status, 400)
  const saved = output.path + '.saved'
  renameSync(output.path, saved)
  symlinkSync(saved, output.path)
  assert.equal((await act(output.path, 'item')).status, 409)
  writeFileSync(missing, 'replacement')
  assert.equal((await act(missing, 'parent')).status, 409)
  assert.deepEqual(opened, [output.path, upload.path, upload.alias].map(path => ({ path, action: 'reveal' })).concat({ path: f.cwd }))
  assert.equal(readFileSync(missing, 'utf8'), 'replacement')
  assert.equal(readFileSync(saved, 'utf8'), output.content)
  assert.ok(existsSync(log))
  assert.deepEqual((await f.ok('trash-list')).entries, [])
}))

test('explicitly reviewed absent versions are snapshotted from the session with no write to source paths', () => serviceFixture(async f => {
  const path = join(f.cwd, 'deleted-docs', 'plan.md')
  const script = join(realpathSync(tmpdir()).startsWith('/private/') ? '/private/tmp' : '/tmp', 'session-history-fixture-' + randomUUID() + '.mjs')
  const id = 'session-absent'
  const upload = f.putUpload()
  const log = f.add(id, [...absentHistory(path, 'first\nlast\n'), ...patchHistory(path, 'first', 'second'),
    ...patchHistory(path, 'last', 'final'), ...fullRead(path, 'second', 'final'),
    ...absentHistory(script, '// example script\n'), upload.event])
  const sessionIds = [id]
  const inventory = await f.ok('trash-files', { sessionIds })
  assert.equal(inventory.files.length, 1)
  assert.ok(inventory.review, JSON.stringify(inventory.issues))
  assert.deepEqual(inventory.review.files.map(x => x.history).sort(), ['missing', 'outside'])
  const keepChangedVersion = inventory.review.version
  for (const deletionScope of ['session', 'attachments', 'generated', 'all']) {
    const failed = await f.request('trash-delete-preview', { sessionIds, deletionScope })
    assert.equal(failed.status, 409)
    assert.equal(failed.data.error.details.reviewChanges, true)
    if (deletionScope === 'generated' || deletionScope === 'all') {
      assert.equal((await f.request('trash-delete-preview', { sessionIds, deletionScope, keepChangedVersion })).status, 400)
    }
  }
  const request = { sessionIds, deletionScope: 'session', keepChangedVersion }
  const stale = await f.ok('trash-delete-preview', request)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'replacement')
  assert.equal((await f.request('trash-delete', { token: stale.token })).status, 409)
  assert.equal(readFileSync(path, 'utf8'), 'replacement')
  assert.ok(existsSync(log))
  assert.equal((await f.ok('trash-list')).entries.length, 0)
  rmSync(path)
  const plan = await f.ok('trash-delete-preview', request)
  assert.deepEqual(plan.files, [])
  const { trash } = await f.ok('trash-delete', { token: plan.token })
  const snapshot = join(f.home, 'session-trash', trash.id, 'snapshots', id)
  const rows = JSON.parse(readFileSync(join(snapshot, 'retained.json')))
  for (const row of rows) {
    assert.equal(readFileSync(join(snapshot, 'retained', row.id), 'utf8'), row.path === path ? 'second\nfinal\n' : '// example script\n')
    assert.equal(existsSync(row.path), false)
  }
  assert.ok(existsSync(upload.path))
  await f.ok('trash-restore', { id: trash.id })
  assert.ok(existsSync(log))
  assert.equal(existsSync(path), false)
  assert.equal(existsSync(script), false)
  assert.equal(existsSync(snapshot), false)
}))

test('missing files with incomplete or unsafe evidence cannot enter the historical snapshot', () => serviceFixture(async f => {
  const protectedPath = join(f.cwd, 'user.md')
  const outside = join(f.home, 'outside.md')
  const created = join(f.cwd, 'unconfirmed.md')
  const badRead = fullRead(created, 'unrelated')
  const link = join(f.cwd, 'linked.md')
  symlinkSync('nonexistent.md', link)
  for (const [i, events] of [
    [{ type: 'deliverables/presented', data: { files: [{ path: created }] } }],
    [...absentHistory(created, 'old\n'), ...patchHistory(created, 'old', 'new')],
    [...absentHistory(created, 'old\n'), ...patchHistory(created, 'old', 'new'), ...badRead],
    [...absentHistory(protectedPath, 'old\n'), { type: 'user/message', data: { content: 'Keep ' + protectedPath } }],
    absentHistory(outside, 'old\n'), absentHistory(link, 'old\n'),
    [...absentHistory(created, 'old\n'), ...patchHistory(created, 'old', 'new'), ...fullRead(created, 'new'),
      ...patchHistory(created, 'new', 'updated').slice(0, 1)],
  ].entries()) {
    const id = 'session-unqualified-' + i
    f.add(id, events)
    const { review, issues } = await f.ok('trash-files', { sessionIds: [id] })
    assert.equal(review, undefined, 'case ' + i)
    assert.equal(issues.length, 1)
    assert.equal((await f.request('trash-delete-preview', { sessionIds: [id] })).status, 409)
  }
}))

// Stall inside the same synchronous directory open used to fsync a rename.
// This does not access Downloads or alter the machine's permission settings.
function stallingFilesystem(home, mode) {
  const entry = join(home, 'stalling-filesystem.mjs')
  const actual = new URL('../trash-filesystem-worker.js', import.meta.url).href
  const marker = JSON.stringify(join(home, 'stalled'))
  writeFileSync(entry, mode !== 'commit'
    ? "process.on('message', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));"
    : [
      "import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module'; import { dirname } from 'node:path';",
      "const rename = fs.renameSync; const open = fs.openSync; let directory;",
      "fs.renameSync = (from, to) => { rename(from, to); if (from.endsWith('session-stall.txt')) directory = dirname(from); };",
      "fs.openSync = (...args) => { if (args[0] === directory) { fs.writeFileSync(" + marker + ", 'blocked'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); } return open(...args); };",
      "syncBuiltinESMExports(); await import(" + JSON.stringify(actual) + ");",
    ].join('\n'))
  const normal = trashFilesystem(home)
  const blocked = trashFilesystem(home, { entry, timeoutMs: 1200 })
  return (task, args, options) => (task === mode ? blocked : normal)(task, args, options)
}

test('timed-out verification returns a bounded error while the trash list stays available', () => serviceFixture(async f => {
  const id = 'session-stall'
  const log = f.add(id)
  const file = await f.nativeWrite(id)
  const pending = f.request('trash-delete-preview', { sessionIds: [id], deletionScope: 'generated' })
  assert.deepEqual(await f.ok('trash-list'), { entries: [], damaged: [] })
  const result = await pending
  assert.equal(result.status, 504)
  assert.equal(result.data.error.code, 'session-backup/trash-filesystem-timeout')
  assert.ok(existsSync(log))
  assert.equal(readFileSync(file.path, 'utf8'), file.content)
  assert.equal(f.held.size, 0)
}, home => stallingFilesystem(home, 'capture')))

test('a blocked directory sync after rename keeps Web responsive and the journal recovers the original', () => serviceFixture(async f => {
  const id = 'session-stall'
  const log = f.add(id)
  const file = await f.nativeWrite(id)
  const { token } = await f.ok('trash-delete-preview', { sessionIds: [id], deletionScope: 'generated' })
  const pending = f.request('trash-delete', { token })
  const marker = join(f.home, 'stalled')
  for (let tick = 0; tick < 250 && !existsSync(marker); tick++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(existsSync(marker), 'the helper got as far as fsync on the original directory')
  const { entries } = await f.ok('trash-list')
  assert.equal(entries[0].state, 'moving')
  assert.ok(existsSync(log), 'the log waits for final approval')
  assert.equal(existsSync(file.path), false)
  const result = await pending
  assert.equal(result.status, 504)
  assert.equal(result.data.error.code, 'session-backup/trash-filesystem-interrupted')
  assert.equal(result.data.error.details.id, entries[0].id)
  const service = f.restart()
  for (let attempt = 0; ; attempt++) {
    try { await service.sweep(); break }
    catch (error) {
      if (attempt === 20 || error.code !== 'session-backup/trash-filesystem-busy') throw error
      await new Promise(resolve => setTimeout(resolve, 15))
    }
  }
  assert.equal(readFileSync(file.path, 'utf8'), file.content)
  assert.ok(existsSync(log))
  assert.equal(f.held.size, 0)
  assert.deepEqual(await f.ok('trash-list'), { entries: [], damaged: [] })
}, home => stallingFilesystem(home, 'commit')))

test('partial selection binds modified file confirmation, snapshots everything and restores only moved files', () => serviceFixture(async f => {
  const sessionIds = ['session-partial']
  const paths = ['a.md', 'b.md', 'c.md', 'd.md'].map(name => join(f.cwd, name))
  const log = f.add(sessionIds[0], paths.flatMap(path => ptcCreate(path, 'initial')))
  paths.forEach((path, i) => writeFileSync(path, i < 2 ? 'initial' : 'modified-' + i))
  const list = await f.ok('trash-files', { sessionIds })
  const [a, b] = list.files.map(row => row.selectId)
  const [c, d] = list.review.files.map(row => row.selectId)
  const body = { sessionIds, deletionScope: 'generated', versions: list.versions, reviewVersion: list.review.version, generatedIds: [a, c] }
  const preview = options => f.ok('trash-delete-preview', { ...body, ...options })
  for (const generatedIds of [[], [a, a], [paths[0]], ['0'.repeat(64)]]) {
    assert.ok((await f.request('trash-delete-preview', { ...body, generatedIds })).status >= 400)
  }
  assert.equal((await f.request('trash-delete-preview', { ...body, reviewVersion: undefined })).status, 409)
  const all = await preview({ generatedIds: [a, b, c, d] })
  assert.deepEqual(all.confirmChanges.map(row => row.id), [c, d])
  assert.equal((await f.request('trash-delete', { token: all.token, confirmedChangedIds: [c] })).status, 409)
  const first = await preview()
  assert.deepEqual(first.confirmChanges, [{ id: c, path: paths[2] }])
  assert.equal((await f.request('trash-delete', { token: first.token })).status, 409)
  assert.ok(paths.every(path => existsSync(path)) && existsSync(log))
  const plan = await preview()
  assert.deepEqual(plan.files.map(row => row.path).sort(), [paths[0], paths[2]])
  const result = await f.ok('trash-delete', { token: plan.token, confirmedChangedIds: [c] })
  assert.deepEqual(paths.map(path => existsSync(path)), [false, true, false, true])
  const folder = join(f.home, 'session-trash', result.trash.id, 'snapshots', sessionIds[0])
  const manifest = JSON.parse(readFileSync(join(folder, 'session', 'backup.json')))
  assert.deepEqual(manifest.generatedFiles.entries.map(row => row.path), paths.slice(0, 2))
  for (const [i, id] of [c, d].entries()) assert.equal(readFileSync(join(folder, 'retained', id), 'utf8'), 'modified-' + (i + 2))
  writeFileSync(paths[3], 'later work')
  await f.ok('trash-restore', { id: result.trash.id })
  assert.deepEqual(paths.map(path => readFileSync(path, 'utf8')), ['initial', 'initial', 'modified-2', 'later work'])
  assert.ok(existsSync(log))
}))

test('partial deletion checks only selected active references and rejects stale edits even after approval', () => serviceFixture(async f => {
  const sessionIds = ['session-select']
  const paths = ['one.md', 'two.md'].map(name => join(f.cwd, name))
  const upload = f.putUpload()
  const log = f.add(sessionIds[0], [upload.event, ...paths.flatMap(path => ptcCreate(path, 'initial'))])
  paths.forEach(path => writeFileSync(path, 'updated'))
  f.add('session-reader', [{ type: 'deliverables/presented', data: { files: [{ path: paths[1] }] } }])
  const list = await f.ok('trash-files', { sessionIds })
  const [one, two] = list.review.files.map(row => row.selectId)
  const body = { sessionIds, deletionScope: 'all', versions: list.versions, reviewVersion: list.review.version, generatedIds: [one] }
  const shared = await f.request('trash-delete-preview', { ...body, generatedIds: [one, two] })
  assert.equal(shared.data.error.code, 'session-backup/trash-shared')
  assert.equal(shared.data.error.details.conflicts[0].path, paths[1])
  const { token } = await f.ok('trash-delete-preview', body)
  writeFileSync(paths[0], 'changed')
  assert.equal((await f.request('trash-delete', { token, confirmedChangedIds: [one] })).status, 409)
  assert.equal((await f.request('trash-delete-preview', body)).status, 409)
  assert.ok([upload.path, log, ...paths].every(path => existsSync(path)))
  assert.deepEqual((await f.ok('trash-list')).entries, [])
}))

test('ordinary unverified files can be revealed independently of snapshot eligibility, links and unrelated paths cannot', () => serviceFixture(async f => {
  const opened = []
  f.services.desktopFiles = { hostDesktop: () => ({ available: true, fileManager: 'finder' }),
    open: async target => { opened.push(target); return { opened: true } } }
  const sessionIds = ['session-issue-targets']
  const path = join(f.cwd, 'unknown.txt')
  const missing = join(f.cwd, 'missing.txt')
  const other = join(f.cwd, 'other.txt')
  const bad = ptcCreate(path, 'original')
  bad.shift()
  f.add(sessionIds[0], [...bad, { type: 'deliverables/presented', data: { files: [{ path: missing }] } }])
  writeFileSync(path, 'actual')
  writeFileSync(other, 'other')
  const list = await f.ok('trash-files', { sessionIds })
  assert.equal(list.review, undefined)
  assert.deepEqual(list.issues.map((row, i) => [row.path, list.issueTargets[i]]).sort(), [[path, 'item'], [missing, 'parent']].sort())
  const act = (path, target) => f.request('trash-file-reveal', { sessionIds, path, target })
  assert.equal((await act(path, 'item')).status, 200)
  assert.equal((await act(missing, 'parent')).status, 200)
  assert.equal((await act(other, 'item')).status, 409)
  assert.equal((await f.request('trash-delete-preview', { sessionIds })).status, 409)
  renameSync(path, path + '.saved')
  symlinkSync(other, path)
  assert.equal((await act(path, 'item')).status, 409)
  assert.deepEqual(opened, [{ path, action: 'reveal' }, { path: f.cwd }])
}))

test('only the selected verified output moves when keeping modified and missing files in the snapshot', () => serviceFixture(async f => {
  const sessionIds = ['session-mixed']
  const absent = join(f.cwd, 'absent.txt')
  const edited = join(f.cwd, 'edited.txt')
  f.add(sessionIds[0], [...absentHistory(absent, 'history'), ...ptcCreate(edited, 'old')])
  writeFileSync(edited, 'modified')
  const generated = await f.nativeWrite(sessionIds[0])
  const { files, review, versions } = await f.ok('trash-files', { sessionIds })
  assert.equal(review.files.length, 2)
  const request = { sessionIds, deletionScope: 'generated', versions, reviewVersion: review.version, generatedIds: [files[0].selectId] }
  const { token, confirmChanges } = await f.ok('trash-delete-preview', request)
  assert.deepEqual(confirmChanges, [])
  const { trash } = await f.ok('trash-delete', { token })
  assert.equal(trash.generatedCount, 1)
  assert.equal(existsSync(generated.path), false)
  assert.equal(existsSync(absent), false)
  assert.equal(readFileSync(edited, 'utf8'), 'modified')
  const folder = join(f.home, 'session-trash', trash.id, 'snapshots', sessionIds[0])
  for (const row of JSON.parse(readFileSync(join(folder, 'retained.json')))) {
    assert.equal(readFileSync(join(folder, 'retained', row.id), 'utf8'), row.path === absent ? 'history' : 'modified')
  }
  await f.ok('trash-purge', { id: trash.id, confirmed: true })
  assert.equal(existsSync(folder), false)
  assert.equal(existsSync(absent), false)
  assert.equal(readFileSync(edited, 'utf8'), 'modified')
}))

function missingEdit(path) {
  const events = nativeHistory(path)
  events[3].data.meta.diffs.push({ ...events[3].data.meta.diffs[0] })
  return events
}

test('missing edit history needs separate acknowledgement and confirmation, preserving every recoverable byte', () => serviceFixture(async f => {
  const sessionIds = ['session-lost']
  const upload = f.putUpload()
  const lost = ['admin.html', 'script.js'].map(name => join(f.cwd, 'gone', name))
  const copies = Array.from({ length: 5 }, (_, i) => join(f.cwd, 'gone', i + '.txt'))
  const log = f.add(sessionIds[0], [upload.event, ...lost.flatMap(missingEdit), ...copies.flatMap(path => absentHistory(path, 'saved'))])
  const { review, lossReview, issues, files } = await f.ok('trash-files', { sessionIds })
  assert.equal(review, undefined)
  assert.equal(files.length, 1)
  assert.equal(issues.length, 7)
  assert.deepEqual(lossReview.files.filter(row => row.history === 'unavailable').map(row => row.path), lost)
  const body = { sessionIds, deletionScope: 'session', keepChangedVersion: lossReview.version }
  assert.equal((await f.request('trash-delete-preview', { sessionIds })).status, 409)
  assert.equal((await f.request('trash-delete-preview', body)).status, 409)
  body.acknowledgedMissingVersion = lossReview.version
  const omissions = lost.map(path => ({ path, reason: 'edit-sequence' }))
  for (const confirmedMissingVersion of [undefined, '0'.repeat(64)]) {
    const { token, confirmMissing } = await f.ok('trash-delete-preview', body)
    assert.deepEqual(confirmMissing.map(row => row.path), lost)
    assert.equal((await f.request('trash-delete', { token, confirmedMissingVersion })).status, 409)
    assert.equal((await f.request('trash-delete', { token, confirmedMissingVersion: lossReview.version })).status, 409)
    assert.ok(existsSync(log) && existsSync(upload.path))
  }
  const plan = await f.ok('trash-delete-preview', body)
  assert.equal(plan.missingVersion, lossReview.version)
  const { trash } = await f.ok('trash-delete', { token: plan.token, confirmedMissingVersion: plan.missingVersion })
  assert.equal(existsSync(log), false)
  assert.ok(existsSync(upload.path))
  assert.deepEqual((await f.ok('trash-list')).entries[0].sessions[0].omittedGeneratedFiles, omissions)
  const folder = join(f.home, 'session-trash', trash.id, 'snapshots', sessionIds[0])
  const manifest = JSON.parse(readFileSync(join(folder, 'session', 'backup.json')))
  assert.deepEqual(manifest.omittedGeneratedFiles, omissions)
  const saved = JSON.parse(readFileSync(join(folder, 'retained.json')))
  assert.deepEqual(saved.map(row => row.path), copies)
  for (const row of saved) assert.equal(readFileSync(join(folder, 'retained', row.id), 'utf8'), 'saved')
  mkdirSync(dirname(lost[0]))
  writeFileSync(lost[0], 'new user work')
  const restored = await f.ok('trash-restore', { id: trash.id })
  assert.deepEqual(restored.sessions[0].omittedGeneratedFiles, omissions)
  assert.ok(existsSync(log))
  assert.equal(readFileSync(lost[0], 'utf8'), 'new user work')
  assert.ok([lost[1], ...copies].every(path => !existsSync(path)))
  assert.equal(existsSync(folder), false)
}))

test('missing review rejects a reappearing path, an unsafe parent and an intervening log change', () => serviceFixture(async f => {
  const sessionIds = ['session-missing-race']
  const file = join(f.cwd, 'gone', 'formerly.txt')
  const log = f.add(sessionIds[0], missingEdit(file))
  const list = () => f.ok('trash-files', { sessionIds })
  const { lossReview } = await list()
  const request = { sessionIds, keepChangedVersion: lossReview.version, acknowledgedMissingVersion: lossReview.version }
  const run = async change => {
    const { token, missingVersion } = await f.ok('trash-delete-preview', request)
    change()
    assert.equal((await f.request('trash-delete', { token, confirmedMissingVersion: missingVersion })).status, 409)
    assert.ok(existsSync(log))
    assert.deepEqual((await f.ok('trash-list')).entries, [])
  }
  await run(() => symlinkSync(f.cwd, dirname(file)))
  assert.equal((await list()).lossReview, undefined)
  rmSync(dirname(file))
  await run(() => { mkdirSync(dirname(file)); writeFileSync(file, 'current') })
  assert.equal((await list()).lossReview, undefined)
  assert.equal(readFileSync(file, 'utf8'), 'current')
  rmSync(file)
  await run(() => appendFileSync(log, JSON.stringify({ type: 'fixture', data: {} }) + String.fromCharCode(10)))
  assert.equal((await f.request('trash-delete-preview', request)).status, 409)
}))

test('missing and modified outputs in different sessions require both confirmations for a batch', () => serviceFixture(async f => {
  const sessionIds = ['session-loss-a', 'session-loss-b']
  const lost = join(f.cwd, 'missing.js')
  const changed = join(f.cwd, 'edited.js')
  const upload = f.putUpload()
  f.add(sessionIds[0], [upload.event, ...missingEdit(lost)])
  f.add(sessionIds[1], ptcCreate(changed, 'old'))
  writeFileSync(changed, 'new')
  const { lossReview, versions } = await f.ok('trash-files', { sessionIds })
  const id = lossReview.files.find(row => row.path === changed).selectId
  const request = { sessionIds, versions, deletionScope: 'all', generatedIds: [id], reviewVersion: lossReview.version,
    acknowledgedMissingVersion: lossReview.version }
  const preview = () => f.ok('trash-delete-preview', request)
  for (const partial of [{ confirmedChangedIds: [id] }, { confirmedMissingVersion: lossReview.version }]) {
    assert.equal((await f.request('trash-delete', { token: (await preview()).token, ...partial })).status, 409)
    assert.ok(existsSync(upload.path) && existsSync(changed))
  }
  const { token, missingVersion, confirmChanges, confirmMissing } = await preview()
  assert.deepEqual(confirmChanges.map(row => row.id), [id])
  assert.deepEqual(confirmMissing.map(row => row.path), [lost])
  const { trash } = await f.ok('trash-delete', { token, confirmedMissingVersion: missingVersion, confirmedChangedIds: [id] })
  assert.ok(!existsSync(upload.path) && !existsSync(changed))
  await f.ok('trash-restore', { id: trash.id })
  assert.ok(existsSync(upload.path) && !existsSync(lost))
  assert.equal(readFileSync(changed, 'utf8'), 'new')
}))

function absentUpload(f) {
  const contents = Buffer.alloc(140, 41)
  const sha = createHash('sha256').update(contents).digest('hex')
  const ref = { attachmentId: 'sha256:' + sha, name: 'synthetic.png', bytes: contents.length, mediaType: 'image/png', width: 64, height: 64 }
  const folder = join(f.home, 'attachments', 'v1', 'objects')
  mkdirSync(folder, { recursive: true })
  return { folder, path: join(folder, sha.slice(0, 2), sha), contents,
    event: { type: 'user/message', data: { content: [{ type: 'image', attachment: ref }] } } }
}

for (const scope of ['session', 'attachments']) {
  test('missing upload requires two confirmations and keeps every available copy for ' + scope, () => serviceFixture(async f => {
    const sessionIds = ['session-absent-upload']
    const lost = absentUpload(f)
    const kept = f.putUpload()
    const log = f.add(sessionIds[0], [kept.event, lost.event, lost.event])
    const first = await f.request('trash-delete-preview', { sessionIds, deletionScope: scope })
    assert.equal(first.data.error.code, 'session-backup/trash-coverage')
    assert.ok(first.data.error.details.reloadInventory)
    const { lossReview, files, issues, versions } = await f.ok('trash-files', { sessionIds })
    assert.equal(files.length, 1)
    assert.equal(issues.length, 1)
    assert.equal(issues[0].category, 'attachments')
    assert.equal(lossReview.files[0].name, 'synthetic.png')
    assert.equal(lossReview.files[0].path, lost.path)
    const request = { sessionIds, deletionScope: scope, versions, keepChangedVersion: lossReview.version }
    assert.equal((await f.request('trash-delete-preview', request)).status, 409)
    request.acknowledgedMissingVersion = lossReview.version
    const preview = () => f.ok('trash-delete-preview', request)
    const initial = await preview()
    assert.equal((await f.request('trash-delete', { token: initial.token })).status, 409)
    assert.ok(existsSync(log) && existsSync(kept.alias))
    const plan = await preview()
    assert.equal(plan.confirmMissing[0].reason, 'missing-upload')
    assert.equal(plan.files.some(file => file.path === lost.path), false)
    const { trash } = await f.ok('trash-delete', { token: plan.token, confirmedMissingVersion: lossReview.version })
    assert.equal(existsSync(kept.alias), scope === 'session')
    const directory = join(f.home, 'session-trash', trash.id, 'snapshots', sessionIds[0])
    const manifest = JSON.parse(readFileSync(join(directory, 'backup.json')))
    assert.deepEqual(manifest.omittedAttachments, trash.sessions[0].omittedAttachments)
    assert.equal(manifest.omittedAttachments[0].path, lost.path)
    assert.equal(manifest.attachmentFiles.entries.length, 1)
    assert.equal(readFileSync(join(directory, manifest.attachmentFiles.entries[0].payload), 'utf8'), kept.contents)
    const { validateAttachmentPayload } = await import('../attachment-payload.js')
    await assert.rejects(validateAttachmentPayload(directory, manifest.attachmentFiles), /does not match/)
    await f.ok('trash-restore', { id: trash.id })
    assert.ok(existsSync(log) && !existsSync(lost.path))
    assert.equal(readFileSync(kept.alias, 'utf8'), kept.contents)
    assert.equal(lstatSync(kept.path).ino, lstatSync(kept.alias).ino)
  }))
}

test('missing upload folder is bounded and a reappearance or symlink blocks execution', () => serviceFixture(async f => {
  const sessionIds = ['session-upload-folder']
  const lost = absentUpload(f)
  const log = f.add(sessionIds[0], [lost.event])
  const opened = []
  f.services.desktopFiles = { hostDesktop: () => ({ available: true, fileManager: 'finder' }),
    open: async target => { opened.push(target); return { opened: true } } }
  const list = () => f.ok('trash-files', { sessionIds })
  const { lossReview, issueTargets } = await list()
  assert.deepEqual(issueTargets, ['upload-folder'])
  const show = path => f.request('trash-file-reveal', { sessionIds, path, target: 'upload-folder' })
  assert.equal((await show(lost.path)).status, 200)
  assert.equal((await show(lost.path + 'x')).status, 409)
  const request = { sessionIds, keepChangedVersion: lossReview.version, acknowledgedMissingVersion: lossReview.version }
  const { token } = await f.ok('trash-delete-preview', request)
  mkdirSync(dirname(lost.path))
  assert.deepEqual((await list()).issueTargets, ['parent'])
  writeFileSync(lost.path, lost.contents, { mode: 0o600 })
  assert.equal((await f.request('trash-delete', { token, confirmedMissingVersion: lossReview.version })).status, 409)
  assert.ok(existsSync(log))
  assert.deepEqual(readFileSync(lost.path), lost.contents)
  rmSync(dirname(lost.path), { recursive: true })
  symlinkSync(f.cwd, dirname(lost.path))
  assert.ok((await show(lost.path)).status >= 400)
  assert.ok((await f.request('trash-delete-preview', request)).status >= 400)
  assert.deepEqual(opened, [{ path: lost.folder }])
  assert.ok(existsSync(log))
}))

test('a remaining alias blocks omission and a new alias invalidates an approved missing upload', () => serviceFixture(async f => {
  const sessionIds = ['session-upload-alias']
  const upload = f.putUpload()
  const log = f.add(sessionIds[0], [upload.event])
  rmSync(upload.path)
  assert.equal((await f.request('trash-files', { sessionIds })).data.error.code, 'ATTACHMENT_PARTIAL')
  rmSync(upload.alias)
  const { lossReview } = await f.ok('trash-files', { sessionIds })
  const { token } = await f.ok('trash-delete-preview', { sessionIds, keepChangedVersion: lossReview.version, acknowledgedMissingVersion: lossReview.version })
  writeFileSync(upload.alias, 'another file')
  assert.ok((await f.request('trash-delete', { token, confirmedMissingVersion: lossReview.version })).status >= 400)
  assert.ok(existsSync(log))
  assert.equal(readFileSync(upload.alias, 'utf8'), 'another file')
}))

test('missing upload and generated file share a review without bypassing selected upload references', () => serviceFixture(async f => {
  const sessionIds = ['session-omitted-mixed']
  const lost = absentUpload(f)
  const upload = f.putUpload()
  const output = join(f.cwd, 'unrecoverable.txt')
  const log = f.add(sessionIds[0], [lost.event, upload.event, ...missingEdit(output)])
  f.add('session-live-reader', [upload.event])
  const { lossReview } = await f.ok('trash-files', { sessionIds })
  const body = { sessionIds, keepChangedVersion: lossReview.version, acknowledgedMissingVersion: lossReview.version }
  const blocked = await f.request('trash-delete-preview', { ...body, deletionScope: 'attachments' })
  assert.equal(blocked.data.error.code, 'session-backup/trash-shared')
  assert.ok(existsSync(log) && existsSync(upload.path))
  const plan = await f.ok('trash-delete-preview', body)
  assert.deepEqual(plan.confirmMissing.map(row => row.path), [lost.path, output])
  const { trash } = await f.ok('trash-delete', { token: plan.token, confirmedMissingVersion: plan.missingVersion })
  assert.equal(trash.sessions[0].omittedAttachments[0].path, lost.path)
  assert.equal(trash.sessions[0].omittedGeneratedFiles[0].path, output)
  assert.ok(existsSync(upload.path))
  await f.ok('trash-restore', { id: trash.id })
  assert.ok(existsSync(log))
}))

const childOf = (parentSession, origin = 'subagent') => ({ origin, parentSession })
for (const deletionScope of ['session', 'attachments', 'generated', 'all']) test('group round trip ' + deletionScope, () => serviceFixture(async f => {
  const upload = f.putUpload()
  const parent = f.add('root', [upload.event])
  const child = f.add('child', [upload.event, {type:'subagent/descriptor',data:{label:'Task'}}, {type:'session/title',data:{title:'Title'}}], childOf('root'))
  const side = f.add('side', [], childOf('child', 'side'))
  const output = await f.nativeWrite('side')
  const fork = f.add('fork', [], {parentSession:'root'})
  const rewind = f.add('rewind', [], childOf('root','rewind'))
  const body = {sessionIds:['root'],deletionScope}
  const g = await f.ok('trash-group',body)
  assert.deepEqual(g.sessionIds,['child','root','side'])
  assert.equal(g.children[0].label,'Task'); assert.equal(g.children[0].title,'Title')
  assert.deepEqual((await f.ok('trash-group',{sessionIds:['root','child']})).sessionIds,g.sessionIds)
  const inventory = await f.ok('trash-files',body)
  assert.equal(inventory.groupVersion,g.version)
  assert.equal(inventory.files.length,2)
  assert.equal((await f.request('trash-delete-preview',body)).status,409)
  const request = {...body,groupVersion:g.version, versions:inventory.versions}
  const wrong = await f.ok('trash-delete-preview',request)
  assert.equal((await f.request('trash-delete',{token:wrong.token})).status,409)
  const plan = await f.ok('trash-delete-preview',request)
  assert.equal(new Set(plan.files.map(row=>row.path)).size, plan.files.length)
  const receipt = await f.ok('trash-delete',{token:plan.token,confirmedGroupVersion:g.version})
  assert.deepEqual(receipt.sessionIds,g.sessionIds)
  assert.deepEqual(receipt.trash.sessions.map(r=>r.sessionId),['root','child','side'])
  assert.equal(receipt.trash.sessions[1].origin,'subagent')
  assert.ok(![parent,child,side].some(p=>existsSync(p)) && existsSync(fork) && existsSync(rewind))
  assert.equal(existsSync(upload.path),!['all','attachments'].includes(deletionScope))
  assert.equal(existsSync(output.path),!['all','generated'].includes(deletionScope))
  await f.ok('trash-restore',{id:receipt.trash.id})
  assert.deepEqual(f.workspace.sessionIds,['root','fork','rewind'])
  assert.ok([parent,child,side,upload.path,upload.alias,output.path].every(p=>existsSync(p)))
  assert.deepEqual((await f.ok('trash-list')).entries,[])
}))
for (const late of [true,false]) test('group external reader ' + late, () => serviceFixture(async f => {
  const upload=f.putUpload()
  const root=f.add('root',[upload.event]); const child=f.add('child',[upload.event],childOf('root'))
  const {version}=await f.ok('trash-group',{sessionIds:['root']})
  const request={sessionIds:['root'],groupVersion:version,deletionScope:'attachments'}
  const plan=late && await f.ok('trash-delete-preview',request)
  f.add('independent',[upload.event],childOf('root','rewind'))
  const res=late ? await f.request('trash-delete',{token:plan.token,confirmedGroupVersion:version}) : await f.request('trash-delete-preview',request)
  assert.equal(res.data.error.code,'session-backup/trash-shared')
  assert.deepEqual([...new Set(res.data.error.details.conflicts.map(c=>c.sessionId))],['independent'])
  assert.ok([root,child,upload.path].every(p=>existsSync(p)))
}))
test('group changed after preview',()=>serviceFixture(async f=>{
  const p=f.add('root'); const c=f.add('child',[],childOf('root'))
  const {version}=await f.ok('trash-group',{sessionIds:['root']})
  const {token}=await f.ok('trash-delete-preview',{sessionIds:['root'],groupVersion:version})
  const late=f.add('new',[],childOf('child'))
  assert.equal((await f.request('trash-delete',{token,confirmedGroupVersion:version})).status,409)
  assert.ok([p,c,late].every(p=>existsSync(p)))
}))

test('group snapshot failure does not move either session or the upload',()=>serviceFixture(async f=>{
  const upload=f.putUpload()
  const parent=f.add('root',[upload.event]);const child=f.add('child',[upload.event],childOf('root'))
  const request={sessionIds:['root'],deletionScope:'attachments'}
  const {version}=await f.ok('trash-group',request)
  const {token}=await f.ok('trash-delete-preview',{...request,groupVersion:version})
  const result=await f.request('trash-delete',{token,confirmedGroupVersion:version})
  assert.notEqual(result.status,200)
  assert.ok([parent,child,upload.path,upload.alias].every(p=>existsSync(p)))
  assert.equal(f.held.size,0)
}, home=>{
  const worker=trashFilesystem(home)
  return (task,args,options)=>{
    if(task==='snapshot' && args[2].id==='child')throw new Error('injected failure in child snapshot')
    return worker(task,args,options)
  }
}))

test('group retention purges snapshots together after seven days',()=>serviceFixture(async f=>{
  const upload=f.putUpload();f.add('root',[upload.event]);f.add('child',[upload.event],childOf('root'))
  const request={sessionIds:['root']}
  const {version}=await f.ok('trash-group',request)
  const {token}=await f.ok('trash-delete-preview',{...request,groupVersion:version})
  const {trash}=await f.ok('trash-delete',{token,confirmedGroupVersion:version})
  const dir=join(f.home,'session-trash',trash.id)
  f.advance(SESSION_TRASH_RETENTION_MS-1);await f.restart().sweep()
  for(const id of ['root','child'])assert.ok(existsSync(join(dir,'snapshots',id)))
  f.advance(1);await f.restart().sweep()
  assert.equal(existsSync(dir),false);assert.ok(existsSync(upload.path))
}))

test('group rejects parent cycles',()=>serviceFixture(async f=>{
  f.add('root',[],childOf('child'));f.add('child',[],childOf('root'))
  assert.equal((await f.request('trash-group',{sessionIds:['root']})).status,409)
}))
