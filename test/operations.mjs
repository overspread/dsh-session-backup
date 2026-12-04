import assert from 'node:assert/strict'
import test from 'node:test'
import { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { OperationStore } from '../operations.js'

const id = () => `op-${randomUUID()}`
const spec = (operationId, extra = {}) => ({ operationId, kind: 'delete', sessionId: 'session-operation-test', request: { deletionScope: 'session', stopActivity: false }, ...extra })
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
async function fixture(run) {
  const home = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'dsh-operation-test-')))
  try { await run({ home, root: join(home, 'session-backup-operations'), store: new OperationStore(home) }) }
  finally { await rm(home, { recursive: true, force: true }) }
}

test('read-only lookup/list does not create either the store or an absent home', () => fixture(async f => {
  assert.equal(await f.store.get(id()), null)
  assert.deepEqual(await f.store.list(), { operations: [], errors: [] })
  assert.deepEqual(await readdir(f.home), [])
  const home = join(f.home, 'absent', 'nested')
  const store = new OperationStore(home)
  assert.equal(await store.get(id()), null)
  assert.deepEqual(await store.list(), { operations: [], errors: [] })
  assert.equal(await exists(join(f.home, 'absent')), false)
}))

test('receipts are private, contain stages and preserve the authorized request', () => fixture(async f => {
  const operationId = id()
  const request = { deletionScope: 'generated', authorization: { source: 'frozen-preview', files: [{ source: 'delivered', id: 'file-1', sha256: 'abc' }] } }
  const result = await f.store.run(spec(operationId, { request }), async tracker => {
    assert.equal(tracker.id, operationId)
    await tracker.checkpoint('final-backup-saved', { path: '/verified/backup' })
    await tracker.checkpoint('log-removed', { directoryAbsent: true })
    return { deleted: true, warnings: [] }
  })
  assert.deepEqual(result, { operationId, value: { deleted: true, warnings: [] } })
  assert.equal((await lstat(f.root)).mode & 0o077, 0)
  assert.equal((await lstat(join(f.root, `${operationId}.json`))).mode & 0o777, 0o600)
  const record = await f.store.get(operationId)
  assert.equal(record.version, 1)
  assert.equal(record.status, 'completed')
  assert.deepEqual(record.request, request)
  assert.deepEqual(record.authorization, request.authorization)
  assert.deepEqual(record.history.map(event => event.stage), ['created', 'final-backup-saved', 'log-removed', 'completed'])
  assert.deepEqual(record.evidence, { path: '/verified/backup', directoryAbsent: true })
  assert.equal((await f.store.list()).operations.length, 1)
}))

test('same operation waits in process across instances and completed replay does not run work', () => fixture(async f => {
  const operationId = id()
  const started = deferred(); const finish = deferred()
  let calls = 0
  const first = f.store.run(spec(operationId), async tracker => {
    calls += 1
    await tracker.checkpoint('preflight', { authorized: true })
    started.resolve()
    await finish.promise
    return { deleted: true }
  })
  await started.promise
  const other = new OperationStore(f.home)
  const second = other.run(spec(operationId), async () => { calls += 1; throw new Error('must not execute') })
  finish.resolve()
  assert.deepEqual(await second, await first)
  const replay = await new OperationStore(f.home).run(spec(operationId), async () => { calls += 1 })
  assert.deepEqual(replay, { operationId, value: { deleted: true } })
  assert.equal(calls, 1)
}))

test('operation reuse with another scope, kind, session or path is refused', () => fixture(async f => {
  const operationId = id()
  await f.store.run(spec(operationId), async () => ({ done: true }))
  const changes = [
    { request: { deletionScope: 'all', stopActivity: false } },
    { kind: 'restore' }, { sessionId: 'another-session' }, { path: '/another-target' },
  ]
  for (const change of changes) {
    await assert.rejects(f.store.run(spec(operationId, change), async () => assert.fail('must not run')), error => error.status === 409 && error.code === 'session-backup/operation-conflict')
  }
}))

test('request fingerprint is stable across object insertion order', () => fixture(async f => {
  const operationId = id()
  await f.store.run(spec(operationId), async () => ({ ok: true }))
  assert.deepEqual(await f.store.run(spec(operationId, { request: { stopActivity: false, deletionScope: 'session' } }), async () => assert.fail('must not run')), { operationId, value: { ok: true } })
}))

