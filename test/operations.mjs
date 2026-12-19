import assert from 'node:assert/strict'
import test from 'node:test'
import fsPromises, { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { OperationStore, serializeOperationError } from '../operations.js'

const id = () => `op-${randomUUID()}`
const spec = (operationId, extra = {}) => ({ operationId, kind: 'delete', sessionId: 'session-operation-test', request: { deletionScope: 'session', stopActivity: false }, ...extra })
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
async function fixture(run) {
  const home = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'dsh-operation-test-')))
  try { await run({ home, root: join(home, 'session-backup-operations'), store: new OperationStore(home) }) }
  finally {
    assert.equal(dirname(home), await realpath(tmpdir()))
    assert.ok(home.startsWith(join(dirname(home), 'dsh-operation-test-')))
    await rm(home, { recursive: true, force: true })
  }
}

// Scope filesystem fault injection to this fixture and restore it before cleanup.
async function withDirectory(f, decorate, run) {
  const original = fsPromises.opendir
  fsPromises.opendir = async (path, ...args) => {
    const directory = await original(path, ...args)
    return path === f.root ? decorate(directory) : directory
  }
  syncBuiltinESMExports()
  try { return await run() }
  finally { fsPromises.opendir = original; syncBuiltinESMExports() }
}

async function seedReceipts(f, count) {
  const ids = Array.from({ length: count }, (_, index) => `op-00000000-0000-4000-8000-${String(index).padStart(12, '0')}`)
  await f.store.run(spec(ids[0]), async () => ({ done: true }))
  const template = await f.store.get(ids[0])
  for (const [index, operationId] of ids.entries()) {
    const record = { ...template, id: operationId, createdAt: new Date(Date.parse(template.createdAt) + Math.floor(index / 3) * 1000).toISOString() }
    await writeFile(join(f.root, `${operationId}.json`), JSON.stringify(record), { mode: 0o600 })
  }
  return ids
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

test('a store with more than two thousand old receipts still runs and idempotently replays operations', () => fixture(async f => {
  const oldCount = 2001
  const originalId = id()
  await f.store.run(spec(originalId), async () => ({ retained: true }))
  const original = await f.store.get(originalId)
  const oldIds = [originalId]
  const records = Array.from({ length: oldCount - 1 }, () => {
    const operationId = id()
    oldIds.push(operationId)
    return { operationId, record: { ...original, id: operationId } }
  })
  await Promise.all(records.map(({ operationId, record }) => writeFile(
    join(f.root, `${operationId}.json`), JSON.stringify(record), { mode: 0o600 },
  )))

  let newCalls = 0
  const newId = id()
  assert.deepEqual(await f.store.run(spec(newId), async () => { newCalls++; return { fresh: true } }), {
    operationId: newId, value: { fresh: true },
  })
  assert.equal(newCalls, 1)
  assert.deepEqual(await f.store.get(oldIds[oldCount - 1]), { ...original, id: oldIds[oldCount - 1] })
  assert.equal((await readdir(f.root)).filter(name => name.endsWith('.json')).length, oldCount + 1)

  let replayCalls = 0
  assert.deepEqual(await new OperationStore(f.home).run(spec(originalId), async () => { replayCalls++; return { wrong: true } }), {
    operationId: originalId, value: { retained: true },
  })
  assert.equal(replayCalls, 0)
  assert.deepEqual(await f.store.get(originalId), original)
}))

test('operation history pages are stable across identical creation times and record annotations', () => fixture(async f => {
  const instant = Date.parse('2026-06-07T08:09:10.000Z')
  const store = new OperationStore(f.home, { now: () => instant })
  const ids = ['op-A0000000-0000-4000-8000-000000000001', 'op-a0000000-0000-4000-8000-000000000002',
    ...Array.from({ length: 5 }, id)]
  for (const operationId of ids) await store.run(spec(operationId), async () => ({ operationId }))
  await store.mutate(ids[0], record => ({ ...record, createdAt: '2026-06-07T08:09:10.000Z' }))
  await store.mutate(ids[1], record => ({ ...record, createdAt: '2026-06-07T10:09:10.000+02:00' }))

  const full = await store.list({ limit: 200 })
  assert.deepEqual(full.errors, [])
  assert.equal(full.operations.length, ids.length)
  assert.ok(full.operations.every(record => Date.parse(record.createdAt) === instant))
  assert.notEqual(full.operations.find(record => record.id === ids[0]).createdAt,
    full.operations.find(record => record.id === ids[1]).createdAt)
  const expected = [...full.operations].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
    || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)).map(record => record.id)
  assert.deepEqual(full.operations.map(record => record.id), expected)
  assert.deepEqual(full.operations.filter(record => record.id.toLowerCase() === ids[0].toLowerCase()).map(record => record.id),
    expected.filter(operationId => operationId.toLowerCase() === ids[0].toLowerCase()))

  let page = await store.list({ limit: 1 })
  assert.equal(page.operations.length, 1)
  const visited = []
  const visitedSet = new Set()
  let cursor
  while (true) {
    const record = page.operations[0]
    assert.ok(record, 'every one-item page contains one operation')
    assert.equal(visitedSet.has(record.id), false, `operation ${record.id} is not repeated`)
    visitedSet.add(record.id)
    visited.push(record.id)
    if (visited.length === 1) {
      const annotatedId = expected[1]
      await store.annotate(annotatedId, { observedAfterFirstPage: true })
      assert.deepEqual((await store.get(annotatedId)).annotations.at(-1).evidence, { observedAfterFirstPage: true })
    }
    if (page.nextCursor === undefined) break
    cursor = page.nextCursor
    page = await store.list({ limit: 1, cursor })
  }
  assert.deepEqual(visited, expected)
  assert.equal(visitedSet.size, ids.length)
  assert.equal((await store.list({ limit: 200 })).operations.length, ids.length)

  for (const limit of [0, 201, 1.5, Number.NaN, '1']) {
    await assert.rejects(store.list({ limit }), error => error.status === 400 && error.code === 'session-backup/bad-request')
  }
  for (const invalidCursor of ['not-a-cursor', Buffer.from(JSON.stringify({ version: 1, createdAt: 'bad', id: ids[0] })).toString('base64url')]) {
    await assert.rejects(store.list({ cursor: invalidCursor }), error => error.status === 400 && error.code === 'session-backup/bad-request')
  }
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

test('AggregateError child paths, causes, and references survive persistence, reopening, and replay', () => fixture(async f => {
  const operationId = id()
  const reference = { id: 'fixture-backup-17', reason: 'manifest fingerprint mismatch' }
  const cause = Object.assign(new Error('payload read failed'), {
    code: 'EACCES', path: '/fixture/payload.bin', details: { reason: 'permission denied', reference },
  })
  const child = Object.assign(new Error('backup entry failed', { cause }), {
    code: 'backup/invalid', path: '/fixture/backup.json', details: { reason: 'entry validation failed', reference },
  })
  const aggregate = new AggregateError([child], 'backup verification failed', { cause: new Error('verification aborted', { cause }) })
  await assert.rejects(f.store.run(spec(operationId), async () => { throw aggregate }), error => error === aggregate)

  const saved = await f.store.get(operationId)
  assert.equal(saved.error.message, 'backup verification failed')
  assert.equal(saved.error.errors[0].path, '/fixture/backup.json')
  assert.equal(saved.error.errors[0].details.reason, 'entry validation failed')
  assert.deepEqual(saved.error.errors[0].details.reference, reference)
  assert.equal(saved.error.errors[0].cause.path, '/fixture/payload.bin')
  assert.equal(saved.error.errors[0].cause.details.reason, 'permission denied')
  assert.deepEqual(saved.error.errors[0].cause.details.reference, reference)
  assert.equal(saved.error.cause.message, 'verification aborted')
  assert.equal(saved.error.cause.cause.path, '/fixture/payload.bin')

  const reopened = new OperationStore(f.home)
  assert.deepEqual(await reopened.get(operationId), saved)
  let calls = 0
  await assert.rejects(reopened.run(spec(operationId), async () => { calls++; throw new Error('must not rerun') }), error => {
    assert.equal(error.errors[0].path, '/fixture/backup.json')
    assert.deepEqual(error.errors[0].details.reference, reference)
    assert.equal(error.errors[0].cause.path, '/fixture/payload.bin')
    assert.equal(error.cause.cause.path, '/fixture/payload.bin')
    return true
  })
  assert.equal(calls, 0)
}))

test('error serialization omits stacks and class instances without invoking accessors and bounds deep cycles', () => {
  class PrivateDetail {
    constructor() { this.secret = 'must-not-serialize' }
  }
  let getterCalls = 0
  const details = { visible: 'kept', privateDetail: new PrivateDetail(), stack: 'private-stack-marker' }
  Object.defineProperty(details, 'lazy', { enumerable: true, get() { getterCalls++; throw new Error('getter must not run') } })
  details.self = details
  let cursor = details
  for (let index = 0; index < 20; index++) {
    cursor.next = {}
    cursor = cursor.next
  }
  const error = new Error('bounded serialization')
  error.details = details
  Object.defineProperty(error, 'path', { configurable: true, get() { getterCalls++; throw new Error('path getter must not run') } })

  const serialized = serializeOperationError(error)
  const json = JSON.stringify(serialized)
  assert.equal(getterCalls, 0)
  assert.equal(Object.hasOwn(serialized, 'stack'), false)
  assert.equal(Object.hasOwn(serialized.details, 'privateDetail'), false)
  assert.equal(Object.hasOwn(serialized.details, 'lazy'), false)
  assert.equal(Object.hasOwn(serialized, 'path'), false)
  assert.equal(json.includes('private-stack-marker'), false)
  assert.equal(json.includes('must-not-serialize'), false)
  assert.match(json, /\[circular\]/)
  assert.match(json, /\[truncated\]/)
  assert.ok(Buffer.byteLength(json) < 20_000)
})

test('an aborted worker is recorded as interrupted and original error survives recording failure', () => fixture(async f => {
  const operationId = id()
  const error = Object.assign(new Error('stopped'), { name: 'AbortError', code: 'ABORTED', details: { original: true } })
  await assert.rejects(f.store.run(spec(operationId), async () => { throw error }), value => value === error)
  assert.equal((await f.store.get(operationId)).status, 'interrupted')
  const second = id()
  f.store.fail = async () => { throw new Error('receipt disk unavailable') }
  await assert.rejects(f.store.run(spec(second), async () => { throw error }), value => value === error && value.details.original === true && value.details.operationId === second)
}))

test('recording warnings skip accessors and preserve successful results or the original failure', () => fixture(async f => {
  let getterCalls = 0
  const recordingError = new Error('unavailable')
  for (const key of ['message', 'name', 'code', 'status']) Object.defineProperty(recordingError, key, {
    get() { getterCalls++; throw new Error('recording accessor executed') },
  })
  Object.freeze(recordingError)
  f.store.complete = async () => { throw recordingError }
  const completedId = id()
  const result = await f.store.run(spec(completedId), async () => ({ done: true }))
  assert.deepEqual(result.value, { done: true })
  assert.equal(result.operationId, completedId)
  assert.match(result.recordingWarning, /completion receipt could not be saved: Operation failed/)
  assert.equal((await new OperationStore(f.home).get(completedId)).status, 'running')
  f.store.fail = async () => { throw recordingError }
  const failedId = id()
  const original = new Error('original worker failure')
  await assert.rejects(f.store.run(spec(failedId), async () => { throw original }), error => {
    assert.equal(error, original)
    assert.equal(error.message, 'original worker failure')
    assert.equal(error.details.operationId, failedId)
    assert.match(error.details.recordingWarning, /failure receipt could not be saved: Operation failed/)
    return true
  })
  assert.equal((await new OperationStore(f.home).get(failedId)).status, 'running')
  assert.equal(getterCalls, 0)
}))

test('the complete failure path skips error, detail and array accessors, including frozen errors', () => fixture(async f => {
  for (const frozen of [false, true]) {
    let calls = 0
    const trap = { enumerable: true, configurable: false, get() { calls++; throw new Error('accessor executed') } }
    const values = ['visible']
    Object.defineProperty(values, '1', trap)
    const details = { path: '/fixture/actionable', values }
    Object.defineProperty(details, 'lazy', trap)
    const children = [Object.assign(new Error('child failure'), { path: '/fixture/child' })]
    Object.defineProperty(children, '1', trap)
    const error = new AggregateError([], 'original business failure')
    Object.defineProperty(error, 'errors', { value: children })
    for (const key of ['name', 'code', 'status']) Object.defineProperty(error, key, trap)
    if (frozen) Object.defineProperty(error, 'details', trap)
    else error.details = details
    if (frozen) Object.freeze(error)
    const operationId = id()
    let caught
    await assert.rejects(f.store.run(spec(operationId), async () => { throw error }), value => { caught = value; return true })
    const safe = serializeOperationError(caught)
    const saved = await new OperationStore(f.home).get(operationId)
    assert.equal(calls, 0)
    assert.equal(saved.status, 'failed')
    assert.equal(saved.error.message, 'original business failure')
    assert.equal(saved.error.details.operationId, operationId)
    assert.equal(saved.error.errors[0].path, '/fixture/child')
    assert.equal(safe.message, 'original business failure')
    if (!frozen) {
      assert.equal(caught, error)
      assert.equal(saved.error.path, '/fixture/actionable')
      assert.equal(saved.error.details.values[0], 'visible')
    }
    assert.equal(JSON.stringify(saved.error).includes('accessor executed'), false)
    assert.equal(Object.hasOwn(saved.error, 'stack'), false)
  }
}))

test('error keys and total UTF-8 JSON bytes are bounded with visible truncation', () => {
  const details = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`${'键'.repeat(20_000)}${index}`, '值'.repeat(8000)]))
  const error = new AggregateError(Array.from({ length: 32 }, () => Object.assign(new Error('child'.repeat(2000)), { details })), 'actionable root failure')
  error.details = details
  const safe = serializeOperationError(error)
  assert.equal(safe.message, 'actionable root failure')
  assert.equal(safe.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(safe)) <= 64 * 1024)
  for (const key of Object.keys(safe.details ?? {})) assert.ok(Buffer.byteLength(JSON.stringify(key)) <= 256)
})

