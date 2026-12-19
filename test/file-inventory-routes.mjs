/** Registered-file UI routes: real private fixtures, native opener always stubbed. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, writeFile, realpath, rm, symlink, link } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { apply, createBackup, createCleanupFileService } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore } from '../attachments.js'
import { createLegacyBackupPreview } from './fixtures/legacy-backup-preview.mjs'
import { fixtureTrash, fixtureTrashItem } from './fixtures/trash.mjs'
import { recordingTrashItem } from './fixtures/fake-trash.mjs'

async function fixture(run, available = true, dependencies = { trashBackup: fixtureTrash, trashItem: fixtureTrashItem }) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, 'dsh-file-inventory-routes-')))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith('dsh-file-inventory-routes-'))
  const home = join(root, 'home')
  await mkdir(home, { mode: 0o700 })
  const calls = []
  const disposers = []
  const routes = new Map()
  const services = new Map()
  const records = new Map()
  const controller = {
    workspaceDesktop: () => ({ name: 'fixture-host', available, fileManager: 'finder' }),
    openWorkspacePath: async request => { calls.push({ action: 'open', ...request }); return { opened: true } },
  }
  services.set('sessionController', controller)
  services.set('sessionQuery', { readTitle: async id => `Title ${id}` })
  services.set('sessionPersistence', {
    async list() { return [...records.values()].map(row => ({ header: row.header })) },
    async open(id, mode) {
      assert.equal(mode, 'read')
      const row = records.get(id)
      assert.ok(row, 'reference readers address only this fixture corpus')
      return {
        header: row.header,
        async read(offset, length) {
          const events = (await readFile(row.log, 'utf8')).trim().split('\n').map(JSON.parse).slice(1)
          return { events: events.slice(offset, offset + length) }
        },
        async close() {},
      }
    },
  })
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    logger: { warn() {}, error() {} },
    effect: runEffect => { const dispose = runEffect(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    connection: { fetch: { register: route => { assert.equal(route.requestBody, 'buffered', 'live Connection contract requires an explicit body mode even for GET'); routes.set(route.path, route); return () => routes.delete(route.path) } } },
  }
  apply(ctx, { home }, dependencies)
  const request = async (action, body) => {
    const path = `/api/session.backup.${action}`
    const route = routes.get(path)
    assert.ok(route)
    const method = body === undefined ? 'GET' : 'POST'
    assert.ok(route.methods.includes(method))
    const response = await route.fetch(new Request(`http://fixture.invalid${path}`, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return { status: response.status, data: await response.json() }
  }
  try { await run({ root, home, request, services, records, calls, controller, artifacts: new SessionArtifactStore(home) }) }
  finally {
    for (const dispose of disposers.reverse()) await dispose()
    const target = await realpath(root)
    assert.equal(target, root)
    assert.equal(dirname(target), parent)
    assert.ok(basename(target).startsWith('dsh-file-inventory-routes-'))
    await rm(target, { recursive: true, force: true })
  }
}
const sessionId = () => `session-${randomUUID()}`

async function backupWithFiles(f, { content = 'archived report', stamp = '20261204-180000', image = false, uploadContent = 'uploaded document' } = {}) {
  const id = sessionId()
  const cwd = join(f.root, 'workspace-' + id)
  const session = join(f.home, 'sessions', 'fixture-project', id)
  await Promise.all([cwd, session].map(path => mkdir(path, { recursive: true, mode: 0o700 })))
  const report = join(cwd, 'report.txt')
  await writeFile(report, content, { mode: 0o600 })
  const artifact = await f.artifacts.save(id, 'registered.csv', 'a,b\n1,2\n')
  const uploadBytes = uploadContent
  const hash = createHash('sha256').update(uploadBytes).digest('hex')
  const canonical = join(f.home, 'attachments', 'v1', 'file-objects', hash.slice(0, 2), hash)
  await mkdir(dirname(canonical), { recursive: true, mode: 0o700 })
  await writeFile(canonical, uploadBytes, { mode: 0o600 })
  const uploadRoot = join(f.home, 'attachments', 'v1', 'files', hash.slice(0, 2), hash)
  await mkdir(uploadRoot, { recursive: true, mode: 0o700 })
  const upload = join(uploadRoot, 'upload.txt')
  await link(canonical, upload)
  const events = [
    { type: 'session', version: 4, id, cwd, createdAt: 1, isSeeded: false, delegationDepth: 0 },
    { type: 'deliverables/presented', data: { files: [{ path: report }] } },
    { type: 'user/message', data: { content: [{ attachment: { attachmentId: 'sha256:' + hash,
      bytes: Buffer.byteLength(uploadBytes), mediaType: 'text/plain', name: 'upload.txt' } }] } },
  ]
  if (image) {
    const data = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0])
    const hash = createHash('sha256').update(data).digest('hex')
    const path = join(f.home, 'attachments', 'v1', 'objects', hash.slice(0, 2), hash)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, data, { mode: 0o600 })
    events.push({ type: 'user/message', data: { content: [{ attachment: { attachmentId: 'sha256:' + hash,
      bytes: data.length, mediaType: 'image/png', width: 1, height: 1 } }] } })
  }
  const log = join(session, 'session.v4.jsonl')
  await writeFile(log, events.map(event => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 })
  f.records.set(id, { header: events[0], log })
  const backup = await createBackup({}, id, { home: f.home, title: 'Open files fixture', stamp, beforeDelete: false })
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  const contents = (await f.request('contents', { path: backup.path })).data.contents
  return { id, cwd, session, report, artifact, upload, canonical, backup, manifestPath, manifest, contents }
}

const openBackupItem = (f, row, item, changes = {}) => f.request('backup-file-action', {
  path: row.backup.path, itemId: item.id, itemToken: item.itemToken, action: 'open', ...changes,
})

const legacyPreview = (f, row, item) => createLegacyBackupPreview(f.home, join(f.home, 'backups', 'sessions'), row.backup.path, item,
  row.manifest[{ generated: 'generatedFiles', artifacts: 'artifactFiles', attachments: 'attachmentFiles' }[item.category]].entries[Number(item.id.split(':')[1]) - 1])

test('backup contents retain recorded source paths and exact archive paths without inventing upload originals', () => fixture(async f => {
  const row = await backupWithFiles(f)
  for (const item of row.contents.items) {
    const entry = row.manifest[{ generated: 'generatedFiles', artifacts: 'artifactFiles', attachments: 'attachmentFiles' }[item.category]].entries[0]
    assert.equal(item.backupPath, join(row.backup.path, entry.payload))
    assert.deepEqual(item.sourcePaths, item.category === 'generated' ? [row.report] : [], 'only explicitly recorded original paths are shown')
  }
  const directory = join(row.cwd, 'recorded-empty-folder')
  const skipped = join(row.cwd, 'missing-report.txt')
  row.manifest.generatedFiles.directories.push({ id: 'recorded-directory', path: directory })
  row.manifest.generatedFiles.skipped.push({ path: skipped, reason: 'Missing source' })
  row.manifest.generatedFiles.skipped.push({ path: '/unsafe/../misleading-path', paths: ['/safe/original.txt', '/safe/original.txt', 'relative.txt', '/unsafe/control\npath'], payload: '../outside', reason: 'Unsafe source' })
  await writeFile(row.manifestPath, JSON.stringify(row.manifest), { mode: 0o600 })
  const items = (await f.request('contents', { path: row.backup.path })).data.contents.items
  const folder = items.find(item => item.kind === 'directory')
  assert.deepEqual(folder.sourcePaths, [directory])
  assert.equal(folder.backupPath, undefined, 'recorded directories have no archived payload file')
  const missing = items.find(item => item.names.includes('missing-report.txt'))
  assert.deepEqual(missing.sourcePaths, [skipped])
  assert.equal(missing.backupPath, undefined, 'skipped files are not presented as archived copies')
  const unsafe = items.find(item => item.sourcePaths.includes('/safe/original.txt'))
  assert.deepEqual(unsafe.sourcePaths, ['/safe/original.txt'])
  assert.equal(unsafe.backupPath, undefined)
}))

test('Finder reveal and default open use the same validated archived payload without creating previews', () => fixture(async f => {
  const row = await backupWithFiles(f)
  await Promise.all([row.report, row.artifact.path, row.upload, row.canonical].map(path => rm(path)))
  for (const item of row.contents.items) {
    const expected = await readFile(item.backupPath)
    const response = await openBackupItem(f, row, item, { action: 'reveal' })
    assert.equal(response.status, 200, JSON.stringify(response.data))
    assert.equal(response.data.opened, true)
    assert.deepEqual(f.calls.at(-1), { path: item.backupPath, action: 'reveal' })
    assert.ok(item.backupPath.startsWith(row.backup.path + '/'))
    assert.deepEqual(await readFile(item.backupPath), expected)
    assert.equal((await openBackupItem(f, row, item)).status, 200)
    assert.deepEqual(f.calls.at(-1), { path: item.backupPath, action: 'open' })
    assert.deepEqual(await readFile(item.backupPath), expected)
  }
  const calls = f.calls.length
  assert.equal((await openBackupItem(f, row, row.contents.items[0], { action: 'reveal', itemToken: '0'.repeat(64) })).status, 409)
  assert.equal(f.calls.length, calls, 'stale reveal requests never reach Finder')
  assert.deepEqual(JSON.parse(await readFile(row.manifestPath, 'utf8')), row.manifest)
  await assert.rejects(lstat(join(f.home, 'session-backup-previews')), { code: 'ENOENT' })
}))

test('backup file actions directly open all archived categories after originals disappear and create no files', () => fixture(async f => {
  const row = await backupWithFiles(f)
  assert.equal(row.contents.desktop.available, true)
  assert.equal(row.contents.items.length, 3)
  await Promise.all([row.report, row.artifact.path, row.upload, row.canonical].map(path => rm(path)))
  const expected = { generated: 'archived report', artifacts: 'a,b\n1,2\n', attachments: 'uploaded document' }
  const before = await readdir(f.home, { recursive: true })
  for (const item of row.contents.items) {
    assert.equal(item.openable, true)
    assert.match(item.itemToken, /^[a-f0-9]{64}$/)
    const response = await openBackupItem(f, row, item)
    assert.equal(response.status, 200, JSON.stringify(response.data))
    assert.equal(response.data.opened, true)
    const opened = f.calls.at(-1).path
    assert.equal(opened, item.backupPath)
    assert.equal(await readFile(opened, 'utf8'), expected[item.category])
    assert.equal((await openBackupItem(f, row, item)).status, 200)
    assert.equal(f.calls.at(-1).path, opened, 'repeated opening keeps the exact archive path')
  }
  assert.deepEqual(await readdir(f.home, { recursive: true }), before, 'opening adds no cache, alias, or ownership record')
  assert.deepEqual(JSON.parse(await readFile(row.manifestPath, 'utf8')), row.manifest)
}))

test('reopening an edited archive refuses its changed contents and preserves the live source', () => fixture(async f => {
  const row = await backupWithFiles(f)
  const item = row.contents.items.find(item => item.category === 'generated')
  assert.equal((await openBackupItem(f, row, item)).status, 200)
  const first = f.calls.at(-1).path
  assert.equal(first, item.backupPath)
  await writeFile(first, 'edited archive')
  await writeFile(row.report, 'changed live original')
  const calls = f.calls.length
  assert.equal((await openBackupItem(f, row, item)).status, 409)
  assert.equal(f.calls.length, calls)
  assert.equal(await readFile(first, 'utf8'), 'edited archive')
  assert.equal(await readFile(row.report, 'utf8'), 'changed live original')
  await assert.rejects(lstat(join(f.home, 'session-backup-previews')), { code: 'ENOENT' })
}))

test('an edited legacy preview does not block opening or locating the intact archived file', () => fixture(async f => {
  const row = await backupWithFiles(f)
  const item = row.contents.items.find(item => item.category === 'generated')
  const preview = await legacyPreview(f, row, item)
  const record = join(dirname(preview), '.preview.json')
  const ownership = await readFile(record)
  await writeFile(preview, 'user-edited legacy preview')
  for (const action of ['open', 'reveal']) {
    assert.equal((await openBackupItem(f, row, item, { action })).status, 200)
    assert.deepEqual(f.calls.at(-1), { path: item.backupPath, action })
  }
  assert.equal(await readFile(preview, 'utf8'), 'user-edited legacy preview')
  assert.deepEqual(await readFile(record), ownership)
  assert.equal((await readdir(join(f.home, 'session-backup-previews'))).length, 1)
}))

test('backup-only removal still cleans legacy registered previews and reports their actual bytes', () => fixture(async f => {
  const row = await backupWithFiles(f)
  const opened = []
  for (const item of row.contents.items) {
    opened.push(await legacyPreview(f, row, item))
  }
  const response = await f.request('remove', { path: row.backup.path, deletionScope: 'session' })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  const removed = response.data.removed
  assert.equal(removed.previews.removed, 3)
  assert.equal(removed.previews.bytes, row.contents.items.reduce((sum, item) => sum + item.bytes, 0))
  assert.deepEqual(removed.previews.failed, [])
  for (const path of opened) await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.equal(await readFile(row.canonical, 'utf8'), 'uploaded document', 'backup-only scope retains the original upload object')
}))

test('failure to prune an empty backup group still cleans previews and reports completed removal', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, () => fixture(async f => {
  const row = await backupWithFiles(f)
  const preview = await legacyPreview(f, row, row.contents.items[0])
  const root = dirname(dirname(row.backup.path))
  assert.equal(root, join(f.home, 'backups', 'sessions'))
  await chmod(root, 0o500)
  try {
    const response = await f.request('remove', { path: row.backup.path })
    assert.equal(response.status, 200, JSON.stringify(response.data))
    assert.equal(response.data.removed.previews.removed, 1)
    assert.ok(response.data.removed.warnings.some(reason => reason.includes('empty group could not be pruned')))
    await assert.rejects(readFile(row.manifestPath), { code: 'ENOENT' })
    await assert.rejects(readFile(preview), { code: 'ENOENT' })
  } finally { await chmod(root, 0o700) }
}))

test('a successful restore consumes its backup and the associated registered preview', () => fixture(async f => {
  const row = await backupWithFiles(f)
  const item = row.contents.items.find(item => item.category === 'attachments')
  const preview = await legacyPreview(f, row, item)
  assert.ok(row.session.startsWith(f.root + '/'))
  await rm(row.session, { recursive: true })
  const response = await f.request('restore', { path: row.backup.path })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.restored.backupConsumed, true)
  assert.equal(response.data.restored.previews.removed, 1)
  assert.deepEqual(response.data.restored.previews.failed, [])
  await assert.rejects(readFile(preview), { code: 'ENOENT' })
  assert.match(await readFile(join(row.session, 'session.v4.jsonl'), 'utf8'), /attachmentId/)
}))

test('batch backup removal cleans each selected backup preview', () => fixture(async f => {
  const first = await backupWithFiles(f)
  const second = await backupWithFiles(f, { uploadContent: 'second uploaded document' })
  const opened = []
  for (const row of [first, second]) {
    opened.push(await legacyPreview(f, row, row.contents.items[0]))
  }
  const response = await f.request('remove-batch', { items: [first, second].map(row => ({
    path: row.backup.path, deletionScope: 'session', operationId: `op-${randomUUID()}`,
  })) })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.items.length, 2)
  for (const item of response.data.items) {
    assert.equal(item.success, true)
    assert.equal(item.result.previews.removed, 1)
    assert.deepEqual(item.result.previews.failed, [])
  }
  for (const path of opened) await assert.rejects(readFile(path), { code: 'ENOENT' })
}))

test('backup removal reports an edited preview as retained after the archive is removed', () => fixture(async f => {
  const row = await backupWithFiles(f)
  const preview = await legacyPreview(f, row, row.contents.items[0])
  await writeFile(preview, 'external application edits')
  const response = await f.request('remove', { path: row.backup.path })
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.equal(response.data.removed.previews.removed, 0)
  assert.equal(response.data.removed.previews.retained, 1)
  assert.equal(response.data.removed.previews.failed.length, 1)
  assert.equal(typeof response.data.removed.previews.failed[0].reason, 'string')
  assert.equal(await readFile(preview, 'utf8'), 'external application edits')
  await assert.rejects(readFile(row.manifestPath), { code: 'ENOENT' })
}))

test('images and zero-byte files use their existing archive paths without extension aliases', () => fixture(async f => {
  const row = await backupWithFiles(f, { content: '', image: true })
  const image = row.contents.items.find(item => item.kind === 'image')
  assert.equal((await openBackupItem(f, row, image)).status, 200)
  assert.equal(f.calls.at(-1).path, image.backupPath)
  assert.equal(basename(image.backupPath).includes('.'), false, 'the existing payload filename is not renamed')
  const empty = row.contents.items.find(item => item.category === 'generated')
  assert.equal(empty.bytes, 0)
  assert.equal(empty.openable, true)
  assert.equal((await openBackupItem(f, row, empty)).status, 200)
  assert.equal(f.calls.at(-1).path, empty.backupPath)
  assert.equal((await readFile(f.calls.at(-1).path)).length, 0)
  await assert.rejects(lstat(join(f.home, 'session-backup-previews')), { code: 'ENOENT' })
}))

test('same-session backup snapshots and file tokens cannot open another version by ordinal', () => fixture(async f => {
  const row = await backupWithFiles(f)
  const old = row.contents.items.find(item => item.category === 'generated')
  await writeFile(row.report, 'newer snapshot')
  const later = await createBackup({}, row.id, { home: f.home, title: 'Later snapshot', stamp: '20261204-180001', beforeDelete: false })
  const current = (await f.request('contents', { path: later.path })).data.contents.items.find(item => item.category === 'generated')
  assert.equal((await openBackupItem(f, row, old, { path: later.path })).status, 409)
  assert.equal((await openBackupItem(f, row, old)).status, 200)
  assert.equal(await readFile(f.calls.at(-1).path, 'utf8'), 'archived report')
  assert.equal((await openBackupItem(f, row, current, { path: later.path })).status, 200)
  assert.equal(await readFile(f.calls.at(-1).path, 'utf8'), 'newer snapshot')
  const count = f.calls.length
  const changed = { ...row.manifest, createdAt: '2026-12-04T18:00:02.000Z' }
  await writeFile(row.manifestPath, JSON.stringify(changed), { mode: 0o600 })
  assert.equal((await openBackupItem(f, row, old)).status, 409)
  assert.equal(f.calls.length, count)
}))

test('backup opening rejects arbitrary paths, stale tokens, skipped files and missing desktop acknowledgment', () => fixture(async f => {
  const row = await backupWithFiles(f)
  const item = row.contents.items.find(item => item.category === 'artifacts')
  for (const changes of [
    { path: row.report }, { itemId: 'artifacts:999' }, { itemToken: '0'.repeat(64) },
    { itemToken: undefined }, { application: 'com.fixture.editor' }, { action: 'execute' },
    { path: row.backup.path + '/../' + basename(row.backup.path) },
  ]) {
    const response = await openBackupItem(f, row, item, changes)
    assert.ok(response.status >= 400, JSON.stringify(response))
  }
  assert.deepEqual(f.calls, [])
  row.manifest.generatedFiles.skipped.push({ path: join(row.cwd, 'not-backed.txt'), reason: 'Not included' })
  await writeFile(row.manifestPath, JSON.stringify(row.manifest), { mode: 0o600 })
  const missing = (await f.request('contents', { path: row.backup.path })).data.contents.items.find(item => item.included === false)
  assert.equal(missing.openable, false)
  assert.equal((await openBackupItem(f, row, missing)).status, 409)
  f.controller.openWorkspacePath = async () => ({ opened: false })
  assert.equal((await openBackupItem(f, row, item)).status, 409)
}))

for (const category of ['generated', 'artifacts', 'attachments']) test(`${category} corrupt, linked or missing archived payloads never reach the native opener`, () => fixture(async f => {
  const row = await backupWithFiles(f)
  const item = row.contents.items.find(item => item.category === category)
  const payload = item.backupPath
  assert.ok(payload.startsWith(row.backup.path + '/'))
  const expected = await readFile(payload)
  await writeFile(payload, 'corrupt')
  for (const action of ['open', 'reveal']) assert.ok((await openBackupItem(f, row, item, { action })).status >= 400)
  await rm(payload)
  await symlink(row.artifact.path, payload)
  for (const action of ['open', 'reveal']) assert.ok((await openBackupItem(f, row, item, { action })).status >= 400)
  await rm(payload)
  await writeFile(payload, expected, { mode: 0o600 })
  await link(payload, join(f.root, 'unexpected-payload-link'))
  for (const action of ['open', 'reveal']) assert.ok((await openBackupItem(f, row, item, { action })).status >= 400)
  await rm(payload)
  for (const action of ['open', 'reveal']) assert.ok((await openBackupItem(f, row, item, { action })).status >= 400)
  assert.deepEqual(f.calls, [])
  await assert.rejects(lstat(join(f.home, 'session-backup-previews')), { code: 'ENOENT' })
}))

test('a native default-open failure never falls back to creating a preview copy', () => fixture(async f => {
  const row = await backupWithFiles(f, { image: true })
  const item = row.contents.items.find(item => item.kind === 'image')
  f.controller.openWorkspacePath = async request => {
    f.calls.push(request)
    throw new Error('No default application for this archived filename')
  }
  const before = await readdir(f.home, { recursive: true })
  const response = await openBackupItem(f, row, item)
  assert.ok(response.status >= 400)
  assert.deepEqual(f.calls, [{ path: item.backupPath }])
  assert.deepEqual(await readdir(f.home, { recursive: true }), before)
}))

test('a Host without native opening still exposes backup files and returns a deliberate unavailable error', () => fixture(async f => {
  const row = await backupWithFiles(f)
  assert.equal(row.contents.desktop.available, false)
  const item = row.contents.items.find(item => item.category === 'generated')
  assert.equal(item.openable, true)
  assert.equal((await openBackupItem(f, row, item)).status, 409)
  assert.deepEqual(f.calls, [])
}, false))


test('inventory fingerprint changes when file safety state changes without changing counts or bytes', () => fixture(async f => {
  const id = sessionId()
  const file = await f.artifacts.save(id, 'same-size.txt', 'same bytes')
  const before = (await f.request('cleanup-inventory')).data.groups.find(group => group.sessionId === id)
  assert.ok(before?.fingerprint)
  await writeFile(file.path, 'SAME bytes')
  const after = (await f.request('cleanup-inventory')).data.groups.find(group => group.sessionId === id)
  const detail = await f.request('cleanup-files', { sessionId: id })
  assert.equal(after.count, before.count)
  assert.equal(after.bytes, before.bytes)
  assert.notEqual(after.fingerprint, before.fingerprint)
  assert.equal(detail.data.fingerprint, after.fingerprint)
  assert.equal(detail.data.files[0].status, 'unsafe')
}))

test('attachment summaries stay lazy and details are cacheable only across a stable source revision', () => fixture(async f => {
  const id = sessionId()
  const guard = { blocked: () => false }
  let revision = 'attachment-v1'
  let changedWhileReading = false
  let status = 'pending'
  let reads = 0
  const uploads = {
    inventory: async options => {
      assert.equal(options.includeFingerprint, true)
      assert.equal(options.guard, guard)
      return [{ sessionId: id, count: 1, bytes: 1, fingerprint: revision }]
    },
    fingerprint: async () => revision,
    files: async () => {
      reads += 1
      if (changedWhileReading) revision = 'attachment-v2'
      return [{ id: 'file:' + 'a'.repeat(64), kind: 'file', bytes: 1, available: true, status, paths: ['/fixture/upload'] }]
    },
  }
  const service = createCleanupFileService({ get: key => f.services.get(key) },
    { home: f.home, backupRoot: join(f.home, 'backups', 'sessions') }, f.artifacts, uploads, () => guard)
  const summary = await service.inventory()
  assert.equal(reads, 0, 'summaries must not load or hash attachment details')
  assert.match(summary.groups[0].fingerprint, /^[a-f0-9]{64}$/)
  const stable = await service.files(id)
  assert.equal(stable.fingerprint, summary.groups[0].fingerprint)
  changedWhileReading = true
  const changed = await service.files(id)
  assert.equal(changed.files.length, 1, 'uncertain versions must not hide readable details')
  assert.equal(changed.fingerprint, null, 'a change during the read cannot certify old details as current')
  changedWhileReading = false
  const nextSummary = await service.inventory()
  assert.notEqual(nextSummary.groups[0].fingerprint, summary.groups[0].fingerprint)
  assert.equal((await service.files(id)).fingerprint, nextSummary.groups[0].fingerprint)
  for (status of ['unverified', 'unsafe']) {
    assert.equal((await service.files(id)).fingerprint, null, 'line-level failures must be retried even when metadata did not change')
  }
  status = 'pending'
  uploads.fingerprint = async () => { throw new Error('version unavailable') }
  const uncertain = await service.files(id)
  assert.equal(uncertain.files.length, 1)
  assert.equal(uncertain.fingerprint, null)
}))


test('file actions use the exact registered path for default open and reveal', () => fixture(async f => {
  const id = sessionId()
  const file = await f.artifacts.save(id, 'a file.txt', 'original')
  const ref = { sessionId: id, source: 'artifacts', id: file.id, path: file.path }
  assert.equal((await f.request('cleanup-file-action', { ...ref, action: 'reveal' })).data.opened, true)
  assert.ok(f.calls.some(call => call.path === file.path && call.action === 'reveal'))
  assert.equal((await f.request('cleanup-file-action', { ...ref, action: 'open' })).data.opened, true)
  assert.ok(f.calls.some(call => call.path === file.path && call.action === 'open'))
  const opened = f.calls.length
  for (const changes of [
    { path: join(f.root, 'unregistered.txt') }, { id: 'unknown' }, { source: '__proto__' },
    { action: 'execute' }, { action: 'applications' }, { application: 'fixture.preview' },
    { action: 'reveal', application: 'fixture.preview' }, { sessionId: '../outside' },
  ]) {
    const response = await f.request('cleanup-file-action', { ...ref, action: 'open', ...changes })
    assert.ok(response.status === 400 || response.status === 409, JSON.stringify(response))
  }
  assert.equal(f.calls.length, opened)
}))

test('current DSH desktop service locates an exact registered inventory file', () => fixture(async f => {
  const id = sessionId()
  const item = await f.artifacts.save(id, 'registered.txt', 'registered inventory file')
  f.services.delete('sessionController')
  const desktop = { name: 'current-host', available: true, fileManager: 'finder' }
  const desktopFiles = {
    hostDesktop() { return desktop },
    async open(request, signal) {
      assert.equal(this, desktopFiles, 'the native service keeps its receiver')
      assert.equal(signal.aborted, false)
      f.calls.push(request)
      return { opened: true }
    },
  }
  f.services.set('desktopFiles', desktopFiles)
  const response = await f.request('cleanup-inventory')
  assert.equal(response.status, 200, JSON.stringify(response.data))
  assert.deepEqual(response.data.desktop, desktop)
  const detail = await f.request('cleanup-files', { sessionId: id })
  assert.equal(detail.status, 200, JSON.stringify(detail.data))
  const file = detail.data.files.find(row => row.source === 'artifacts' && row.id === item.id)
  assert.equal(file.available, true)
  const revealed = await f.request('cleanup-file-action', {
    sessionId: id, source: file.source, id: file.id, path: item.path, action: 'reveal',
  })
  assert.equal(revealed.status, 200, JSON.stringify(revealed.data))
  assert.equal(revealed.data.opened, true)
  assert.deepEqual(f.calls, [{ path: item.path, action: 'reveal' }])
  assert.equal(await readFile(item.path, 'utf8'), 'registered inventory file')
}))

test('current desktop capability takes precedence over the legacy controller', () => fixture(async f => {
  const id = sessionId()
  const item = await f.artifacts.save(id, 'registered.txt', 'retained inventory file')
  const desktop = { name: 'current-host', available: false, fileManager: null }
  f.services.set('desktopFiles', { hostDesktop: () => desktop, open: async () => assert.fail('disabled native service cannot open') })
  const inventory = await f.request('cleanup-inventory')
  assert.equal(inventory.status, 200, JSON.stringify(inventory.data))
  assert.deepEqual(inventory.data.desktop, desktop)
  const result = await f.request('cleanup-file-action', {
    sessionId: id, source: 'artifacts', id: item.id, path: item.path, action: 'reveal',
  })
  assert.equal(result.status, 409)
  assert.deepEqual(f.calls, [], 'the legacy opener cannot override current desktop availability')
}))

test('current desktop service locates archived copies through the same native opener', () => fixture(async f => {
  f.services.delete('sessionController')
  f.services.set('desktopFiles', {
    hostDesktop: () => ({ name: 'current-host', available: true, fileManager: 'finder' }),
    open: async request => { f.calls.push(request); return { opened: true } },
  })
  const row = await backupWithFiles(f)
  assert.equal(row.contents.desktop.available, true)
  const item = row.contents.items.find(item => item.category === 'attachments')
  assert.equal((await openBackupItem(f, row, item, { action: 'reveal' })).data.opened, true)
  assert.deepEqual(f.calls, [{ path: item.backupPath, action: 'reveal' }])
}))

test('changed, missing and redirected objects stay visible but cannot be opened', () => fixture(async f => {
  const id = sessionId()
  const changed = await f.artifacts.save(id, 'changed.txt', 'before')
  const missing = await f.artifacts.save(id, 'missing.txt', 'keep')
  const redirected = await f.artifacts.save(id, 'redirected.txt', 'safe')
  await writeFile(changed.path, 'after!')
  assert.equal(await realpath(dirname(missing.path)), dirname(missing.path))
  await rm(missing.path)
  assert.equal(await realpath(dirname(redirected.path)), dirname(redirected.path))
  await rm(redirected.path)
  const outside = join(f.root, 'outside.txt')
  await writeFile(outside, 'private outside file', { mode: 0o600 })
  await symlink(outside, redirected.path)
  const details = await f.request('cleanup-files', { sessionId: id })
  assert.deepEqual(details.data.files.map(row => row.status).sort(), ['missing', 'unsafe', 'unsafe'])
  for (const file of [changed, missing, redirected]) {
    const response = await f.request('cleanup-file-action', { sessionId: id, source: 'artifacts', id: file.id, path: file.path, action: 'reveal' })
    assert.equal(response.status, 409)
  }
  assert.deepEqual(f.calls, [])
  assert.equal(await readFile(outside, 'utf8'), 'private outside file')
}))

test('missing native capability does not hide the inventory or invent a successful open', () => fixture(async f => {
  const id = sessionId()
  const file = await f.artifacts.save(id, 'file.txt', 'contents')
  const response = await f.request('cleanup-inventory')
  assert.equal(response.data.desktop.available, false)
  assert.equal(response.data.groups.length, 1)
  assert.equal((await f.request('cleanup-file-action', { sessionId: id, source: 'artifacts', id: file.id, path: file.path, action: 'open' })).status, 409)
  assert.deepEqual(f.calls, [])
}, false))

test('one corrupt ledger is reported without hiding healthy sessions or rewriting any ledger', () => fixture(async f => {
  const good = sessionId(), bad = sessionId()
  await f.artifacts.save(good, 'ok.txt', 'healthy')
  await f.artifacts.save(bad, 'bad.txt', 'untouched')
  const ledger = join(f.home, 'session-artifacts', 'registry', `${bad}.json`)
  await writeFile(ledger, '{invalid', { mode: 0o600 })
  const response = await f.request('cleanup-inventory')
  assert.equal(response.status, 200)
  assert.equal(response.data.groups.length, 1)
  assert.equal(response.data.errors[0].sessionId, bad)
  assert.equal(response.data.errors[0].source, 'artifacts')
  assert.equal(await readFile(ledger, 'utf8'), '{invalid')
  assert.equal((await f.request('cleanup-files', { sessionId: bad })).data.errors.length, 1)
  assert.equal((await f.request('cleanup-files', {})).status, 400)
}))

const artifactRef = (sessionId, file) => ({ sessionId, source: 'artifacts', id: file.id })


test('all-files confirmation freezes unexpanded sessions and excludes later registrations', () => fixture(async f => {
  const firstSession = sessionId(), secondSession = sessionId(), laterSession = sessionId()
  const original = [
    await f.artifacts.save(firstSession, 'one.txt', 'one'),
    await f.artifacts.save(firstSession, 'two.txt', 'two'),
    await f.artifacts.save(secondSession, 'three.txt', 'three'),
  ]
  const preview = await f.request('cleanup-remove-preview', { scope: 'all' })
  assert.equal(preview.status, 200)
  assert.equal(preview.data.plan.count, 3)
  assert.equal(new Set(preview.data.plan.files.map(file => file.sessionId)).size, 2)
  const later = await f.artifacts.save(firstSession, 'later.txt', 'new in existing session')
  const newGroup = await f.artifacts.save(laterSession, 'new-group.txt', 'new session')
  const response = await f.request('cleanup-remove', { token: preview.data.plan.token, confirmed: true })
  assert.equal(response.data.result.removed, 3)
  for (const file of original) await assert.rejects(readFile(file.path), { code: 'ENOENT' })
  assert.equal(await readFile(later.path, 'utf8'), 'new in existing session')
  assert.equal(await readFile(newGroup.path, 'utf8'), 'new session')
  const groups = (await f.request('cleanup-inventory')).data.groups
  assert.equal(groups.some(group => group.sessionId === secondSession), false, 'An empty preserved ledger must not leave an empty session card')
}))

test('confirmation rechecks changed files and still deletes healthy selected siblings', () => fixture(async f => {
  const session = sessionId()
  const changed = await f.artifacts.save(session, 'changed.txt', 'before')
  const healthy = await f.artifacts.save(session, 'healthy.txt', 'original')
  const untouched = await f.artifacts.save(session, 'untouched.txt', 'outside selection')
  const preview = await f.request('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(session, changed), artifactRef(session, healthy)] })
  assert.equal(preview.status, 200)
  await writeFile(changed.path, 'after!')
  const response = await f.request('cleanup-remove', { token: preview.data.plan.token, confirmed: true })
  assert.equal(response.status, 200)
  assert.equal(response.data.result.removed, 1)
  assert.equal(response.data.result.retained, 1)
  assert.equal(response.data.result.failed.length, 1)
  assert.equal(await readFile(changed.path, 'utf8'), 'after!')
  assert.equal(await readFile(untouched.path, 'utf8'), 'outside selection')
  await assert.rejects(readFile(healthy.path), { code: 'ENOENT' })
}))

test('all-files preview fails closed on an incomplete inventory and rejects forged selection', () => fixture(async f => {
  const good = sessionId(), bad = sessionId()
  const file = await f.artifacts.save(good, 'healthy.txt', 'keep until confirmed')
  await f.artifacts.save(bad, 'bad.txt', 'untouched')
  const ledger = join(f.home, 'session-artifacts', 'registry', `${bad}.json`)
  await writeFile(ledger, '{invalid')
  assert.equal((await f.request('cleanup-remove-preview', { scope: 'all' })).status, 409)
  for (const request of [
    {}, { scope: 'selected', items: [] }, { scope: 'all', items: [] },
    { scope: 'selected', items: [{ ...artifactRef(good, file), source: '__proto__' }] },
    { scope: 'selected', items: [{ ...artifactRef(good, file), sessionId: '../outside' }] },
    { scope: 'selected', items: [{ ...artifactRef(good, file), id: 'not-registered' }] },
  ]) assert.ok((await f.request('cleanup-remove-preview', request)).status >= 400)
  assert.equal(await readFile(file.path, 'utf8'), 'keep until confirmed')
  assert.equal(await readFile(ledger, 'utf8'), '{invalid')
  assert.equal((await f.request('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(good, file)] })).status, 200)
}))

function removalFixture(host) {
  const clock = { value: 1000 }
  const rows = [
    { id: 'a', name: 'a.txt', bytes: 1, sha256: 'hash-a', paths: ['/fixture/a'], available: true },
    { id: 'b', name: 'b.txt', bytes: 1, sha256: 'hash-b', paths: ['/fixture/b'], available: true },
  ]
  const calls = []
  const store = {
    inventory: async () => [],
    files: async () => structuredClone(rows),
    removeSelected: async (_sessionId, ids) => { calls.push([...ids]); return { removed: ids.length, bytes: ids.length, retained: 0, failed: [] } },
  }
  const service = createCleanupFileService({ get: key => host.services.get(key) }, {
    home: host.home, sessionsRoot: join(host.home, 'sessions'), backupRoot: join(host.home, 'backups', 'sessions'),
  }, store, store, () => undefined, { now: () => clock.value })
  const preview = ids => service.previewRemoval({ scope: 'selected', items: ids.map(id => ({ sessionId: 'session-fixture', source: 'artifacts', id })) })
  return { clock, rows, calls, store, service, preview }
}

test('expired and concurrent confirmation tokens cannot execute deletion twice', () => fixture(async host => {
  const expired = removalFixture(host)
  const old = await expired.preview(['a'])
  expired.clock.value = old.expiresAt
  await assert.rejects(expired.service.remove({ token: old.token, confirmed: true }), { status: 409 })
  assert.deepEqual(expired.calls, [])
  const current = removalFixture(host)
  const plan = await current.preview(['a'])
  const results = await Promise.allSettled([
    current.service.remove({ token: plan.token, confirmed: true }),
    current.service.remove({ token: plan.token, confirmed: true }),
  ])
  assert.deepEqual(results.map(item => item.status).sort(), ['fulfilled', 'rejected'])
  assert.deepEqual(current.calls, [['a']])
}))

test('mutating a returned preview cannot broaden its private approved membership', () => fixture(async host => {
  const f = removalFixture(host)
  const plan = await f.preview(['a'])
  plan.files.push({ ...f.rows[1], sessionId: 'session-fixture', source: 'artifacts' })
  plan.files[0].paths.push('/fixture/forged')
  const result = await f.service.remove({ token: plan.token, confirmed: true })
  assert.equal(result.removed, 1)
  assert.deepEqual(f.calls, [['a']])
}))

test('a changed preview target is retained and later store failure is not counted twice', () => fixture(async host => {
  const f = removalFixture(host)
  const plan = await f.preview(['a', 'b'])
  f.rows[0].paths = ['/fixture/replaced-target']
  f.store.removeSelected = async () => { throw new Error('fixture write failed') }
  const result = await f.service.remove({ token: plan.token, confirmed: true })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 2)
  assert.equal(result.failed.length, 2)
  assert.match(result.failed[0].reason, /changed/)
  assert.match(result.failed[1].reason, /fixture write failed/)
}))

test('manual registered-object cleanup forwards the configured Trash adapter', () => {
  const { calls, trashItem } = recordingTrashItem()
  return fixture(async f => {
    const row = await backupWithFiles(f)
    const preview = await f.request('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(row.id, row.artifact)] })
    assert.equal(preview.status, 200, JSON.stringify(preview.data))
    assert.equal(preview.data.plan.files.length, 1)
    const before = calls.length
    const response = await f.request('cleanup-remove', { token: preview.data.plan.token, confirmed: true })
    assert.equal(response.status, 200, JSON.stringify(response.data))
    assert.equal(response.data.result.removed, 1)
    assert.equal(response.data.result.retained, 0)
    assert.equal(calls.length, before + 1)
    assert.equal(calls.at(-1).path, row.artifact.path)
    await assert.rejects(readFile(row.artifact.path), { code: 'ENOENT' })
    const payload = row.manifest.artifactFiles.entries.find(entry => entry.id === row.artifact.id).payload
    assert.equal(await readFile(join(row.backup.path, payload), 'utf8'), 'a,b\n1,2\n')
  }, true, { trashBackup: fixtureTrash, trashItem })
})

test('manual generated-source cleanup forwards the configured Trash adapter and keeps the backup', () => {
  const { calls, trashItem } = recordingTrashItem()
  return fixture(async f => {
    const row = await backupWithFiles(f)
    const details = await f.request('cleanup-files', { sessionId: row.id })
    assert.equal(details.status, 200, JSON.stringify(details.data))
    const delivered = details.data.files.find(file => file.source === 'delivered' && file.paths.includes(row.report))
    assert.ok(delivered, JSON.stringify(details.data))
    assert.equal(delivered.readOnly, false)
    const preview = await f.request('cleanup-remove-preview', {
      scope: 'selected', items: [{ sessionId: row.id, source: 'delivered', id: delivered.id }],
    })
    assert.equal(preview.status, 200, JSON.stringify(preview.data))
    const before = calls.length
    const response = await f.request('cleanup-remove', { token: preview.data.plan.token, confirmed: true })
    assert.equal(response.status, 200, JSON.stringify(response.data))
    assert.equal(response.data.result.removed, 1)
    assert.equal(response.data.result.retained, 0)
    assert.equal(calls.length, before + 1)
    assert.equal(calls.at(-1).path, row.report)
    await assert.rejects(readFile(row.report), { code: 'ENOENT' })
    const payload = row.manifest.generatedFiles.entries.find(entry => entry.path === row.report).payload
    assert.equal(await readFile(join(row.backup.path, payload), 'utf8'), 'archived report')
  }, true, { trashBackup: fixtureTrash, trashItem })
})

test('manual cleanup without a Trash adapter retains originals and reports the refusal', () => fixture(async f => {
  const row = await backupWithFiles(f)
  const artifactPreview = await f.request('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(row.id, row.artifact)] })
  assert.equal(artifactPreview.status, 200, JSON.stringify(artifactPreview.data))
  const refused = await f.request('cleanup-remove', { token: artifactPreview.data.plan.token, confirmed: true })
  assert.equal(refused.status, 200, JSON.stringify(refused.data))
  assert.equal(refused.data.result.removed, 0)
  assert.equal(refused.data.result.retained, 1)
  assert.match(refused.data.result.failed[0].reason, /Trash adapter/)
  assert.equal(await readFile(row.artifact.path, 'utf8'), 'a,b\n1,2\n')

  const details = await f.request('cleanup-files', { sessionId: row.id })
  const delivered = details.data.files.find(file => file.source === 'delivered' && file.paths.includes(row.report))
  assert.ok(delivered)
  const deliveredPreview = await f.request('cleanup-remove-preview', {
    scope: 'selected', items: [{ sessionId: row.id, source: 'delivered', id: delivered.id }],
  })
  assert.equal(deliveredPreview.status, 200, JSON.stringify(deliveredPreview.data))
  const deliveredRefused = await f.request('cleanup-remove', { token: deliveredPreview.data.plan.token, confirmed: true })
  assert.equal(deliveredRefused.status, 200, JSON.stringify(deliveredRefused.data))
  assert.equal(deliveredRefused.data.result.removed, 0)
  assert.equal(deliveredRefused.data.result.retained, 1)
  assert.match(deliveredRefused.data.result.failed[0].reason, /Trash adapter/)
  assert.equal(await readFile(row.report, 'utf8'), 'archived report')
}, true, { trashBackup: fixtureTrash }))
