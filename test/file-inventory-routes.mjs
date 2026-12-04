/** Registered-file UI routes: real private fixtures, native opener always stubbed. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { apply, createCleanupFileService } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore } from '../attachments.js'

async function fixture(run, available = true) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, 'dsh-file-inventory-routes-')))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith('dsh-file-inventory-routes-'))
  const home = join(root, 'home')
  await mkdir(home, { mode: 0o700 })
  const calls = []
  const routes = new Map()
  const services = new Map()
  const controller = {
    workspaceDesktop: () => ({ name: 'fixture-host', available, fileManager: 'finder' }),
    openWorkspacePath: async request => { calls.push({ action: 'open', ...request }); return { opened: true } },
  }
  services.set('sessionController', controller)
  services.set('sessionQuery', { readTitle: async id => `Title ${id}` })
  const ctx = {
    get: key => services.get(key),
    provide: (key, value) => services.set(key, value),
    logger: { warn() {}, error() {} },
    effect: runEffect => runEffect(),
    connection: { fetch: { register: route => { assert.equal(route.requestBody, 'buffered', 'live Connection contract requires an explicit body mode even for GET'); routes.set(route.path, route); return () => routes.delete(route.path) } } },
  }
  apply(ctx, { home })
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
  try { await run({ root, home, request, services, calls, controller, artifacts: new SessionArtifactStore(home) }) }
  finally {
    const target = await realpath(root)
    assert.equal(target, root)
    assert.equal(dirname(target), parent)
    assert.ok(basename(target).startsWith('dsh-file-inventory-routes-'))
    await rm(target, { recursive: true, force: true })
  }
}
const sessionId = () => `session-${randomUUID()}`

test('inventory includes registered and pending files, titles and logical sizes without opening anything', () => fixture(async f => {
  const first = sessionId(), second = sessionId()
  const file = await f.artifacts.save(first, '截图.png', 'image bytes')
  await f.artifacts.save(first, 'report.txt', 'report')
  await f.artifacts.save(second, 'pending.txt', 'wait')
  await f.artifacts.markPending(second)
  const ledger = join(f.home, 'session-artifacts', 'registry', `${first}.json`)
  const before = await readFile(ledger, 'utf8')
  const response = await f.request('cleanup-inventory')
  assert.equal(response.status, 200)
  assert.equal(response.data.groups.length, 2)
  const group = response.data.groups.find(item => item.sessionId === first)
  assert.equal(group.count, 2)
  assert.equal(group.bytes, Buffer.byteLength('image bytesreport'))
  assert.equal(group.title, `Title ${first}`)
  assert.equal(response.data.desktop.available, true)
  const detail = await f.request('cleanup-files', { sessionId: first })
  assert.equal(detail.status, 200)
  assert.equal(detail.data.files.length, 2)
  assert.match(group.fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(detail.data.fingerprint, group.fingerprint, 'the summary and details share the same file-state fingerprint')
  assert.equal(detail.data.files[0].source, 'artifacts')
  assert.ok(detail.data.files.some(row => row.paths.includes(file.path) && row.available && row.status === 'registered'))
  assert.deepEqual(f.calls, [])
  assert.equal(await readFile(ledger, 'utf8'), before)
  assert.equal(await readFile(file.path, 'utf8'), 'image bytes')
  assert.ok(f.services.get('sessionBackupFiles'))
}))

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

test('real attachment state versions agree across summaries and details and invalidate changed protections', () => fixture(async f => {
  const id = sessionId()
  const data = 'fixture image'
  const digest = createHash('sha256').update(data).digest('hex')
  const source = join(f.home, 'capture-source')
  const object = join(f.home, 'attachments', 'v1', 'objects', digest.slice(0, 2), digest)
  await mkdir(dirname(object), { recursive: true, mode: 0o700 })
  await mkdir(source, { mode: 0o700 })
  await writeFile(object, data, { mode: 0o600 })
  await writeFile(join(source, 'session.v4.jsonl'), JSON.stringify({ attachmentId: `sha256:${digest}`, bytes: Buffer.byteLength(data), mediaType: 'image/png', width: 1, height: 1 }) + '\n', { mode: 0o600 })
  const uploads = new AttachmentCleanupStore(f.home)
  await uploads.capture(id, source)
  const guard = { early: true, webAvailable: true, active: 0, reason: '', blocked() { return this.active > 0 } }
  const service = createCleanupFileService({ get: key => f.services.get(key) },
    { home: f.home, backupRoot: join(f.home, 'backups', 'sessions') }, f.artifacts, uploads, () => guard)
  const before = (await service.inventory()).groups.find(group => group.sessionId === id)
  const detail = await service.files(id)
  assert.match(before.fingerprint, /^[a-f0-9]{64}$/)
  assert.equal(detail.fingerprint, before.fingerprint)
  assert.equal(detail.files[0].status, 'pending')
  guard.active = 1
  const after = (await service.inventory()).groups.find(group => group.sessionId === id)
  assert.equal(after.count, before.count)
  assert.equal(after.bytes, before.bytes)
  assert.notEqual(after.fingerprint, before.fingerprint)
  const protectedDetail = await service.files(id)
  assert.equal(protectedDetail.fingerprint, after.fingerprint)
  assert.equal(protectedDetail.files[0].status, 'deferred')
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

test('removal preview is read-only, requires second confirmation and preserves unselected files', () => fixture(async f => {
  const session = sessionId()
  const first = await f.artifacts.save(session, 'first.txt', 'remove this')
  const second = await f.artifacts.save(session, 'second.txt', 'keep this')
  const ledger = join(f.home, 'session-artifacts', 'registry', `${session}.json`)
  const before = await readFile(ledger, 'utf8')
  const preview = await f.request('cleanup-remove-preview', { scope: 'selected', items: [artifactRef(session, first), artifactRef(session, first)] })
  assert.equal(preview.status, 200, JSON.stringify(preview.data))
  const { plan } = preview.data
  assert.equal(plan.count, 1, 'Duplicate selection must not double-count or repeat deletion')
  assert.equal(plan.scope, 'selected')
  assert.equal(plan.files[0].name, 'first.txt')
  assert.equal(await readFile(ledger, 'utf8'), before)
  assert.equal(await readFile(first.path, 'utf8'), 'remove this')
  for (const body of [
    { token: plan.token }, { token: plan.token, confirmed: false }, { token: plan.token, confirmed: 'true' },
    { confirmed: true }, { token: 'not-a-preview', confirmed: true },
    { token: plan.token, confirmed: true, items: [artifactRef(session, second)] },
  ]) {
    const response = await f.request('cleanup-remove', body)
    assert.ok(response.status === 400 || response.status === 409, JSON.stringify(response))
    assert.equal(await readFile(first.path, 'utf8'), 'remove this')
  }
  const confirmed = await f.request('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(confirmed.status, 200)
  assert.equal(confirmed.data.result.removed, 1)
  assert.equal(confirmed.data.result.retained, 0)
  await assert.rejects(readFile(first.path), { code: 'ENOENT' })
  assert.equal(await readFile(second.path, 'utf8'), 'keep this')
  assert.equal((await f.artifacts.files(session)).length, 1)
  assert.equal((await f.artifacts.pending()).length, 0, 'Explicit removal must not mark unselected records pending')
  assert.equal((await f.request('cleanup-remove', { token: plan.token, confirmed: true })).status, 409)
}))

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

function removalFixture() {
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
  const service = createCleanupFileService({ get: () => undefined }, {}, store, store, () => undefined, { now: () => clock.value })
  const preview = ids => service.previewRemoval({ scope: 'selected', items: ids.map(id => ({ sessionId: 'session-fixture', source: 'artifacts', id })) })
  return { clock, rows, calls, store, service, preview }
}

test('expired and concurrent confirmation tokens cannot execute deletion twice', async () => {
  const expired = removalFixture()
  const old = await expired.preview(['a'])
  expired.clock.value = old.expiresAt
  await assert.rejects(expired.service.remove({ token: old.token, confirmed: true }), { status: 409 })
  assert.deepEqual(expired.calls, [])
  const current = removalFixture()
  const plan = await current.preview(['a'])
  const results = await Promise.allSettled([
    current.service.remove({ token: plan.token, confirmed: true }),
    current.service.remove({ token: plan.token, confirmed: true }),
  ])
  assert.deepEqual(results.map(item => item.status).sort(), ['fulfilled', 'rejected'])
  assert.deepEqual(current.calls, [['a']])
})

test('mutating a returned preview cannot broaden its private approved membership', async () => {
  const f = removalFixture()
  const plan = await f.preview(['a'])
  plan.files.push({ ...f.rows[1], sessionId: 'session-fixture', source: 'artifacts' })
  plan.files[0].paths.push('/fixture/forged')
  const result = await f.service.remove({ token: plan.token, confirmed: true })
  assert.equal(result.removed, 1)
  assert.deepEqual(f.calls, [['a']])
})

test('a changed preview target is retained and later store failure is not counted twice', async () => {
  const f = removalFixture()
  const plan = await f.preview(['a', 'b'])
  f.rows[0].paths = ['/fixture/replaced-target']
  f.store.removeSelected = async () => { throw new Error('fixture write failed') }
  const result = await f.service.remove({ token: plan.token, confirmed: true })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 2)
  assert.equal(result.failed.length, 2)
  assert.match(result.failed[0].reason, /changed/)
  assert.match(result.failed[1].reason, /fixture write failed/)
})