test('a near-limit legacy receipt fits its failure into remaining bytes without changing authorization', () => fixture(async f => {
  const operationId = id()
  let original
  await assert.rejects(f.store.run(spec(operationId), async () => {
    const path = join(f.root, `${operationId}.json`)
    original = JSON.parse(await readFile(path, 'utf8'))
    original.evidence = { legacy: '' }
    original.evidence.legacy = 'x'.repeat(2 * 1024 * 1024 - 512 - Buffer.byteLength(`${JSON.stringify(original)}\n`))
    await writeFile(path, `${JSON.stringify(original)}\n`, { mode: 0o600 })
    const error = Object.assign(new Error('restore refused; inspect /fixture/backup'), { code: 'RESTORE_REFUSED', path: '/fixture/backup', details: { payload: 'x'.repeat(100_000) } })
    throw error
  }), error => error.message === 'restore refused; inspect /fixture/backup')
  const saved = await new OperationStore(f.home).get(operationId)
  assert.equal(saved.status, 'failed')
  assert.match(saved.error.message, /restore refused/)
  assert.equal(saved.error.truncated, true)
  assert.equal(saved.error.code, 'RESTORE_REFUSED')
  assert.deepEqual(saved.request, original.request)
  assert.deepEqual(saved.authorization, original.authorization)
  assert.equal(saved.requestFingerprint, original.requestFingerprint)
  assert.deepEqual(saved.evidence, original.evidence)
  assert.ok((await lstat(join(f.root, `${operationId}.json`))).size <= 2 * 1024 * 1024)
}))

