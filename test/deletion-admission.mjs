/** Idle deletion and reference races, using only test-owned temporary data. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { appendFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { apply, createCleanupFileService, deleteSessionCascade, listBackups } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore } from '../attachments.js'
import { OperationStore } from '../operations.js'

const exists = async path => {
  try { await lstat(path); return true }
  catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, 'dsh-deletion-admission-')))
  const identity = await lstat(root)
  const owned = async path => {
    const target = resolve(path)
    const relation = relative(root, target)
    assert.ok(relation && relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation))
    assert.equal(await realpath(dirname(target)), dirname(target))
    return target
  }
  try {
    const home = join(root, 'home')
    const cwd = join(root, 'workspace')
    const id = `session-${randomUUID()}`
    const paths = { home, sessionsRoot: join(home, 'sessions'), backupRoot: join(home, 'backups', 'sessions'), storagesRoot: join(home, 'storages') }
    const directory = join(paths.sessionsRoot, 'project', id)
    const log = join(directory, 'session.v4.jsonl')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await mkdir(cwd, { mode: 0o700 })
    const header = { type: 'session', version: 4, id, cwd, createdAt: 1, isSeeded: false }
    await writeFile(log, JSON.stringify(header) + '\n', { mode: 0o600 })
    const session = { id, seq: 0 }
    const state = { live: true, active: false, cancels: 0, stops: 0, disposals: 0, detachments: 0, removes: 0, closes: 0, flushes: 0 }
    const agent = { id, session, inbox: { nextTurn: [], nextStep: [] }, get status() { return state.active ? 'running' : 'idle' },
      cancel() { state.cancels++; state.active = false }, whenIdle: async () => {},
      runMaintenance: operation => { if (state.maintenance || state.active) throw new Error('already has active work'); return operation() } }
    const persistence = {
      stat: async () => await exists(log) ? { header } : undefined,
      flush: async () => {},
      open: async () => { await state.onOpen?.(); return { close: async () => { state.closes++ } } },
      remove: async () => { state.removes++; await owned(directory); await rm(directory, { recursive: true }) },
    }
    const storeEntry = { session, announcement: 'complete', appending: false, detachRequested: false,
      detach() { state.detachments++; state.live = false } }
    const sessions = {
      get: () => state.live ? session : undefined,
      list: () => state.live ? [session] : [],
      flush: async () => { state.flushes++; return (await state.onFlush?.()) ?? true },
      store: { get: () => state.live ? storeEntry : undefined },
    }
    const services = new Map([['sessionPersistence', persistence], ['sessions', sessions], ['agents', {
      get: () => agent, disposeAgent: async () => { state.disposals++ },
    }]])
    const routes = new Map()
    const ctx = {
      get: name => services.get(name),
      waterfall: async () => { const result = state.active ? [{ kind: 'turn' }] : []; state.afterActivity?.(); return result },
      parallel: async () => { state.stops++; state.active = false },
      emit() {}, logger: { warn() {}, error() {} },
      connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } } },
      effect: operation => operation(),
    }
    await run({ root, home, cwd, id, paths, directory, log, header, session, state, agent, persistence, sessions, services, ctx, routes, owned })
  } finally {
    assert.equal(await realpath(root), root)
    const current = await lstat(root)
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith('dsh-deletion-admission-'))
    await rm(root, { recursive: true, force: true })
  }
}
const busy = error => error.code === 'workspace/session-active' && error.status === 409

test('cancel tail must flush before detach and a failed drain can be retried', () => fixture(async f => {
  let pending = false
  f.agent.whenIdle = async () => { pending = true; f.session.seq++ }
  f.state.onFlush = async () => {
    if (pending) throw Object.assign(new Error('tail write failed'), { code: 'EIO' })
  }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true }),
    error => error.status === 500 && error.cause?.code === 'EIO')
  assert.equal(f.state.detachments, 0)
  assert.equal(f.state.disposals, 0)
  assert.equal(f.sessions.get(f.id), f.session)
  assert.equal(await exists(f.log), true)
  f.state.onFlush = async () => {
    if (pending) await appendFile(f.log, '{"type":"turn/end"}\n')
    pending = false
  }
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths })
  assert.deepEqual(result.backup, { updated: true, reused: false })
  assert.equal(f.state.removes, 1)
  const backups = await listBackups(f.paths.backupRoot)
  assert.equal(backups.length, 1)
  assert.equal(await readFile(join(backups[0].path, 'session.v4.jsonl'), 'utf8'), JSON.stringify(f.header) + '\n{"type":"turn/end"}\n')
}))

for (const phase of ['preflight', 'after stop']) test(`missing flush listener at ${phase} preserves live session`, () => fixture(async f => {
  f.state.onFlush = () => phase !== 'preflight' && !f.state.stops
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true }),
    error => error.status === 500 && /flush listener/.test(error.cause?.message))
  assert.equal(f.state.stops, phase === 'preflight' ? 0 : 1)
  assert.equal(f.sessions.get(f.id), f.session)
  assert.equal(f.state.removes, 0)
  assert.equal(await exists(f.log), true)
}))

test('writer retirement rejection preserves the log after detach', () => fixture(async f => {
  const failure = new Error('writer close rejected')
  f.persistence.retirements = { get: id => id === f.id ? Promise.reject(failure) : undefined }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true }),
    error => error.status === 500 && error.cause === failure)
  assert.equal(f.state.detachments, 1)
  assert.equal(f.state.removes, 0)
  assert.equal(await exists(f.log), true)
}))

test('a staging failure after lease acquisition retains the preflight and tail and releases ownership', () => fixture(async f => {
  const tail = '{"type":"turn/end"}\n'
  f.agent.whenIdle = () => appendFile(f.log, tail)
  f.state.onOpen = async () => {
    const pending = await f.owned(join(f.paths.backupRoot, '.pending'))
    await rmdir(pending)
    await writeFile(pending, 'block staging', { flag: 'wx' })
  }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true }), /final backup could not be saved/)
  assert.equal(f.state.removes, 0)
  assert.equal(f.state.closes, 1)
  const initial = JSON.stringify(f.header) + '\n'
  assert.equal(await readFile(f.log, 'utf8'), initial + tail)
  const copies = await listBackups(f.paths.backupRoot)
  assert.equal(copies.length, 1)
  assert.equal(await readFile(join(copies[0].path, 'session.v4.jsonl'), 'utf8'), initial)
}))

test('lease release failure after removal warns and still records the deletion', () => fixture(async f => {
  f.persistence.open = async () => ({ close() { throw new Error('release failed') } })
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths })
  assert.equal(result.deleted, true)
  assert.match(result.warnings.join(' '), /write lease/)
  assert.equal(await exists(f.log), false)
  assert.equal((await listBackups(f.paths.backupRoot)).length, 1)
}))

for (const change of ['sequence', 'identity']) test(`stop refuses ${change} change during last flush`, () => fixture(async f => {
  f.state.onFlush = () => {
    if (!f.state.stops) return
    if (change === 'sequence') f.session.seq++
    else f.sessions.get = () => ({ ...f.session })
  }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true }), busy)
  assert.equal(f.state.detachments, 0)
  assert.equal(await exists(f.log), true)
}))

for (const answer of [undefined, async () => null, async (_event, _query, next) => next(), async () => { throw new Error('activity unavailable') }]) {
  test(`a failed stop refuses an unverifiable activity check: ${answer}`, () => fixture(async f => {
    f.ctx.parallel = async () => { throw new Error('stop unavailable') }
    f.ctx.waterfall = answer
    await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true }), busy)
    assert.equal(f.state.detachments, 0)
    assert.equal(await exists(f.log), true)
  }))
}

test('a failed stop requires an idle recheck and warns on success', () => fixture(async f => {
  f.ctx.parallel = async () => { throw new Error('provider details') }
  const remove = () => deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true })
  f.state.active = true
  await assert.rejects(remove(), busy)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.detachments, 0)
  assert.equal(await exists(f.log), true)
  f.state.active = false
  const result = await remove()
  assert.deepEqual(result.backup, { reused: true, updated: false })
  assert.match(result.warnings.join(' '), /stop provider/i)
  assert.doesNotMatch(result.warnings.join(' '), /provider details/)
}))

test('competing writer cannot enter native removal, including a failed attempt', () => fixture(async f => {
  const remove = f.persistence.remove
  let held = false
  f.persistence.open = async () => {
    if (held) throw new Error('writer excluded')
    held = true
    return { close() { held = false; f.state.closes++ } }
  }
  f.persistence.remove = async () => {
    await assert.rejects(f.persistence.open(f.id, 'write'), /writer excluded/)
    if (f.state.closes === 0) throw new Error('removal refused')
    await remove()
  }
  const attempt = () => deleteSessionCascade(f.ctx, f.id, { paths: f.paths })
  await assert.rejects(attempt(), /removal refused/)
  assert.equal(f.state.closes, 1)
  assert.equal(await exists(f.log), true)
  assert.equal((await attempt()).deleted, true)
  assert.equal(f.state.closes, 2)
  assert.equal(held, false)
}))

test('a turn that starts during pre-backup is refused without cancellation or detachment', () => fixture(async f => {
  f.state.onFlush = async () => { f.state.active = true }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(await exists(f.log), true)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.disposals, 0)
  assert.equal(f.state.detachments, 0)
  assert.equal(f.state.stops, 0)
  assert.equal((await listBackups(f.paths.backupRoot)).length, 1)
}))

test('new accepted input refuses idle deletion even when the activity provider reports idle', () => fixture(async f => {
  f.state.onFlush = async () => {
    f.session.seq++
    await appendFile(f.log, JSON.stringify({ type: 'user/message', data: { content: [{ type: 'text', text: 'new input' }] } }) + '\n')
  }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.match(await readFile(f.log, 'utf8'), /new input/)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.detachments, 0)
}))

test('input admitted during initial storage inspection is included in the idle admission guard', () => fixture(async f => {
  const originalStat = f.persistence.stat
  let admitted = false
  f.persistence.stat = async () => {
    if (!admitted) {
      admitted = true
      f.session.seq++
      await appendFile(f.log, JSON.stringify({ type: 'user/message', data: { content: [{ type: 'text', text: 'input admitted during inspection' }] } }) + '\n')
    }
    return originalStat()
  }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.match(await readFile(f.log, 'utf8'), /input admitted during inspection/)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.detachments, 0)
}))

test('synchronous activity revalidation catches a start immediately after an idle waterfall answer', () => fixture(async f => {
  let checks = 0
  f.state.afterActivity = () => { if (++checks === 2) f.state.active = true }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.detachments, 0)
  assert.equal(await exists(f.log), true)
}))

test('an existing maintenance reservation refuses idle deletion even though status is idle', () => fixture(async f => {
  f.state.maintenance = true
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(await exists(f.log), true)
  assert.equal(f.state.flushes, 0)
  assert.equal(f.state.cancels, 0)
}))

test('a nonempty inbox refuses idle deletion without clearing admitted messages', () => fixture(async f => {
  f.agent.inbox.nextTurn.push({ id: 'admitted-message' })
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(f.agent.inbox.nextTurn.length, 1)
  assert.equal(f.state.cancels, 0)
  assert.equal(await exists(f.log), true)
}))

test('activity appearing while ownership is acquired preserves the log and closes the lease', () => fixture(async f => {
  f.state.onOpen = async () => { f.state.active = true }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(await exists(f.log), true)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.removes, 0)
  assert.equal(f.state.closes, 1)
}))

test('an unchanged idle Session is deleted without invoking cancel or agent disposal', () => fixture(async f => {
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths })
  assert.equal(result.deleted, true)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.disposals, 0)
  assert.equal(f.state.stops, 0)
  assert.equal(f.state.removes, 1)
  assert.equal(await exists(f.log), false)
}))

test('a failed removal can retry with the same idle agent after its Session was detached', () => fixture(async f => {
  const remove = f.persistence.remove
  f.persistence.remove = async () => { throw new Error('fixture removal refused') }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), /fixture removal refused/)
  assert.equal(f.state.live, false)
  assert.equal(await exists(f.log), true)
  f.persistence.remove = remove
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths })
  assert.equal(result.deleted, true)
  assert.equal(f.state.detachments, 1)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.disposals, 0)
  assert.equal(await exists(f.log), false)
}))

test('input admitted to a detached idle agent during a removal retry is retained', () => fixture(async f => {
  const remove = f.persistence.remove
  f.persistence.remove = async () => { throw new Error('fixture removal refused') }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), /fixture removal refused/)
  f.persistence.remove = remove
  const stat = f.persistence.stat
  let admitted = false
  f.persistence.stat = async () => {
    if (!admitted) {
      admitted = true
      f.agent.inbox.nextTurn.push({ id: 'accepted-after-detachment' })
    }
    return stat()
  }
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(f.agent.inbox.nextTurn[0].id, 'accepted-after-detachment')
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.disposals, 0)
  assert.equal(await exists(f.log), true)
}))

test('a live Session without an agent requires a verifiable synchronous detach entry', () => fixture(async f => {
  f.services.delete('agents')
  delete f.sessions.store.get(f.id).detach
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(f.state.removes, 0)
  assert.equal(await exists(f.log), true)
}))

test('an appending live Session without an agent is retained instead of detached', () => fixture(async f => {
  f.services.delete('agents')
  f.sessions.store.get(f.id).appending = true
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(f.state.detachments, 0)
  assert.equal(f.state.removes, 0)
  assert.equal(await exists(f.log), true)
}))

test('an announced Session remains protected until its initialization publishes a reservable agent', () => fixture(async f => {
  const agents = f.services.get('agents')
  f.services.delete('agents')
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths }), busy)
  assert.equal(f.state.detachments, 0)
  assert.equal(f.state.removes, 0)
  assert.equal(await exists(f.log), true)
  f.services.set('agents', agents)
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths })
  assert.equal(result.deleted, true)
  assert.equal(f.state.detachments, 1)
  assert.equal(f.state.cancels, 0)
  assert.equal(f.state.disposals, 0)
  assert.equal(await exists(f.log), false)
}))

test('explicit stop authorization still cancels activity and saves its final log', () => fixture(async f => {
  f.state.active = true
  const result = await deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true })
  assert.equal(result.deleted, true)
  assert.equal(f.state.stops, 1)
  assert.equal(f.state.cancels, 1)
  assert.equal(f.state.disposals, 1)
  assert.equal((await listBackups(f.paths.backupRoot)).length, 1)
}))

test('a reference appended after protection but before artifact verification retains the original', () => fixture(async f => {
  const artifacts = new SessionArtifactStore(f.home)
  const object = await artifacts.save('session-artifact-owner', 'shared.txt', 'only original')
  const events = []
  f.persistence.list = async () => [{ header: f.header, revision: String(f.session.seq) }]
  f.persistence.open = async () => ({ header: f.header, read: async (offset, count) => ({ events: events.slice(offset, offset + count) }), close: async () => {} })
  const service = createCleanupFileService(f.ctx, f.paths, artifacts, new AttachmentCleanupStore(f.home, f.paths))
  const plan = await service.previewRemoval({ scope: 'selected', items: [{ sessionId: 'session-artifact-owner', source: 'artifacts', id: object.id }] })
  const originalRemove = artifacts.removeSelected.bind(artifacts)
  let insertion
  artifacts.removeSelected = (...args) => {
    insertion = new Promise((resolve, reject) => setImmediate(async () => {
      try {
        assert.equal(await exists(object.path), true)
        const event = { type: 'user/message', data: { content: [{ type: 'text', text: object.path }] } }
        f.session.seq++
        events.push(event)
        await appendFile(f.log, JSON.stringify(event) + '\n')
        resolve()
      } catch (error) { reject(error) }
    }))
    return originalRemove(...args)
  }
  const result = await service.remove({ token: plan.token, confirmed: true })
  await insertion
  assert.equal(result.removed, 0)
  assert.ok(result.retained > 0 || result.failed.length > 0)
  assert.equal(await readFile(object.path, 'utf8'), 'only original')
}))

test('operation list and check retain confirmed historical Trash paths without dispatching a deletion', () => fixture(async f => {
  const store = new OperationStore(f.home)
  const path = join(f.paths.backupRoot, f.id, 'snapshot')
  const trashPath = join(f.root, 'trash', 'snapshot 2')
  const operationId = `op-${randomUUID()}`
  await store.run({ operationId, kind: 'remove', sessionId: f.id, path, request: { path, deletionScope: 'session' } }, async operation => {
    await operation.checkpoint('remove-backup-complete', { backupRemoved: true, backupTrashed: true, trashPath, removalMode: 'trash' })
    return { path, trashed: true, trashPath }
  })
  apply(f.ctx, { home: f.home }, { trashBackup: async () => assert.fail('read-only history cannot move a backup') })
  const list = await f.routes.get('/api/session.backup.operations').fetch(new Request('http://localhost/api/session.backup.operations'))
  const record = (await list.json()).operations.find(row => row.operationId === operationId)
  assert.deepEqual(record.receipt, { path, trashed: true, trashPath })
  const check = await f.routes.get('/api/session.backup.operation-check').fetch(new Request('http://localhost/api/session.backup.operation-check', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId }),
  }))
  assert.deepEqual((await check.json()).operation.receipt, record.receipt)
  assert.equal(f.state.removes, 0)
  await store.mutate(operationId, value => ({ ...value, result: { ...value.result, trashPath: join(f.root, 'different-trash') } }))
  const conflicting = await f.routes.get('/api/session.backup.operations').fetch(new Request('http://localhost/api/session.backup.operations'))
  assert.equal((await conflicting.json()).operations.find(row => row.operationId === operationId).receipt, undefined)
}))

for (const mode of ['result-path', 'result-operation', 'result-trashed', 'result-trash-path', 'result-retained',
  'error-operation', 'error-path', 'error-trashed', 'error-trash-path', 'error-retained',
  'checkpoint-path', 'checkpoint-trashed', 'checkpoint-trash-path', 'checkpoint-only-conflict']) {
  test(`historical Trash conflicts veto otherwise valid evidence: ${mode}`, () => fixture(async f => {
    const store = new OperationStore(f.home)
    const path = join(f.paths.backupRoot, f.id, 'snapshot')
    const trashPath = join(f.root, 'trash', 'snapshot')
    const operationId = `op-${randomUUID()}`
    await store.run({ operationId, kind: 'remove', sessionId: f.id, path, request: { path, deletionScope: 'session' } }, async operation => {
      await operation.checkpoint('remove-backup-complete', { backupPath: path, backupRemoved: true, backupTrashed: true, trashPath, removalMode: 'trash' })
      return { path, trashed: true, trashPath }
    })
    await store.mutate(operationId, record => {
      const result = { ...record.result }
      const evidence = { ...record.evidence }
      const details = { operationId, path, trashed: true, trashPath }
      if (mode === 'result-path') result.path = `${path}-other`
      if (mode === 'result-operation') result.operationId = `op-${randomUUID()}`
      if (mode === 'result-trashed') result.trashed = false
      if (mode === 'result-trash-path') result.trashPath = `${trashPath}-other`
      if (mode === 'result-retained') result.backupRetained = true
      if (mode === 'error-operation') details.operationId = `op-${randomUUID()}`
      if (mode === 'error-path') details.path = `${path}-other`
      if (mode === 'error-trashed') details.trashed = false
      if (mode === 'error-trash-path') details.trashPath = `${trashPath}-other`
      if (mode === 'error-retained') details.backupRetained = true
      if (mode === 'checkpoint-path') evidence.backupPath = `${path}-other`
      if (mode === 'checkpoint-trashed') evidence.backupTrashed = false
      if (mode === 'checkpoint-trash-path') evidence.trashPath = `${trashPath}-other`
      if (mode === 'checkpoint-only-conflict') {
        evidence.backupPath = `${path}-other`
        delete evidence.removalMode
      }
      return { ...record, result: mode === 'checkpoint-only-conflict' ? null : result, evidence,
        ...(mode.startsWith('error-') ? { error: { message: 'Conflicting location receipt', details } } : {}) }
    })
    apply(f.ctx, { home: f.home }, { trashBackup: async () => assert.fail('history reconciliation cannot move a backup') })
    const response = await f.routes.get('/api/session.backup.operations').fetch(new Request('http://localhost/api/session.backup.operations'))
    assert.equal(response.status, 200)
    const historical = (await response.json()).operations.find(row => row.operationId === operationId)
    assert.equal(historical.receipt, undefined, mode)
    const checked = await f.routes.get('/api/session.backup.operation-check').fetch(new Request('http://localhost/api/session.backup.operation-check', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId }),
    }))
    assert.equal(checked.status, 200)
    const body = await checked.json()
    assert.equal(body.operation.receipt, undefined, mode)
    assert.equal(body.assessment.status, 'unverified', mode)
    for (const flag of ['canRetryCaches', 'canRetryAttachment', 'canRecoverBackup']) assert.equal(body.assessment[flag], false, flag)
    assert.equal(f.state.removes, 0)
    assert.equal(await exists(path), false)
    assert.equal(await exists(f.log), true)
  }))
}

for (const mode of ['checkpoint-only', 'checkpoint-without-mode', 'failed-after-checkpoint', 'result-only', 'error-details-only', 'agreeing-details', 'legacy-removed']) {
  test(`historical location evidence remains compatible: ${mode}`, () => fixture(async f => {
    const store = new OperationStore(f.home)
    const path = join(f.paths.backupRoot, f.id, 'snapshot')
    const trashPath = join(f.root, 'trash', 'snapshot')
    const operationId = `op-${randomUUID()}`
    const spec = { operationId, kind: 'remove', sessionId: f.id, path, request: { path, deletionScope: 'session' } }
    const receipt = { path, trashed: true, trashPath }
    const run = store.run(spec, async operation => {
      await operation.checkpoint('remove-backup-starting', { backupPath: path, ...(['legacy-removed', 'checkpoint-without-mode'].includes(mode) ? {} : { removalMode: 'trash' }) })
      if (['checkpoint-only', 'checkpoint-without-mode', 'failed-after-checkpoint', 'agreeing-details'].includes(mode)) {
        await operation.checkpoint('remove-backup-complete', { backupRemoved: true, backupTrashed: true, trashPath })
      }
      if (['failed-after-checkpoint', 'error-details-only'].includes(mode)) {
        throw Object.assign(new Error('Post-move completion unavailable'), { details: mode === 'error-details-only' ? receipt : {} })
      }
      return ['checkpoint-only', 'checkpoint-without-mode'].includes(mode) ? undefined : mode === 'legacy-removed' ? { path, removedAt: new Date().toISOString() } : receipt
    })
    if (['failed-after-checkpoint', 'error-details-only'].includes(mode)) await assert.rejects(run, /Post-move completion unavailable/)
    else await run
    if (mode === 'agreeing-details') await store.mutate(operationId, record => ({ ...record, error: { message: 'Historical warning', details: { operationId, ...receipt } } }))
    apply(f.ctx, { home: f.home }, { trashBackup: async () => assert.fail('reading historical evidence cannot move a backup') })
    const listed = await f.routes.get('/api/session.backup.operations').fetch(new Request('http://localhost/api/session.backup.operations'))
    assert.equal(listed.status, 200)
    const row = (await listed.json()).operations.find(item => item.operationId === operationId)
    assert.deepEqual(row.receipt, mode === 'legacy-removed' ? undefined : receipt)
    const checked = await f.routes.get('/api/session.backup.operation-check').fetch(new Request('http://localhost/api/session.backup.operation-check', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ operationId }),
    }))
    assert.equal(checked.status, 200)
    const body = await checked.json()
    assert.deepEqual(body.operation.receipt, row.receipt)
    assert.equal(body.assessment.status, 'completed', 'The fixture live session is preserved; no deferred cleanup is needed')
    assert.equal(body.assessment.canRetryCaches, false)
    assert.equal(f.state.removes, 0)
    assert.equal(await exists(f.log), true)
  }))
}

test('operations GET forwards page size and nextCursor without repeating prior entries', () => fixture(async f => {
  const store = new OperationStore(f.home)
  const ids = Array.from({ length: 5 }, () => `op-${randomUUID()}`)
  for (const operationId of ids) {
    await store.run({ operationId, kind: 'delete', sessionId: f.id, request: { deletionScope: 'session' } }, async () => ({ operationId }))
  }
  apply(f.ctx, { home: f.home }, { trashBackup: async () => assert.fail('history listing cannot move a backup') })
  const operationsRoute = f.routes.get('/api/session.backup.operations')
  const getPage = async params => {
    const query = new URLSearchParams(params)
    const response = await operationsRoute.fetch(new Request(`http://localhost/api/session.backup.operations?${query}`))
    assert.equal(response.status, 200)
    return await response.json()
  }

  const first = await getPage({ limit: '2' })
  assert.equal(first.operations.length, 2, 'GET limit reaches OperationStore.list')
  assert.equal(typeof first.nextCursor, 'string')
  const second = await getPage({ limit: '2', cursor: first.nextCursor })
  assert.equal(second.operations.length, 2)
  const firstIds = first.operations.map(record => record.operationId)
  const secondIds = second.operations.map(record => record.operationId)
  assert.equal(secondIds.some(operationId => firstIds.includes(operationId)), false, 'GET cursor reaches OperationStore.list')

  const allIds = [...firstIds, ...secondIds]
  let page = second
  while (page.nextCursor !== undefined) {
    page = await getPage({ limit: '2', cursor: page.nextCursor })
    allIds.push(...page.operations.map(record => record.operationId))
  }
  assert.equal(allIds.length, ids.length)
  assert.equal(new Set(allIds).size, ids.length)
  assert.deepEqual(new Set(allIds), new Set(ids))
  assert.equal(page.operations.length, 1)
  assert.equal(page.nextCursor, undefined)
  const exact = await getPage({ limit: '5' })
  assert.equal(exact.operations.length, 5)
  assert.equal(exact.nextCursor, undefined, 'An exact full page does not advertise a nonexistent next page')
  const over = await getPage({ limit: '4' })
  assert.equal(over.operations.length, 4)
  assert.equal(typeof over.nextCursor, 'string', 'One extra record is detected without dropping it')
  const final = await getPage({ limit: '4', cursor: over.nextCursor })
  assert.equal(final.operations.length, 1)
  assert.equal(final.nextCursor, undefined)
  assert.deepEqual(new Set([...over.operations, ...final.operations].map(record => record.operationId)), new Set(ids))
  for (const params of [{ limit: '0' }, { limit: '-1' }, { limit: '2', cursor: '' }, { limit: '2', cursor: 'not-a-cursor' }]) {
    const query = new URLSearchParams(params)
    const response = await operationsRoute.fetch(new Request(`http://localhost/api/session.backup.operations?${query}`))
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'session-backup/bad-request')
  }
}))

test('a flush without an explicit success result keeps the live session and its log', () => fixture(async f => {
  f.sessions.flush = async () => undefined
  await assert.rejects(deleteSessionCascade(f.ctx, f.id, { paths: f.paths, stopActivity: true }),
    error => error.status === 500 && /flush listener/.test(error.cause?.message))
  assert.equal(f.state.stops, 0)
  assert.equal(f.state.removes, 0)
  assert.equal(f.sessions.get(f.id), f.session)
  assert.equal(await exists(f.log), true)
}))