test('an interrupted receipt never resumes work in a reopened store', () => fixture(async f => {
  const operationId = id()
  await f.store.run(spec(operationId), async tracker => {
    await tracker.checkpoint('log-removing', { sourceIdentity: 'original-session' })
    return { deleted: true }
  })
  const path = join(f.root, `${operationId}.json`)
  const record = JSON.parse(await readFile(path, 'utf8'))
  record.status = 'running'; record.stage = 'log-removing'
  delete record.result; delete record.completedAt
  await writeFile(path, JSON.stringify(record), { mode: 0o600 })
  const reopened = new OperationStore(f.home, { hostRunId: randomUUID() })
  await assert.rejects(reopened.run(spec(operationId), async () => assert.fail('old work must not resume')), error => error.status === 409 && error.code === 'session-backup/operation-interrupted' && error.details.operationId === operationId)
  const inspection = { state: 'log-absent', requiresConfirmation: true }
  await reopened.annotate(operationId, inspection)
  const checked = await reopened.get(operationId)
  assert.equal(checked.status, 'running', 'read-only reconciliation does not declare success or authorize work')
  assert.deepEqual(checked.annotations[0].evidence, inspection)
}))

test('a process exit after a durable checkpoint leaves an inspectable receipt without replaying its worker', () => fixture(async f => {
  const operationId = id()
  const moduleUrl = new URL('../operations.js', import.meta.url).href
  const script = `
    import { OperationStore } from ${JSON.stringify(moduleUrl)};
    const store = new OperationStore(${JSON.stringify(f.home)});
    await store.run(${JSON.stringify(spec(operationId))}, async tracker => {
      await tracker.checkpoint('log-removed', { logRemoved: true, originalTarget: { path: '/original/session', ino: '123' } });
      process.exit(0);
    });
  `
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  const reopened = new OperationStore(f.home)
  const record = await reopened.get(operationId)
  assert.equal(record.status, 'running')
  assert.equal(record.evidence.logRemoved, true)
  assert.equal(record.evidence.originalTarget.ino, '123')
  await assert.rejects(reopened.run(spec(operationId), async () => assert.fail('an exited worker must not restart')), { code: 'session-backup/operation-interrupted' })
  assert.equal((await reopened.list()).operations[0].id, operationId)
}))

test('worker failure preserves its error/details and is not rerun under the same id', () => fixture(async f => {
  const operationId = id()
  const error = Object.assign(new Error('schedule cannot be verified'), { code: 'gateway/internal', status: 500, details: { sessionId: 'session-operation-test', reason: 'unsupported' } })
  await assert.rejects(f.store.run(spec(operationId), async tracker => { await tracker.checkpoint('schedule-checking'); throw error }), value => value === error && value.details.reason === 'unsupported' && value.details.operationId === operationId)
  const record = await f.store.get(operationId)
  assert.equal(record.status, 'failed')
  assert.equal(record.stage, 'schedule-checking')
  assert.equal(record.error.code, 'gateway/internal')
  await assert.rejects(new OperationStore(f.home).run(spec(operationId), async () => assert.fail('failed work cannot be replayed')), value => value.code === 'gateway/internal' && value.details.operationId === operationId && value.details.reason === 'unsupported')
}))

test('an aborted worker is recorded as interrupted and original error survives recording failure', () => fixture(async f => {
  const operationId = id()
  const error = Object.assign(new Error('stopped'), { name: 'AbortError', code: 'ABORTED', details: { original: true } })
  await assert.rejects(f.store.run(spec(operationId), async () => { throw error }), value => value === error)
  assert.equal((await f.store.get(operationId)).status, 'interrupted')
  const second = id()
  f.store.fail = async () => { throw new Error('receipt disk unavailable') }
  await assert.rejects(f.store.run(spec(second), async () => { throw error }), value => value === error && value.details.original === true && value.details.operationId === second)
}))

test('failure to save a completion receipt never misreports already completed work', () => fixture(async f => {
  const operationId = id()
  const actual = join(f.home, 'actual-result')
  const value = { success: true, detail: 'x'.repeat(2 * 1024 * 1024) }
  const result = await f.store.run(spec(operationId), async tracker => {
    await tracker.checkpoint('log-removed', { absent: true })
    await writeFile(actual, 'work completed')
    return value
  })
  assert.equal(result.value, value)
  assert.equal(result.operationId, operationId)
  assert.match(result.recordingWarning, /finished.*completion receipt/)
  assert.equal(await readFile(actual, 'utf8'), 'work completed')
  assert.equal((await f.store.get(operationId)).status, 'running')
  await assert.rejects(new OperationStore(f.home).run(spec(operationId), async () => assert.fail('do not repeat actual work')), { code: 'session-backup/operation-interrupted' })
}))