test('running receipts reserve failure space before work and oversized checkpoints remain actionable', () => fixture(async f => {
  let started = false
  const request = { padding: 'x'.repeat(1024 * 1024 - 20_000) }
  await assert.rejects(f.store.run(spec(id(), { request }), async () => { started = true }), { code: 'session-backup/operation-limit' })
  assert.equal(started, false)
  const operationId = id()
  await assert.rejects(f.store.run(spec(operationId), async tracker => {
    await tracker.checkpoint('large-evidence', { payload: 'x'.repeat(1024 * 1024 - 20_000) })
  }), { code: 'session-backup/operation-limit' })
  const saved = await f.store.get(operationId)
  assert.equal(saved.status, 'failed')
  assert.equal(saved.error.code, 'session-backup/operation-limit')
  assert.deepEqual(saved.evidence, {})
}))

test('a legacy receipt with no failure space reports recording failure without changing its authorization', () => fixture(async f => {
  const operationId = id()
  await assert.rejects(f.store.run(spec(operationId), async () => {
    const path = join(f.root, `${operationId}.json`)
    const original = JSON.parse(await readFile(path, 'utf8'))
    original.evidence = { legacy: '' }
    original.evidence.legacy = 'x'.repeat(2 * 1024 * 1024 - Buffer.byteLength(`${JSON.stringify(original)}\n`))
    await writeFile(path, `${JSON.stringify(original)}\n`, { mode: 0o600 })
    throw new Error('business failure remains visible')
  }), error => error.message === 'business failure remains visible' && /receipt could not be saved/.test(error.details.recordingWarning))
  const saved = await f.store.get(operationId)
  assert.equal(saved.status, 'running', 'a failed write is not reported as a persisted failure')
  assert.deepEqual(saved.authorization, spec(operationId).request)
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

test('history streams bounded reads across pages and repeats all unsafe-entry diagnostics', () => fixture(async f => {
  const ids = await seedReceipts(f, 9)
  const corrupt = id(); const linked = id(); const directory = id(); const missing = id()
  await writeFile(join(f.root, `${corrupt}.json`), '{broken', { mode: 0o600 })
  await symlink(join(f.root, `${ids[0]}.json`), join(f.root, `${linked}.json`))
  await mkdir(join(f.root, `${directory}.json`), { mode: 0o700 })
  await writeFile(join(f.root, 'invalid-id.json'), '{}', { mode: 0o600 })
  await writeFile(join(f.root, `${missing}.json`), '{}', { mode: 0o600 })
  await writeFile(join(f.root, 'ignored.txt'), 'not a receipt')
  const original = f.store.read.bind(f.store)
  let active = 0; let peak = 0; let calls = 0
  const settled = Array.from({ length: 4 }, deferred)
  const completed = []
  f.store.read = async (paths, operationId) => {
    const index = calls++
    active++; peak = Math.max(peak, active)
    try {
      if (operationId === missing) { await unlink(join(f.root, `${missing}.json`)); return null }
      return await original(paths, operationId)
    } finally {
      // Force the first batch to settle in reverse order, including failures.
      if (index < settled.length) {
        if (index + 1 < settled.length) await settled[index + 1].promise
        completed.push(index)
        settled[index].resolve()
      }
      active--
    }
  }
  const first = await f.store.list({ limit: 1 })
  assert.deepEqual(first.operations.map(record => record.id), [ids.at(-1)])
  assert.deepEqual(first.errors.map(issue => issue.id).sort(), [corrupt, linked, directory, missing, 'invalid-id'].sort())
  assert.equal(calls, 14)
  assert.ok(peak > 1 && peak <= 4)
  assert.deepEqual(completed, [3, 2, 1, 0])
  assert.equal(active, 0)
  let cursor = first.nextCursor
  const seen = [first.operations[0].id]
  while (cursor !== undefined) {
    const reported = []
    const page = await f.store.list({ limit: 4, cursor, onError: issue => reported.push(issue) })
    assert.deepEqual(page.errors.map(issue => issue.id).sort(), [corrupt, linked, directory, 'invalid-id'].sort())
    assert.deepEqual(reported, page.errors)
    seen.push(...page.operations.map(record => record.id))
    cursor = page.nextCursor
  }
  assert.deepEqual(seen, [...ids].reverse())
  assert.equal(active, 0)
}))

for (const count of [0, 1, 3, 4, 5, 8, 9]) {
  test(`history paginates ${count} receipts across stream batch boundaries and closes every page`, () => fixture(async f => {
    const ids = count === 0 ? [] : await seedReceipts(f, count)
    if (count === 0) await mkdir(f.root, { mode: 0o700 })
    const original = f.store.read.bind(f.store)
    let reads = 0; let closes = 0; let pages = 0
    f.store.read = async (...args) => { reads++; return await original(...args) }
    await withDirectory(f, dir => ({
      read: () => dir.read(),
      close: async () => { closes++; await dir.close() },
    }), async () => {
      const seen = []
      let cursor
      do {
        const page = await f.store.list({ limit: 3, cursor })
        pages++
        assert.deepEqual(page.errors, [])
        seen.push(...page.operations.map(record => record.id))
        cursor = page.nextCursor
      } while (cursor !== undefined)
      assert.deepEqual(seen, [...ids].reverse())
      assert.equal(pages, Math.max(1, Math.ceil(count / 3)))
      assert.equal(reads, count * pages)
      assert.equal(closes, pages)
    })
  }))
}

test('history holds the shared home queue through every read and observes later external changes', () => fixture(async f => {
  const ids = await seedReceipts(f, 9)
  const started = deferred(); const release = deferred(); const queued = deferred()
  const original = f.store.read.bind(f.store)
  let active = 0; let peak = 0
  f.store.read = async (...args) => {
    active++; peak = Math.max(peak, active)
    if (active === 4) started.resolve()
    try { await release.promise; return await original(...args) }
    finally { active-- }
  }
  const listing = f.store.list({ limit: 4 })
  const other = new OperationStore(f.home)
  const paths = other.paths.bind(other)
  other.paths = async (...args) => { const result = await paths(...args); queued.resolve(); return result }
  const write = other.write.bind(other)
  let writes = 0
  other.write = async (...args) => { writes++; assert.equal(active, 0); return await write(...args) }
  let mutation
  try {
    await started.promise
    mutation = other.annotate(ids[0], { observation: 'after scan' })
    await queued.promise
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(writes, 0)
  } finally { release.resolve() }
  const first = await listing
  await mutation
  assert.equal(peak, 4)
  assert.equal(active, 0)
  assert.equal(writes, 1)
  assert.deepEqual(first.operations.map(record => record.id), [...ids].reverse().slice(0, 4))
  const external = JSON.parse(await readFile(join(f.root, `${ids[0]}.json`), 'utf8'))
  external.result = { changedExternally: true }
  await writeFile(join(f.root, `${ids[0]}.json`), JSON.stringify(external), { mode: 0o600 })
  await writeFile(join(f.root, `${ids[1]}.json`), '{now broken', { mode: 0o600 })
  await unlink(join(f.root, `${ids[2]}.json`))
  for (const store of [f.store, new OperationStore(f.home)]) {
    const next = await store.list({ cursor: first.nextCursor, limit: 100 })
    assert.deepEqual(next.operations.map(record => record.id), [ids[4], ids[3], ids[0]])
    assert.deepEqual(next.operations.at(-1).result, { changedExternally: true })
    assert.deepEqual(next.errors.map(issue => issue.id), [ids[1]])
  }
}))

test('a throwing history callback drains sibling reads, closes the directory and releases queued writes', () => fixture(async f => {
  const ids = await seedReceipts(f, 8)
  const held = deferred(); const release = deferred(); const queued = deferred()
  const primary = new Error('callback primary')
  const original = f.store.read.bind(f.store)
  let active = 0; let calls = 0; let callbacks = 0; let closes = 0
  f.store.read = async (...args) => {
    const index = calls++
    active++
    try {
      if (index === 0) throw new Error('injected bad receipt')
      if (index === 1) { held.resolve(); await release.promise }
      return await original(...args)
    } finally { active-- }
  }
  await withDirectory(f, directory => ({
    read: () => directory.read(),
    close: async () => { closes++; await directory.close() },
  }), async () => {
    const listing = f.store.list({ onError: () => { callbacks++; assert.equal(active, 0); throw primary } })
    const rejection = assert.rejects(listing, error => error === primary)
    const other = new OperationStore(f.home)
    const paths = other.paths.bind(other)
    other.paths = async (...args) => { const result = await paths(...args); queued.resolve(); return result }
    const write = other.write.bind(other)
    let writes = 0
    other.write = async (...args) => { writes++; assert.equal(active, 0); assert.equal(closes, 1); return await write(...args) }
    let mutation
    try {
      await held.promise
      mutation = other.annotate(ids[0], { observation: 'queue recovered' })
      await queued.promise
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(callbacks, 0)
      assert.equal(writes, 0)
    } finally { release.resolve() }
    await rejection
    await mutation
    assert.equal(calls, 4)
    assert.equal(active, 0)
    assert.equal(callbacks, 1)
    assert.equal(closes, 1)
    assert.equal(writes, 1)
  })
  f.store.read = original
  assert.equal((await f.store.list()).operations.length, ids.length)
  assert.equal((await f.store.get(ids[0])).annotations.at(-1).evidence.observation, 'queue recovered')
}))

for (const failAfter of [0, 1, 3, 4, 5, 8, 9]) {
  test(`incomplete directory enumeration after ${failAfter} entries never emits a partial page or cursor`, () => fixture(async f => {
    const ids = await seedReceipts(f, 9)
    const injected = Object.assign(new Error('injected enumeration failure'), { code: 'EIO' })
    let yielded = 0; let closes = 0
    await withDirectory(f, directory => ({
      read: async () => {
        if (yielded++ === failAfter) throw injected
        return await directory.read()
      },
      close: async () => { closes++; await directory.close() },
    }), async () => {
      const page = await f.store.list({ limit: 1 })
      assert.deepEqual(page.operations, [])
      assert.equal(page.nextCursor, undefined)
      assert.deepEqual(page.errors, [{ id: null, code: 'EIO', reason: injected.message }])
      assert.equal(closes, 1)
    })
    assert.deepEqual((await f.store.list({ limit: 1 })).operations.map(record => record.id), [ids.at(-1)])
  }))
}

test('directory close failures invalidate pages and preserve an earlier callback failure', () => fixture(async f => {
  await seedReceipts(f, 5)
  const closeError = Object.assign(new Error('injected directory close failure'), { code: 'EIO' })
  let closes = 0
  await withDirectory(f, directory => ({
    read: () => directory.read(),
    close: async () => { closes++; await directory.close(); throw closeError },
  }), async () => {
    const page = await f.store.list({ limit: 1 })
    assert.deepEqual(page, { operations: [], errors: [{ id: null, code: 'EIO', reason: closeError.message }] })
    const primary = new Error('callback primary')
    await writeFile(join(f.root, `${id()}.json`), '{broken', { mode: 0o600 })
    await assert.rejects(f.store.list({ onError: () => { throw primary } }), error => {
      assert.ok(error instanceof AggregateError)
      assert.deepEqual(error.errors, [primary, closeError])
      return true
    })
    assert.equal(closes, 2)
  })
  assert.equal((await f.store.list()).operations.length, 5)
}))

for (const layout of ['empty', 'non-json', 'receipts']) {
  test(`a root replaced at the end of a ${layout} scan invalidates its page and closes once`, () => fixture(async f => {
    if (layout === 'receipts') await seedReceipts(f, 5)
    else {
      await f.store.paths(true)
      if (layout === 'non-json') await writeFile(join(f.root, 'ignored.txt'), 'ignored')
    }
    let closes = 0
    await withDirectory(f, directory => ({
      read: async () => {
        const entry = await directory.read()
        if (entry === null) {
          const originalRoot = `${f.root}-original`
          assert.equal(dirname(originalRoot), f.home)
          await rename(f.root, originalRoot)
          await mkdir(f.root, { mode: 0o700 })
        }
        return entry
      },
      close: async () => { closes++; await directory.close() },
    }), async () => {
      const page = await f.store.list({ limit: 1 })
      assert.deepEqual(page.operations, [])
      assert.equal(page.nextCursor, undefined)
      assert.ok(page.errors.some(issue => issue.id === null && /directory changed/.test(issue.reason)))
      assert.equal(closes, 1)
    })
  }))
}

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
