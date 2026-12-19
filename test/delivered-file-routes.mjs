/** Delivered originals are visible through real routes but never admitted to file removal. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply, backupRoot } from '../index.js'
import { fixtureTrash, fixtureTrashItem } from './fixtures/trash.mjs'
import { SessionArtifactStore } from '../artifacts.js'

const PREFIX = 'dsh-delivered-file-routes-'
const presented = (...paths) => ({ type: 'deliverables/presented', data: { files: paths.map(path => ({ path })) } })
const hash = path => createHash('sha256').update(path).digest('hex')
const jsonl = rows => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`
const refOf = (sessionId, row) => ({ sessionId, source: row.source, id: row.id, path: row.paths[0] })

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  assert.ok(isAbsolute(root))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith(PREFIX))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const backups = backupRoot(home)
  await mkdir(home, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  await mkdir(backups, { recursive: true, mode: 0o700 })
  const records = new Map()
  const source = { identity: Symbol('fixture-persistence'), listError: undefined, reads: [], closes: [] }
  const persistence = {
    identity: source.identity,
    async list() {
      if (source.listError) throw source.listError
      return [...records.values()].map(record => ({ header: record.header, revision: record.revision }))
    },
    async stat(id) {
      const record = records.get(id)
      return record && { header: record.header, revision: record.revision }
    },
    async open(id, access) {
      assert.equal(access, 'read', 'reading deliveries never acquires write ownership')
      const record = records.get(id)
      assert.ok(record, 'only listed fixture sessions are opened')
      return {
        header: record.header,
        async read(offset, length) {
          source.reads.push({ id, offset, length })
          if (record.readError) throw record.readError
          return { events: record.events.slice(offset, offset + length) }
        },
        async close() { source.closes.push(id) },
      }
    },
  }
  const calls = []
  const routes = new Map()
  const services = new Map([
    ['sessionPersistence', persistence],
    ['sessionQuery', { readTitle: async id => `Fixture ${id}` }],
    ['sessionController', {
      workspaceDesktop: () => ({ name: 'fixture-desktop', available: true, fileManager: 'finder' }),
      openWorkspacePath: async request => { calls.push({ action: 'open', ...request }); return { opened: true } },
    }],
  ])
  const effects = []
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    logger: { warn() {}, error() {} },
    effect(runEffect) { const dispose = runEffect(); if (typeof dispose === 'function') effects.push(dispose) },
    connection: { fetch: { register(route) {
      assert.equal(route.requestBody, 'buffered')
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    } } },
  }
  apply(ctx, { home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
  const request = async (action, body) => {
    const path = `/api/session.backup.${action}`
    const route = routes.get(path)
    assert.ok(route, `registered route: ${action}`)
    const method = body === undefined ? 'GET' : 'POST'
    assert.ok(route.methods.includes(method))
    const response = await route.fetch(new Request(`http://fixture.invalid${path}`, {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    return { status: response.status, data: await response.json() }
  }
  const owned = async path => {
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(isAbsolute(target) && rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `fixture-only mutation: ${target}`)
    assert.equal(await realpath(root), root)
    assert.equal(await realpath(dirname(target)), dirname(target), 'fixture mutations do not follow a redirected parent')
    return target
  }
  const remove = async path => rm(await owned(path))
  const file = async (name, contents = 'fixture original') => {
    const path = join(workspace, name)
    await writeFile(path, contents, { mode: 0o600 })
    return path
  }
  const live = async (id, events, revision = 1) => {
    const directory = join(home, 'sessions', 'fixture-project', id)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const header = { type: 'session', id, cwd: workspace, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }
    await writeFile(join(directory, 'session.v4.jsonl'), jsonl([header, ...events]), { mode: 0o600 })
    records.set(id, { header, events, revision })
    return records.get(id)
  }
  const backup = async (id, events, raw) => {
    const directory = join(backups, id, 'fixture-copy')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const path = join(directory, 'session.v4.jsonl')
    const rows = [{ type: 'session', id, cwd: workspace, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }, ...events]
    await writeFile(path, raw === undefined ? jsonl(rows) : raw, { mode: 0o600 })
    return path
  }
  try { await run({ root, home, workspace, backups, services, source, records, calls, request, file, live, backup, remove, artifacts: new SessionArtifactStore(home) }) }
  finally {
    for (const dispose of effects.reverse()) dispose()
    const target = await realpath(root)
    assert.ok(isAbsolute(target))
    assert.equal(target, root)
    assert.equal(dirname(target), parent)
    assert.ok(basename(target).startsWith(PREFIX))
    await rm(target, { recursive: true, force: true })
  }
}

async function details(f, sessionId) {
  const result = await f.request('cleanup-files', { sessionId })
  assert.equal(result.status, 200, JSON.stringify(result.data))
  return result.data.files
}

async function originalSnapshot(path) {
  const info = await lstat(path, { bigint: true })
  return { ino: String(info.ino), mode: String(info.mode), size: String(info.size), mtime: String(info.mtimeNs), data: await readFile(path, 'utf8') }
}

test('routes list live and backup present events as external read-only originals with correct group totals', () => fixture(async f => {
  const original = await f.file('final-report.docx', 'delivered document')
  const backed = await f.file('backup-report.pdf', 'backup report')
  const ignored = await f.file('ordinary-chat.txt', 'not delivered')
  await f.live('session-live', [presented(original, 'final-report.docx'), { type: 'assistant/message', data: { text: ignored } }, { type: 'tool/result', data: { event: presented(ignored) } }])
  await f.backup('session-backed', [presented('backup-report.pdf')])
  const snapshot = await f.request('cleanup-inventory')
  assert.equal(snapshot.status, 200)
  assert.deepEqual(snapshot.data.errors, [])
  assert.equal(snapshot.data.groups.length, 2)
  for (const [id, path, bytes] of [['session-live', original, 18], ['session-backed', backed, 13]]) {
    const group = snapshot.data.groups.find(row => row.sessionId === id)
    assert.equal(group.title, `Fixture ${id}`)
    assert.equal(group.count, 1)
    assert.equal(group.delivered, 1)
    assert.equal(group.artifacts, 0)
    assert.equal(group.attachments, 0)
    assert.equal(group.bytes, bytes)
    const rows = await details(f, id)
    assert.equal(rows.length, 1)
    const info = await lstat(path, { bigint: true })
    const revision = ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'].map(key => String(info[key])).join(':')
    assert.deepEqual(rows[0], { id: hash(path), name: basename(path), kind: 'delivered', bytes, paths: [path], available: true, status: 'external', readOnly: true, revision, source: 'delivered' })
  }
  assert.deepEqual(f.calls, [])
  assert.ok(f.services.get('sessionBackupFiles'))
}))

test('open/reveal recheck exact path membership and current source events before calling the desktop', () => fixture(async f => {
  const original = await f.file('openable.txt', 'presented')
  const unregistered = await f.file('not-presented.txt', 'private')
  await f.live('session-actions', [presented(original)])
  const [row] = await details(f, 'session-actions')
  const ref = refOf('session-actions', row)
  for (const action of ['open', 'reveal']) {
    const response = await f.request('cleanup-file-action', { ...ref, action })
    assert.equal(response.status, 200, JSON.stringify(response.data))
    assert.equal(response.data.opened, true)
    assert.equal(f.calls.at(-1).path, original)
    assert.equal(f.calls.at(-1).action, action)
  }
  const successful = f.calls.length
  for (const change of [{ path: unregistered }, { id: hash(unregistered), path: unregistered }, { sessionId: 'session-unlisted' }, { source: '__proto__' }]) {
    const result = await f.request('cleanup-file-action', { ...ref, action: 'open', ...change })
    assert.ok(result.status === 400 || result.status === 409, JSON.stringify(result.data))
  }
  assert.equal(f.calls.length, successful)
  await f.live('session-actions', [], 2)
  assert.equal((await f.request('cleanup-file-action', { ...ref, action: 'reveal' })).status, 409)
  assert.equal(f.calls.length, successful, 'a former delivery is not membership after its source changes')
  await f.live('session-actions', [presented(original)], 3)
  await f.remove(original)
  assert.equal((await f.request('cleanup-file-action', { ...ref, action: 'open' })).status, 409)
  assert.equal((await details(f, 'session-actions'))[0].status, 'missing')
  await symlink(unregistered, original)
  assert.equal((await f.request('cleanup-file-action', { ...ref, action: 'reveal' })).status, 409)
  assert.equal((await details(f, 'session-actions'))[0].status, 'unsafe')
  assert.equal(f.calls.length, successful)
  assert.equal(await readFile(unregistered, 'utf8'), 'private')
}))

test('backup delivery actions re-read the backup source and reject removed present membership', () => fixture(async f => {
  const original = await f.file('backed-action.txt', 'original stays here')
  const log = await f.backup('session-backed-action', [presented(original)])
  const [row] = await details(f, 'session-backed-action')
  const ref = refOf('session-backed-action', row)
  assert.equal((await f.request('cleanup-file-action', { ...ref, action: 'open' })).status, 200)
  const successful = f.calls.length
  await f.backup('session-backed-action', [])
  assert.equal((await f.request('cleanup-file-action', { ...ref, action: 'reveal' })).status, 409)
  await f.remove(log)
  assert.equal((await f.request('cleanup-file-action', { ...ref, action: 'open' })).status, 409)
  assert.equal(f.calls.length, successful)
  assert.equal(await readFile(original, 'utf8'), 'original stays here')
}))

test('selected removal explicitly rejects delivered refs, including a mixed selection with a removable copy', () => fixture(async f => {
  const original = await f.file('selected-original.txt', 'never delete original')
  await f.live('session-selected', [presented(original)])
  const copy = await f.artifacts.save('session-selected', 'owned-copy.txt', 'owned temporary copy')
  const rows = await details(f, 'session-selected')
  const delivered = rows.find(row => row.source === 'delivered')
  const deliveredRef = refOf('session-selected', delivered)
  const copyRef = { sessionId: 'session-selected', source: 'artifacts', id: copy.id }
  for (const items of [[deliveredRef], [copyRef, deliveredRef], [{ ...deliveredRef, source: 'artifacts' }]]) {
    const response = await f.request('cleanup-remove-preview', { scope: 'selected', items })
    assert.ok(response.status === 400 || response.status === 409, JSON.stringify(response.data))
  }
  assert.equal(await readFile(original, 'utf8'), 'never delete original')
  assert.equal(await readFile(copy.path, 'utf8'), 'owned temporary copy')
  assert.equal((await details(f, 'session-selected')).length, 2)
}))

test('all preview freezes only registered cleanable copies and confirmed deletion preserves every delivered original', () => fixture(async f => {
  const original = await f.file('all-original.txt', 'original document')
  const backed = await f.file('all-backed-original.txt', 'backed original document')
  await f.live('session-all', [presented(original)])
  await f.backup('session-all-backed', [presented(backed)])
  const first = await f.artifacts.save('session-all', 'copy-of-original.txt', await readFile(original))
  const second = await f.artifacts.save('session-other-copy', 'another-copy.txt', 'temporary copy two')
  const beforeOriginal = await originalSnapshot(original)
  const beforeBacked = await originalSnapshot(backed)
  const snapshot = await f.request('cleanup-inventory')
  assert.equal(snapshot.data.groups.reduce((sum, row) => sum + row.count, 0), 4)
  assert.equal(snapshot.data.groups.reduce((sum, row) => sum + row.delivered, 0), 2)
  const preview = await f.request('cleanup-remove-preview', { scope: 'all' })
  assert.equal(preview.status, 200, JSON.stringify(preview.data))
  const plan = preview.data.plan
  assert.equal(plan.count, 2)
  assert.equal(plan.bytes, Buffer.byteLength('original documenttemporary copy two'))
  assert.deepEqual(new Set(plan.files.map(row => row.id)), new Set([first.id, second.id]))
  assert.ok(plan.files.every(row => row.source === 'artifacts' && row.kind !== 'delivered' && row.readOnly !== true))
  assert.ok(plan.files.every(row => !row.paths.includes(original) && !row.paths.includes(backed)))
  assert.equal(await readFile(first.path, 'utf8'), 'original document', 'preview does not delete copies')
  const confirmed = await f.request('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.data.result.removed, 2)
  assert.equal(confirmed.data.result.retained, 0)
  await assert.rejects(lstat(first.path), { code: 'ENOENT' })
  await assert.rejects(lstat(second.path), { code: 'ENOENT' })
  assert.deepEqual(await originalSnapshot(original), beforeOriginal)
  assert.deepEqual(await originalSnapshot(backed), beforeBacked)
  const after = await f.request('cleanup-inventory')
  assert.equal(after.data.groups.reduce((sum, row) => sum + row.count, 0), 2)
  assert.ok(after.data.groups.every(row => row.delivered === 1 && row.artifacts === 0 && row.attachments === 0))
}))

test('an inventory containing only delivered originals cannot produce an all-removal plan', () => fixture(async f => {
  const original = await f.file('only-delivered.txt', 'keep original')
  await f.live('session-only-delivered', [presented(original)])
  const response = await f.request('cleanup-remove-preview', { scope: 'all' })
  assert.equal(response.status, 409, JSON.stringify(response.data))
  assert.equal(response.data.plan, undefined)
  assert.match(JSON.stringify(response.data), /No registered files|no.*(?:files|remov)|nothing.*(?:delete|remov)/i)
  assert.equal(await readFile(original, 'utf8'), 'keep original')
  assert.equal((await details(f, 'session-only-delivered'))[0].readOnly, true)
}))

test('unreadable delivery references block all-removal and retain explicitly selected registered copies', () => fixture(async f => {
  const original = await f.file('error-original.txt', 'never remove this')
  const bad = await f.live('session-bad-delivery', [presented(original)])
  bad.readError = Object.assign(new Error('fixture delivered source read failed'), { code: 'FIXTURE_DELIVERED_READ' })
  await f.backup('session-bad-backup', [], '{invalid backup log}\n')
  const copy = await f.artifacts.save('session-bad-delivery', 'safe-to-remove.txt', 'temporary fixture copy')
  const snapshot = await f.request('cleanup-inventory')
  assert.equal(snapshot.status, 200)
  assert.ok(snapshot.data.errors.some(issue => issue.source === 'delivered' && issue.sessionId === 'session-bad-delivery' && issue.code === 'FIXTURE_DELIVERED_READ'))
  assert.ok(snapshot.data.errors.some(issue => issue.source === 'delivered' && issue.sessionId === 'session-bad-backup'))
  assert.ok(snapshot.data.errors.some(issue => issue.source === 'attachments' && issue.sessionId === 'session-bad-backup'),
    'backup-derived upload discovery reports the same malformed log rather than claiming an empty upload list')
  assert.ok(snapshot.data.errors.every(issue => issue.source === 'delivered'
    || (issue.source === 'attachments' && issue.sessionId === 'session-bad-backup')))
  const detail = await f.request('cleanup-files', { sessionId: 'session-bad-delivery' })
  assert.equal(detail.status, 200)
  assert.ok(detail.data.errors.some(issue => issue.source === 'delivered' && issue.sessionId === 'session-bad-delivery' && issue.code === 'FIXTURE_DELIVERED_READ'))
  assert.ok(detail.data.errors.every(issue => issue.source === 'delivered'))
  assert.equal(detail.data.files.length, 1, 'a failed delivery source does not hide a healthy source in the same session')
  assert.equal(detail.data.files[0].id, copy.id)
  assert.equal(detail.data.files[0].source, 'artifacts')
  assert.equal(detail.data.files[0].available, true)
  const backupDetail = await f.request('cleanup-files', { sessionId: 'session-bad-backup' })
  assert.equal(backupDetail.status, 200)
  assert.ok(backupDetail.data.errors.some(issue => issue.source === 'delivered' && issue.sessionId === 'session-bad-backup'))
  assert.ok(backupDetail.data.errors.some(issue => issue.source === 'attachments'))
  assert.deepEqual(backupDetail.data.files, [])
  const allPreview = await f.request('cleanup-remove-preview', { scope: 'all' })
  assert.equal(allPreview.status, 409, JSON.stringify(allPreview.data))
  assert.equal(allPreview.data.plan, undefined)
  assert.equal(await readFile(copy.path, 'utf8'), 'temporary fixture copy')
  const preview = await f.request('cleanup-remove-preview', {
    scope: 'selected', items: [{ sessionId: 'session-bad-delivery', source: 'artifacts', id: copy.id }],
  })
  assert.equal(preview.status, 200, JSON.stringify(preview.data))
  assert.equal(preview.data.plan.count, 1)
  assert.equal(preview.data.plan.files[0].id, copy.id)
  assert.equal(preview.data.plan.files[0].source, 'artifacts')
  const confirmed = await f.request('cleanup-remove', { token: preview.data.plan.token, confirmed: true })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.data.result.removed, 0)
  assert.equal(confirmed.data.result.retained, 1)
  assert.match(confirmed.data.result.failed[0].reason, /references cannot be verified/i)
  assert.equal(await readFile(copy.path, 'utf8'), 'temporary fixture copy')
  assert.equal(await readFile(original, 'utf8'), 'never remove this')
  assert.ok(f.source.closes.includes('session-bad-delivery'), 'failed delivery readers still close')
}))