test('unwritable/invalid receipt layout prevents the worker from starting', () => fixture(async f => {
  await writeFile(f.root, 'not a directory', { mode: 0o600 })
  let started = false
  await assert.rejects(f.store.run(spec(id()), async () => { started = true }), { code: 'session-backup/operation-unsafe' })
  assert.equal(started, false)
}))

test('unsafe operation ids and non-JSON requests are rejected before storage writes', () => fixture(async f => {
  for (const value of ['../escape', 'op-../../escape', '/absolute', 'session-safe', '', 'a.json', 'op-00000000-0000-0000-0000-000000000000/child']) {
    await assert.rejects(f.store.get(value), { code: 'session-backup/bad-request' })
    await assert.rejects(f.store.run(spec(value), async () => assert.fail('must not run')), { code: 'session-backup/bad-request' })
  }
  const cyclic = {}; cyclic.self = cyclic
  await assert.rejects(f.store.run(spec(id(), { request: cyclic }), async () => assert.fail('must not run')), { code: 'session-backup/bad-request' })
  assert.deepEqual(await readdir(f.home), [])
}))

test('symlinked homes, roots, records and hard-linked receipts are rejected', () => fixture(async f => {
  const outside = join(f.home, 'outside'); await mkdir(outside)
  const linkedHome = join(f.home, 'linked-home'); await symlink(outside, linkedHome)
  await assert.rejects(new OperationStore(linkedHome).get(id()), { code: 'session-backup/operation-unsafe' })
  await symlink(outside, f.root)
  await assert.rejects(f.store.get(id()), { code: 'session-backup/operation-unsafe' })
  assert.equal((await f.store.list()).errors.length, 1)
  assert.deepEqual(await readdir(outside), [])
  await unlink(f.root)
  const operationId = id()
  await f.store.run(spec(operationId), async () => ({ done: true }))
  const path = join(f.root, `${operationId}.json`)
  await rename(path, join(outside, 'receipt'))
  await symlink(join(outside, 'receipt'), path)
  await assert.rejects(f.store.get(operationId), { code: 'session-backup/operation-unsafe' })
  await unlink(path); await link(join(outside, 'receipt'), path)
  await assert.rejects(f.store.get(operationId), { code: 'session-backup/operation-unsafe' })
}))

test('a replaced or non-private root is never adopted by an existing store', () => fixture(async f => {
  const operationId = id()
  await f.store.run(spec(operationId), async () => ({ done: true }))
  await rename(f.root, `${f.root}-original`)
  await mkdir(f.root, { mode: 0o700 })
  await assert.rejects(f.store.get(operationId), /replaced/)
  assert.equal((await f.store.list()).errors.length, 1)
  const reopened = new OperationStore(f.home)
  await chmod(f.root, 0o755)
  await assert.rejects(reopened.run(spec(id()), async () => assert.fail('must not run')), { code: 'session-backup/operation-unsafe' })
  assert.deepEqual(await readdir(f.root), [])
}))

test('corrupt receipts are explicit list errors and do not hide healthy operations', () => fixture(async f => {
  const good = id(); const corrupt = id(); const altered = id()
  await f.store.run(spec(good), async () => ({ done: true }))
  await writeFile(join(f.root, `${corrupt}.json`), '{broken', { mode: 0o600 })
  const record = structuredClone(await f.store.get(good)); record.id = altered; record.request.deletionScope = 'all'
  await writeFile(join(f.root, `${altered}.json`), JSON.stringify(record), { mode: 0o600 })
  const reported = []
  const listing = await f.store.list({ onError: issue => reported.push(issue) })
  assert.deepEqual(listing.operations.map(item => item.id), [good])
  assert.equal(listing.errors.length, 2)
  assert.equal(reported.length, 2)
  await assert.rejects(f.store.get(corrupt), { code: 'session-backup/operation-invalid' })
  await assert.rejects(f.store.get(altered), /fingerprint/)
}))

test('reconciliation annotations cannot change a completed result or authorization', () => fixture(async f => {
  const operationId = id()
  await f.store.run(spec(operationId), async () => ({ deleted: true }))
  const before = await f.store.get(operationId)
  await f.store.annotate(operationId, { status: 'running', authorization: 'all', observation: 'a newly recreated session now exists' })
  const after = await f.store.get(operationId)
  assert.equal(after.status, 'completed')
  assert.deepEqual(after.result, before.result)
  assert.deepEqual(after.authorization, before.authorization)
  await assert.rejects(f.store.checkpoint(operationId, 'new-delete'), { code: 'session-backup/operation-conflict' })
}))
