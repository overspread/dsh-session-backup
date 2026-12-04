/** Session deletion previews use only isolated canonical mkdtemp fixtures. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { appendFile, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { apply, createCleanupFileService, createSessionDeletionPreview, deleteSessionCascade, retryArtifactCleanup, retryAttachmentCleanup } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore, previewAttachmentFiles } from '../attachments.js'
import { createDeletionPreviewService } from '../deletion-preview.js'

const PREFIX = 'dsh-deletion-preview-'
const line = value => `${JSON.stringify(value)}\n`
const presented = path => ({ type: 'deliverables/presented', data: { files: [{ path }] } })
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const stale = error => error?.code === 'session-backup/preview-stale' && error.status === 409

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  const identity = await lstat(root)
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith(PREFIX))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  await mkdir(home, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  const paths = { home, sessionsRoot: join(home, 'sessions'), backupRoot: join(home, 'backups', 'sessions'), storagesRoot: join(home, 'storages') }
  const id = 'preview-fixture'
  const dir = join(paths.sessionsRoot, 'project', id)
  const log = join(dir, 'session.v4.jsonl')
  const header = { type: 'session', id, cwd: workspace, version: 4, createdAt: 1 }
  await mkdir(dir, { recursive: true })
  await writeFile(log, line(header), { mode: 0o600 })
  const state = { revision: 1, removes: 0, flushes: 0, scheduled: 0, detached: false, beforeRemove: null }
  const persistence = {
    config: { root: paths.sessionsRoot },
    stat: async wanted => wanted === id && await exists(log) ? { header, revision: state.revision } : undefined,
    list: async () => await exists(log) ? [{ header, revision: state.revision }] : [],
    open: async wanted => {
      assert.equal(wanted, id)
      return { header, read: async (offset, limit) => ({ events: (await readFile(log, 'utf8')).trim().split('\n').slice(1).map(JSON.parse).slice(offset, offset + limit) }), close: async () => {} }
    },
    remove: async wanted => {
      assert.equal(wanted, id)
      await state.beforeRemove?.()
      state.removes++
      assert.equal(await realpath(dir), dir)
      assert.ok(dir.startsWith(root + '/'))
      await rm(dir, { recursive: true })
    },
  }
  const session = { id, seq: 0 }
  const services = new Map([
    ['sessionPersistence', persistence],
    ['sessions', { get: () => state.detached ? undefined : session, list: () => state.detached ? [] : [session],
      flush: async () => { state.flushes++ }, store: { get: () => ({ detach: () => { state.detached = true } }) } }],
    ['sessionQuery', { readTitle: async () => 'Preview fixture' }],
    ['schedule', { deleteSessionTasks: async () => { state.scheduled++ } }],
  ])
  const routes = new Map()
  const effects = []
  const ctx = { get: key => services.get(key), provide: (key, value) => services.set(key, value),
    logger: { warn() {}, error() {} }, waterfall: async () => [], parallel: async () => {}, emit() {},
    effect: fn => effects.push(fn()), connection: { fetch: { register: route => { routes.set(route.path, route); return () => routes.delete(route.path) } } } }
  const artifacts = new SessionArtifactStore(home)
  const uploads = new AttachmentCleanupStore(home, paths)
  const fileService = createCleanupFileService(ctx, paths, artifacts, uploads)
  const preview = createSessionDeletionPreview(ctx, paths, fileService)
  const append = async event => { await appendFile(log, line(event)); state.revision++ }
  const file = async (name, content = 'original') => { const path = join(workspace, name); await writeFile(path, content, { mode: 0o600 }); return path }
  const upload = async () => {
    const data = 'upload original'
    const sha256 = createHash('sha256').update(data).digest('hex')
    const path = join(home, 'attachments', 'v1', 'file-objects', sha256.slice(0, 2), sha256)
    const alias = join(home, 'attachments', 'v1', 'files', sha256.slice(0, 2), sha256, 'input.txt')
    await mkdir(dirname(path), { recursive: true })
    await mkdir(dirname(alias), { recursive: true })
    await writeFile(path, data, { mode: 0o600 })
    await link(path, alias)
    await append({ type: 'user/message', data: { content: [{ attachmentId: `sha256:${sha256}`, bytes: Buffer.byteLength(data), name: 'input.txt', mediaType: 'text/plain' }] } })
    return { path, alias, sha256 }
  }
  try { await run({ root, home, workspace, paths, id, dir, log, ctx, state, artifacts, uploads, fileService, preview, append, file, upload, services, routes,
    mount: () => apply(ctx, { home }) }) }
  finally {
    for (const dispose of effects) dispose?.()
    assert.equal(await realpath(root), root)
    const current = await lstat(root)
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    assert.equal(current.isSymbolicLink(), false)
    await rm(root, { recursive: true })
  }
}

test('preview reads generated, registered and live-upload originals without flush, backup or pending writes', async () => fixture(async f => {
  const path = await f.file('report.txt')
  await f.append(presented(path))
  const artifact = await f.artifacts.save(f.id, 'registered.txt', 'registered')
  const upload = await f.upload()
  const beforeLog = await readFile(f.log, 'utf8')
  const beforeHome = (await readdir(f.home)).sort()
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  assert.equal(group.title, 'Preview fixture')
  assert.equal(group.backupPolicy, 'refresh-latest')
  assert.deepEqual(group.backups, [])
  assert.deepEqual(group.errors, [])
  assert.equal(typeof group.token, 'string')
  assert.equal(group.files.find(row => row.id === artifact.id).disposition, 'candidate')
  const generated = group.files.find(row => row.sourcePath === path)
  assert.equal(generated.disposition, 'candidate')
  assert.equal(generated.bytes, Buffer.byteLength('original'))
  const attachment = group.files.find(row => row.source === 'attachments')
  assert.equal(attachment.disposition, 'retained')
  assert.equal(attachment.reasonCode, 'final-backup-reference')
  assert.deepEqual(new Set(attachment.paths), new Set([upload.path, upload.alias]))
  assert.equal(f.state.flushes, 0)
  assert.equal(f.state.removes, 0)
  assert.equal(await readFile(f.log, 'utf8'), beforeLog)
  assert.deepEqual((await readdir(f.home)).sort(), beforeHome)
  assert.equal(await exists(f.paths.backupRoot), false)
  assert.equal(await exists(join(f.home, 'attachment-cleanup')), false)
}))

test('a changed or added generated source refuses token before backup, stop or deletion', async () => fixture(async f => {
  const path = await f.file('report.txt')
  await f.append(presented(path))
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  await writeFile(path, 'changed')
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths, deletionScope: 'generated', previewToken: group.token, deletionPreview: f.preview }), stale)
  assert.equal(f.state.flushes, 0)
  assert.equal(f.state.removes, 0)
  assert.equal(await exists(f.paths.backupRoot), false)
  const { groups: [fresh] } = await f.preview.preview({ sessionIds: [f.id] })
  const added = await f.file('new.txt')
  await f.append(presented(added))
  await assert.rejects(f.preview.begin(f.id, fresh.token, 'generated'), stale)
}))

test('expired tokens fail, and returned rows cannot mutate private approval membership', async () => fixture(async f => {
  let now = 10
  const path = await f.file('one.txt')
  const rows = [{ source: 'delivered', id: 'one', paths: [path], available: true }]
  const service = createDeletionPreviewService({ now: () => now, lifetime: 100, backupRoot: f.paths.backupRoot, assertSessionId: id => id,
    readGroup: async sessionId => ({ sessionId, files: rows, errors: [], backups: [] }) })
  const { groups: [group] } = await service.preview({ sessionIds: [f.id] })
  group.files.push({ source: 'delivered', id: 'injected', paths: [path] })
  const guard = await service.begin(f.id, group.token, 'generated')
  assert.deepEqual(guard.selection.delivered, ['one'])
  now = 110
  await assert.rejects(service.begin(f.id, group.token, 'generated'), stale)
}))

test('selected disposition and reasonCode changes invalidate unchanged original identities', async () => fixture(async f => {
  const path = await f.file('unchanged.txt')
  const rows = [{ source: 'delivered', id: 'one', paths: [path], available: true,
    disposition: 'candidate', reasonCode: 'verify-at-execution', reason: 'Original explanation' }]
  const service = createDeletionPreviewService({ backupRoot: f.paths.backupRoot, assertSessionId: id => id,
    readGroup: async sessionId => ({ sessionId, files: rows, errors: [], backups: [] }) })
  const { groups: [group] } = await service.preview({ sessionIds: [f.id] })
  rows[0].reason = 'Different explanatory wording'
  await service.begin(f.id, group.token, 'generated')
  rows[0].disposition = 'retained'
  rows[0].reasonCode = 'user-input'
  await assert.rejects(service.begin(f.id, group.token, 'generated'), stale)
  const { groups: [fresh] } = await service.preview({ sessionIds: [f.id] })
  rows[0].reasonCode = 'outside-owned-workspace'
  await assert.rejects(service.begin(f.id, fresh.token, 'generated'), stale)
}))

test('unselected source changes do not block a selected generated cleanup', async () => fixture(async f => {
  const path = await f.file('selected.txt')
  const upload = await f.file('unselected.txt')
  const rows = [{ source: 'delivered', id: 'one', paths: [path], available: true },
    { source: 'attachments', id: 'upload', paths: [upload], available: true, disposition: 'retained', reasonCode: 'final-backup-reference' }]
  const service = createDeletionPreviewService({ backupRoot: f.paths.backupRoot, assertSessionId: id => id,
    readGroup: async sessionId => ({ sessionId, files: rows, errors: [], backups: [] }) })
  const { groups: [group] } = await service.preview({ sessionIds: [f.id] })
  await writeFile(upload, 'unselected changed content')
  rows[1].disposition = 'candidate'
  rows[1].reasonCode = 'changed-unselected-policy'
  rows.push({ source: 'attachments', id: 'new-upload', paths: [upload], available: true })
  const guard = await service.begin(f.id, group.token, 'generated')
  assert.deepEqual(guard.selection.delivered, ['one'])
  assert.deepEqual(guard.selection.attachments, [])
}))

test('unreadable backups remain unknown and block broad cleanup while session-only can proceed', async () => fixture(async f => {
  const backup = join(f.paths.backupRoot, f.id, 'invalid-backup')
  await mkdir(backup, { recursive: true })
  await writeFile(join(backup, 'backup.json'), '{broken')
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  assert.equal(group.backups, null)
  assert.ok(group.errors.some(error => error.source === 'backups'))
  await assert.rejects(f.preview.begin(f.id, group.token, 'generated'), stale)
  await f.preview.begin(f.id, group.token, 'session')
}))

test('a linked original is unknown, never a deletion candidate', async () => fixture(async f => {
  const path = await f.file('original.txt')
  const alias = join(f.workspace, 'link.txt')
  await symlink(path, alias)
  await f.append(presented(alias))
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  assert.equal(group.files.find(row => row.sourcePath === alias).disposition, 'unknown')
  await assert.rejects(f.preview.begin(f.id, group.token, 'generated'), stale)
}))

test('missing and unsafe managed originals keep accurate availability and block unknown cleanup', async () => fixture(async f => {
  const missing = join(f.workspace, 'missing.txt')
  await f.append(presented(missing))
  const saved = await f.artifacts.save(f.id, 'changed.txt', 'old')
  const [registered] = await f.artifacts.files(f.id)
  await writeFile(registered.paths[0], 'changed registered source')
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  const absent = group.files.find(file => file.sourcePath === missing)
  assert.equal(absent.disposition, 'missing')
  assert.equal(absent.available, false)
  const unsafe = group.files.find(file => file.id === saved.id)
  assert.equal(unsafe.disposition, 'unknown')
  assert.equal(unsafe.available, false)
  await assert.rejects(f.preview.begin(f.id, group.token, 'generated'), stale)
}))

test('final checks reject new registry members', async () => fixture(async f => {
  const path = await f.file('one.txt')
  await f.append(presented(path))
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  const guard = await f.preview.begin(f.id, group.token, 'generated')
  await f.artifacts.save(f.id, 'late.txt', 'late registered data')
  await assert.rejects(guard.checkFiles(), stale)
}))

test('delete-preview is mounted and invalid tokens use the stable 409 code without side effects', async () => fixture(async f => {
  f.mount()
  const route = f.routes.get('/api/session.backup.delete-preview')
  assert.ok(route)
  const request = (path, body) => f.routes.get(path).fetch(new Request(`http://fixture.invalid${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }))
  const response = await request('/api/session.backup.delete-preview', { sessionIds: [f.id] })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).preview.groups[0].sessionId, f.id)
  const deleted = await request('/api/session.backup.delete', { sessionId: f.id, previewToken: 'expired', deletionScope: 'generated' })
  assert.equal(deleted.status, 409)
  assert.equal((await deleted.json()).error.code, 'session-backup/preview-stale')
  assert.equal(f.state.removes, 0)
  assert.equal(f.state.flushes, 0)
}))

test('confirmed isolated deletion accepts its required final backup and processes only frozen ids', async () => fixture(async f => {
  const path = await f.file('approved.txt')
  await f.append(presented(path))
  const artifact = await f.artifacts.save(f.id, 'registered.txt', 'approved registered data')
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths, deletionScope: 'generated', previewToken: group.token, deletionPreview: f.preview })
  assert.equal(result.deleted, true)
  assert.equal(f.state.removes, 1)
  assert.equal(await exists(f.log), false)
  assert.equal(await exists(path), false)
  assert.notEqual((await f.artifacts.files(f.id)).find(row => row.id === artifact.id)?.available, true)
  assert.equal((await readdir(join(f.paths.backupRoot, f.id))).length, 1)
}))

test('a file added while stopping completes session deletion but skips all additional cleanup without future intent', async () => fixture(async f => {
  const path = await f.file('approved.txt')
  await f.append(presented(path))
  const artifact = await f.artifacts.save(f.id, 'registered.txt', 'registered data')
  await f.upload()
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  let late
  f.ctx.parallel = async () => {
    late = await f.file('created-while-stopping.txt')
    await f.append(presented(late))
  }
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths, deletionScope: 'all', stopActivity: true,
    previewToken: group.token, deletionPreview: f.preview })
  assert.equal(result.deleted, true)
  assert.equal(result.cleanupSkipped.code, 'preview-stale')
  assert.equal(result.cleanup.removed, 0)
  assert.equal(result.cleanup.retained, null)
  assert.equal(result.attachments.removed, 0)
  assert.equal(result.attachments.retained, null)
  assert.deepEqual(result.cleanup.failed, [])
  assert.deepEqual(result.attachments.failed, [])
  assert.equal(f.state.removes, 1)
  assert.equal(await exists(f.log), false)
  assert.equal(await exists(path), true)
  assert.equal(await exists(late), true)
  assert.equal((await f.artifacts.files(f.id)).find(row => row.id === artifact.id).available, true)
  assert.deepEqual(await f.artifacts.pending(), [])
  assert.deepEqual(await f.uploads.pending(), [])
  assert.equal((await readdir(join(f.paths.backupRoot, f.id))).length, 1)
}))

test('original changes after final backup retain every file and report a completed session deletion', async () => fixture(async f => {
  const path = await f.file('approved.txt')
  await f.append(presented(path))
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  f.state.beforeRemove = async () => {
    await writeFile(path, 'changed after final backup')
  }
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths, deletionScope: 'generated',
    previewToken: group.token, deletionPreview: f.preview })
  assert.equal(result.deleted, true)
  assert.equal(result.cleanupSkipped.code, 'preview-stale')
  assert.equal(result.cleanup.retained, null)
  assert.equal(result.cleanup.removed, 0)
  assert.equal(await readFile(path, 'utf8'), 'changed after final backup')
  assert.deepEqual(result.cleanup.failed, [])
  assert.deepEqual(await f.artifacts.pending(), [])
}))

test('post-removal ledger failure reports completed deletion and cannot authorize broader retry', async () => fixture(async f => {
  const path = await f.file('approved.txt')
  await f.append(presented(path))
  const artifact = await f.artifacts.save(f.id, 'registered.txt', 'registered data')
  const [registered] = await f.artifacts.files(f.id)
  const upload = await f.upload()
  await f.artifacts.markGeneratedPending(f.id)
  await f.uploads.capture(f.id, f.dir)
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  const ledgerPath = join(f.home, 'session-artifacts', 'registry', `${f.id}.json`)
  let revokedLedger
  f.state.beforeRemove = async () => {
    revokedLedger = await readFile(ledgerPath, 'utf8')
    assert.equal(JSON.parse(revokedLedger).pending, false)
    assert.deepEqual(await f.uploads.pending(), [])
    await writeFile(ledgerPath, '{broken fixture ledger', { mode: 0o600 })
  }
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths, deletionScope: 'all',
    previewToken: group.token, deletionPreview: f.preview })
  assert.equal(result.deleted, true)
  assert.equal(f.state.removes, 1)
  assert.equal(await exists(f.log), false)
  assert.equal(result.cleanupSkipped.code, 'preview-stale')
  assert.equal(result.cleanup.retained, null)
  assert.deepEqual(result.cleanup.failed, [])
  assert.deepEqual(result.attachments.failed, [])
  assert.ok(result.warnings.some(warning => warning.includes('Additional file verification failed:') && warning.includes(result.cleanupSkipped.reason)))
  assert.equal(await exists(path), true)
  assert.equal(await exists(registered.paths[0]), true)
  assert.equal(await exists(upload.path), true)
  await writeFile(ledgerPath, revokedLedger, { mode: 0o600 })
  const late = await f.artifacts.save(f.id, 'later-unapproved.txt', 'never approved')
  assert.deepEqual(await f.artifacts.pending(), [])
  assert.deepEqual(await f.uploads.pending(), [])
  assert.deepEqual(await retryArtifactCleanup(f.ctx, f.paths), [])
  assert.deepEqual(await retryAttachmentCleanup(f.ctx, f.paths), [])
  assert.equal((await f.artifacts.files(f.id)).find(row => row.id === artifact.id).available, true)
  assert.equal((await f.artifacts.files(f.id)).find(row => row.id === late.id).available, true)
}))

test('retained selected generated files do not leave a broad cleanup retry intent', async () => fixture(async f => {
  const path = await f.file('input-protected.txt')
  await f.append(presented(path))
  await f.append({ type: 'user/message', data: { content: [{ type: 'file', path, name: basename(path) }] } })
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  assert.equal(group.files.find(row => row.sourcePath === path).disposition, 'retained')
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths, deletionScope: 'generated',
    previewToken: group.token, deletionPreview: f.preview })
  assert.equal(result.deleted, true)
  assert.equal(result.cleanup.retained, 1)
  assert.ok(result.cleanup.failed.length > 0)
  assert.deepEqual(await f.artifacts.pending(), [])
  const late = await f.artifacts.save(f.id, 'later-unapproved.txt', 'never approved')
  assert.deepEqual(await retryArtifactCleanup(f.ctx, f.paths), [])
  assert.equal((await f.artifacts.files(f.id)).find(row => row.id === late.id).available, true)
  assert.equal(await exists(path), true)
}))

test('token upload retention counts missing originals separately without queuing retry', async () => fixture(async f => {
  const upload = await f.upload()
  await f.uploads.capture(f.id, f.dir)
  const log = await readFile(f.log, 'utf8')
  await writeFile(f.log, log.split('\n')[0] + '\n', { mode: 0o600 })
  f.state.revision++
  assert.ok(upload.alias.startsWith(f.root + '/'))
  assert.ok(upload.path.startsWith(f.root + '/'))
  await rm(upload.alias)
  await rm(upload.path)
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  const attachment = group.files.find(row => row.source === 'attachments')
  assert.equal(attachment.disposition, 'missing')
  assert.equal(attachment.available, false)
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths, deletionScope: 'attachments',
    previewToken: group.token, deletionPreview: f.preview })
  assert.equal(result.deleted, true)
  assert.equal(result.attachments.retained, 0)
  assert.equal(result.attachments.missing, 1)
  assert.deepEqual(result.attachments.failed, [])
  assert.deepEqual(await f.uploads.pending(), [])
}))

test('token upload retention preserves present uploads without creating a journal', async () => fixture(async f => {
  const upload = await f.upload()
  const { groups: [group] } = await f.preview.preview({ sessionIds: [f.id] })
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths, deletionScope: 'attachments',
    previewToken: group.token, deletionPreview: f.preview })
  assert.equal(result.deleted, true)
  assert.equal(result.attachments.retained, 1)
  assert.equal(result.attachments.missing, 0)
  assert.deepEqual(result.attachments.failed, [])
  assert.equal(await exists(upload.path), true)
  assert.equal(await exists(join(f.home, 'attachment-cleanup')), false)
}))

test('previewAttachmentFiles returns no journal and preserves uploads', async () => fixture(async f => {
  const upload = await f.upload()
  const rows = await previewAttachmentFiles(f.home, f.dir)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sha256, upload.sha256)
  assert.equal(rows[0].disposition, 'retained')
  assert.equal(await exists(join(f.home, 'attachment-cleanup')), false)
  assert.equal(await readFile(upload.path, 'utf8'), 'upload original')
}))
