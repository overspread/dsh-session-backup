/**
 * Route-level tests for the delete engine: drive `apply()` against a fake
 * connection and a fake host ctx, in both seam shapes (alpha.3: `remove()` +
 * `deleteSessionTasks` + `invalidate` + `unaccountSession`; rc.2: none of
 * those, located directory + `list`/`delete` + file paths + per-workspace
 * calls), plus modern Host-wide `catalog`/`edit` scheduling.
 * Runs with plain `node test/delete-routes.mjs`.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat as fsstat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, backupRoot, listBackups } from '../index.js'
import { fixtureTrash, fixtureTrashItem } from './fixtures/trash.mjs'

const SESSION = 'test-session-1'
const PROJ = '--Users-overspread-projects-demo--'

function fail(message) {
  console.error(`✗ ${message}`)
  process.exitCode = 1
}
function ok(message) {
  console.log(`✓ ${message}`)
}
const exists = (p) =>
  fsstat(p).then(
    () => true,
    () => false,
  )

/** Fake host ctx with the full seam surface both versions use. */
function fakeCtx(mode, calls) {
  const dir = mode.dir
  const scheduledRows = [{ id: 'task-1' }]
  const ctx = {
    logger: { warn: (m) => calls.warnings.push(m), error: (m) => calls.warnings.push(m) },
    get: (name) => {
      if (name === 'sessionPersistence') {
        const base = {
          flush: async () => calls.push('flush'),
          open: async () => ({ close: async () => calls.push('close') }),
          stat: async () =>
            (await exists(dir)) ? { header: { cwd: '/Users/overspread/projects/demo' } } : undefined,
        }
        if (typeof mode.openBusy === 'function') {
          // rc.2 kernel shape: the store's entered entry holds the write lease
          // until detach fires `session/disposed`; an idle-but-opened session
          // therefore refuses the lease probe until the cascade detaches it.
          base.open = async () => {
            if (mode.openBusy()) {
              const error = new Error('write lease held by the kernel store')
              error.name = 'SessionAlreadyOwnedError'
              throw error
            }
            calls.push('persistence.open')
            return { close: async () => calls.push('close') }
          }
        }
        if (mode.kind === 'alpha3') {
          base.remove = async (id) => {
            if (!(await exists(dir))) {
              const err = new Error('not found')
              err.name = 'SessionPersistenceNotFoundError'
              throw err
            }
            calls.push('persistence.remove')
            await rm(dir, { recursive: true, force: true })
          }
        }
        return base
      }
      if (name === 'schedule') {
        if (Object.hasOwn(mode, 'schedule')) return mode.schedule
        if (mode.kind === 'alpha3') return { deleteSessionTasks: async () => calls.push('schedule.deleteSessionTasks') }
        return {
          list: async ({ sessionId }) => {
            assert.equal(sessionId, SESSION)
            calls.push('schedule.list')
            return [...scheduledRows]
          },
          delete: async (req) => {
            assert.deepEqual(req, { sessionId: SESSION, id: 'task-1' })
            calls.push('schedule.delete')
            scheduledRows.splice(0)
          },
        }
      }
      if (name === 'spillStore') {
        return mode.kind === 'alpha3'
          ? { removeSession: async () => (calls.push('spill.removeSession'), 1) }
          : { root: mode.spillRoot }
      }
      if (name === 'sessionProjectionCache') {
        return mode.kind === 'alpha3' ? { invalidate: async () => calls.push('projection.invalidate') } : undefined
      }
      if (name === 'workspaceRegistry') {
        if (mode.kind === 'alpha3') return { unaccountSession: async () => calls.push('registry.unaccountSession') }
        return {
          list: () => [
            {
              unarchiveSession: async () => calls.push('ws.unarchive'),
              unpinSession: async () => calls.push('ws.unpin'),
              detachSession: async () => calls.push('ws.detach'),
            },
          ],
        }
      }
      if (name === 'agents') return { disposeAgent: async () => calls.push('agents.disposeAgent') }
      if (name === 'sessions') return mode.sessions
      return undefined
    },
    waterfall: async (name, req) => {
      assert.equal(name, 'workspace/session-activity')
      assert.equal(req.sessionId, SESSION)
      calls.push('activity.ask')
      return mode.stopped ? [] : (mode.activity ?? [])
    },
    parallel: async (name, req) => {
      assert.equal(name, 'workspace/session-stop')
      assert.equal(req.sessionId, SESSION)
      calls.push('session.stop')
      mode.stopped = true
    },
    emit: (name, id) => {
      assert.equal(name, 'api-session/removed')
      assert.equal(id, SESSION)
      calls.push('emit.removed')
    },
    connection: {
      fetch: {
        register: (route) => {
          calls.routes.set(route.path, route)
          return () => calls.routes.delete(route.path)
        },
      },
    },
    effect: (fn) => {
      const dispose = fn()
      return () => dispose?.()
    },
  }
  return ctx
}

/** Build a temp home whose session directory (and caches) exist. */
async function makeHome(kind) {
  const home = await realpath(await mkdtemp(join(await realpath(tmpdir()), `dsh-sb-test-${kind}-`)))
  const dir = join(home, 'sessions', PROJ, SESSION)
  await mkdir(join(dir, 'inner'), { recursive: true })
  await writeFile(join(dir, 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', id: SESSION })}\n{"t":"x"}\n`)
  await writeFile(join(dir, 'session.lock'), 'lease')
  const projCache = join(home, 'storages', 'session_projcache', 'sessions', `${SESSION}.json`)
  await mkdir(join(projCache, '..'), { recursive: true })
  await writeFile(projCache, '{"rows":[]}')
  const spillRoot = join(home, 'spills')
  const hash = createHash('sha256').update(SESSION).digest('hex').slice(0, 12)
  await mkdir(join(spillRoot, `session-${hash}`), { recursive: true })
  await writeFile(join(spillRoot, `session-${hash}`, 'scratch.txt'), 'spill')
  return { home, dir, projCache, spillRoot, spillDir: join(spillRoot, `session-${hash}`) }
}

async function post(routes, path, body) {
  const route = routes.get(path)
  assert.ok(route, `route ${path} registered`)
  const request = new Request(`http://127.0.0.1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return await route.fetch(request)
}

async function runMode(kind) {
  const calls = { routes: new Map(), warnings: [] }
  const seen = []
  const record = (name) => seen.push(name)
  const home = await makeHome(kind)
  const mode = { kind, dir: home.dir, spillRoot: home.spillRoot }
  const ctx = fakeCtx(mode, calls)
  const innerPush = calls.push
  calls.push = (name) => {
    record(name)
    if (Array.isArray(innerPush)) innerPush.push(name)
  }
  // calls.push used by fakes as an array-like recorder
  calls.push = Object.assign((name) => record(name), { routes: calls.routes, warnings: calls.warnings })

  apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
  assert.deepEqual([...calls.routes.keys()].sort(), [
    '/api/session.backup.backup-file-action',
    '/api/session.backup.cleanup-file-action',
    '/api/session.backup.cleanup-files',
    '/api/session.backup.cleanup-inventory',
    '/api/session.backup.cleanup-remove',
    '/api/session.backup.cleanup-remove-preview',
    '/api/session.backup.contents',
    '/api/session.backup.create',
    '/api/session.backup.delete',
    '/api/session.backup.health',
    '/api/session.backup.list',
    '/api/session.backup.operation-check',
    '/api/session.backup.operation-retry',
    '/api/session.backup.operations',
    '/api/session.backup.remove',
    '/api/session.backup.remove-batch',
    '/api/session.backup.restore',
    '/api/session.backup.verify',
  ])
  ok(`[${kind}] 20 routes registered`)

  // 1. idle deletion removes the log and workspace membership; its final backup protects derived caches.
  let res = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION })
  assert.equal(res.status, 200)
  let payload = await res.json()
  assert.equal(payload.deleted.deleted, true)
  assert.equal(payload.deleted.deletionScope, 'session')
  assert.match(payload.deleted.operationId, /^op-[a-f0-9-]{36}$/i)
  assert.equal(await exists(home.dir), false, 'log dir removed')
  assert.equal(await exists(home.projCache), true, 'retained backup protects projection json')
  assert.equal(await exists(home.spillDir), true, 'retained backup protects spill dir')
  assert.ok(!seen.includes('spill.removeSession') && !seen.includes('projection.invalidate'), 'cache services wait for final-backup removal')
  assert.ok(seen.includes(kind === 'alpha3' ? 'registry.unaccountSession' : 'ws.detach'), 'workspace membership is cleared during session deletion')
  const copies = await listBackups(backupRoot(home.home))
  assert.equal(copies.length, 1, 'session deletion retains its final backup')
  const manifest = JSON.parse(await readFile(join(copies[0].path, 'backup.json'), 'utf8'))
  assert.equal(manifest.version, 4)
  assert.deepEqual(manifest.artifactFiles.entries, [])
  assert.deepEqual(manifest.generatedFiles.entries, [])
  assert.ok(seen.includes('activity.ask'), 'activity gate asked')
  assert.ok(!seen.includes('session.stop'), 'idle deletion does not stop providers before the final backup')
  assert.ok(seen.includes(kind === 'alpha3' ? 'schedule.deleteSessionTasks' : 'schedule.delete'), 'scheduled rows are purged before log removal')
  assert.ok(seen.includes('emit.removed'), 'removed event emitted')
  assert.ok(seen.indexOf('activity.ask') < seen.indexOf('emit.removed'), 'gate before emit')
  assert.ok(seen.includes(kind === 'alpha3' ? 'persistence.remove' : 'schedule.delete'), 'version-native removal')
  const firstOperationId = payload.deleted.operationId
  let operationResponse = await post(calls.routes, '/api/session.backup.operation-check', { operationId: firstOperationId })
  assert.equal(operationResponse.status, 200)
  let operationPayload = await operationResponse.json()
  assert.equal(operationPayload.operation.status, 'completed')
  assert.equal(operationPayload.assessment.status, 'completed')
  operationResponse = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION, operationId: firstOperationId })
  assert.equal(operationResponse.status, 200, 'same completed operation is safely replayed')
  assert.equal((await operationResponse.json()).deleted.operationId, firstOperationId)
  operationResponse = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION, operationId: firstOperationId, deletionScope: 'invalid' })
  assert.equal(operationResponse.status, 400, 'invalid legacy scope is rejected before replaying a completed operation')
  const listRoute = calls.routes.get('/api/session.backup.operations')
  operationResponse = await listRoute.fetch(new Request('http://127.0.0.1/api/session.backup.operations'))
  assert.equal(operationResponse.status, 200)
  operationPayload = await operationResponse.json()
  assert.ok(operationPayload.operations.some(row => row.operationId === firstOperationId))
  ok(`[${kind}] idle delete records a replay-safe, inspectable operation`)

  // 2. idempotent repeat answers success without repeating durable removal.
  seen.length = 0
  res = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION })
  assert.equal(res.status, 200)
  payload = await res.json()
  assert.equal(payload.deleted.deleted, true)
  assert.ok(!seen.includes('persistence.remove') && !seen.includes('schedule.deleteSessionTasks'), 'no repeated durable removal')
  assert.ok(!seen.includes('spill.removeSession') && !seen.includes('projection.invalidate'), 'repeat deletion also honors the retained backup')
  const repeatOperationId = payload.deleted.operationId
  assert.notEqual(repeatOperationId, firstOperationId)
  operationResponse = await post(calls.routes, '/api/session.backup.operation-check', { operationId: repeatOperationId })
  operationPayload = await operationResponse.json()
  assert.equal(operationResponse.status, 200)
  assert.equal(operationPayload.operation.status, 'completed')
  assert.equal(operationPayload.assessment.status, 'completed', 'a successful idempotent request has its own complete receipt')
  assert.equal(operationPayload.assessment.canRetryCaches, false)
  ok(`[${kind}] repeat delete is idempotent`)

  // 3. The last backup removal runs the original version-specific cache seams.
  seen.length = 0
  res = await post(calls.routes, '/api/session.backup.remove', { path: copies[0].path })
  assert.equal(res.status, 200)
  payload = await res.json()
  assert.equal(payload.removed.path, copies[0].path)
  assert.equal(await exists(copies[0].path), false, 'final backup removed')
  if (kind === 'rc2') {
    assert.equal(await exists(home.projCache), false, 'projection json removed after final backup')
    assert.equal(await exists(home.spillDir), false, 'spill dir removed after final backup')
  } else {
    assert.ok(seen.includes('spill.removeSession'), 'alpha.3 spill service invoked after final backup')
    assert.ok(seen.includes('projection.invalidate'), 'alpha.3 projection service invoked after final backup')
  }
  ok(`[${kind}] last backup removal clears derived caches`)

  await rm(home.home, { recursive: true, force: true })
}

async function runBusyAndNotFound() {
  const calls = { routes: new Map(), warnings: [] }
  const home = await makeHome('busy')
  const mode = { kind: 'alpha3', dir: home.dir, spillRoot: home.spillRoot, activity: [{ kind: 'turn' }] }
  const ctx = fakeCtx(mode, calls)
  calls.push = Object.assign(() => {}, { routes: calls.routes, warnings: calls.warnings })
  apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })

  // busy refusal carries the archive code + activity details, destroys nothing
  let res = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION })
  assert.equal(res.status, 409)
  let payload = await res.json()
  assert.equal(payload.error.code, 'workspace/session-active')
  assert.deepEqual(payload.error.details.activity, [{ kind: 'turn' }])
  assert.equal(await exists(home.dir), true, 'busy session untouched')
  ok('[busy] refusal: 409 + activity details, nothing destroyed')

  // stopActivity path: gate skipped, cascade runs
  res = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION, stopActivity: true })
  assert.equal(res.status, 200)
  assert.equal(await exists(home.dir), false)
  ok('[busy] stopActivity:true stops and deletes')

  // unknown id → 404 session/not-found
  res = await post(calls.routes, '/api/session.backup.delete', { sessionId: 'never-existed-9' })
  assert.equal(res.status, 404)
  payload = await res.json()
  assert.equal(payload.error.code, 'session/not-found')
  ok('[busy] unknown id → 404 session/not-found')

  // invalid id → 400
  res = await post(calls.routes, '/api/session.backup.delete', { sessionId: 'bad/../id' })
  assert.equal(res.status, 400)
  ok('[busy] traversal id → 400')

  await rm(home.home, { recursive: true, force: true })
}

/**
 * The rc.2 regression this plugin broke on after the harness upgrade: an idle
 * session whose store entry still holds the write lease. The activity gate is
 * empty (nothing provider-visible is running), the first detach races and
 * fails, and only the belt's retry in the lease probe can release it. Without
 * both detach attempts the delete 409s with an EMPTY activity list — the dead
 * end behind "two backups, no deletion".
 */
async function runLeaseRefusal() {
  const calls = { routes: new Map(), warnings: [] }
  const seen = []
  const home = await makeHome('lease')
  const state = { lease: true, detachTries: 0 }
  const mode = {
    kind: 'rc2',
    dir: home.dir,
    spillRoot: home.spillRoot,
    openBusy: () => state.lease,
    sessions: {
      store: {
        get: (id) =>
          id === SESSION
            ? {
                detach: () => {
                  state.detachTries += 1
                  if (state.detachTries === 1) throw new Error('detach raced with a pending write')
                  state.lease = false
                  calls.push('sessions.detach')
                },
              }
            : undefined,
      },
    },
  }
  const ctx = fakeCtx(mode, calls)
  calls.push = Object.assign((name) => seen.push(name), { routes: calls.routes, warnings: calls.warnings })
  apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })

  const res = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION })
  assert.equal(res.status, 200, `idle delete must succeed under a store-held lease (got ${res.status})`)
  assert.equal(await exists(home.dir), false, 'log dir removed')
  assert.equal(state.detachTries, 2, 'idle detach attempted first, belt retried after the first failed')
  assert.ok(seen.includes('sessions.detach'), 'store entry detached')
  assert.ok(seen.includes('persistence.open'), 'lease probe passed after detach')
  assert.ok(seen.includes('emit.removed'), 'removed event emitted')
  ok('[lease] rc.2 store-held write lease: detach first + belt retry, delete succeeds')

  await rm(home.home, { recursive: true, force: true })
}

/** Unknown schedule capabilities must never be treated as an empty task list. */
async function runScheduleCompatibility() {
  const task = (id, sessionId = SESSION, extra = {}) => ({
    id, status: 'active', updatedAt: '2026-12-04T00:00:00.000Z',
    target: { kind: 'session', sessionId }, ...extra,
  })
  const removeTask = (request, state) => {
    state.rows = state.rows.filter(row => row.id !== request.id)
  }
  const modern = (rows, { keep = false, result, onCatalog } = {}) => {
    const state = { rows: structuredClone(rows), edits: [], reads: 0 }
    return {
      state,
      schedule: {
        list: async () => { throw new Error('Host-wide paginated list must not be used for session cleanup') },
        catalog: async () => {
          state.reads += 1
          onCatalog?.(state)
          return structuredClone(state.rows)
        },
        edit: async request => {
          const row = state.rows.find(item => item.id === request.id)
          assert.ok(row)
          assert.deepEqual(request, { id: row.id, action: 'delete', expectedUpdatedAt: row.updatedAt ?? null })
          state.edits.push(request)
          if (result) return await result(request, state)
          if (!keep) removeTask(request, state)
          return { id: request.id, deleted: true }
        },
      },
    }
  }
  const unrelated = [
    task('other-active', 'other-session'),
    task('other-paused', 'other-session', { status: 'paused' }),
    task('other-ended', 'other-session', { status: 'ended' }),
    task('involved-only', 'other-session', { involvedSessionIds: [SESSION] }),
    task('new-delivery', undefined, {
      target: { kind: 'new', create: {} }, involvedSessionIds: [SESSION],
      lastDelivery: { targetSessionId: SESSION },
    }),
    task('reserved-other', undefined, { target: { kind: 'new_once', sessionId: 'other-reserved', create: {} } }),
  ]
  const emptyTarget = modern(unrelated)
  const matching = modern([
    ...unrelated, task('own-active'),
    task('own-paused', SESSION, { status: 'paused', updatedAt: undefined }),
    task('own-ended', SESSION, { status: 'ended', updatedAt: null }),
    task('own-reserved', undefined, { target: { kind: 'new_once', sessionId: SESSION, create: {} } }),
  ])
  const alreadyRemoved = modern([task('already-removed')], {
    result: async (request, state) => {
      removeTask(request, state)
      return { id: request.id, code: 'schedule_not_found' }
    },
  })
  const blocked = [
    { label: 'no supported purge API', schedule: {} },
    { label: 'list without delete', schedule: { list: async () => [] } },
    { label: 'delete without list', schedule: { delete: async () => {} } },
    { label: 'non-array task list', schedule: { list: async () => ({ tasks: [] }), delete: async () => {} } },
    { label: 'missing task list', schedule: { list: async () => undefined, delete: async () => {} } },
    { label: 'fallback purge leaves a task', schedule: { list: async () => [{ id: 'task-1' }], delete: async () => {} } },
    { label: 'native purge leaves a task', schedule: { deleteSessionTasks: async () => {}, list: async () => [{ id: 'task-1' }] } },
    { label: 'native verification returns a non-array', schedule: { deleteSessionTasks: async () => {}, list: async () => null } },
    ...[
      ['modern non-array catalog', { items: [] }],
      ['modern missing task entry', [null]],
      ['modern empty task id', [task('')]],
      ['modern duplicate task ids', [task('same'), task('same')]],
      ['modern invalid target', [task('bad', undefined, { target: {} })]],
      ['modern missing target session', [task('bad', undefined, { target: { kind: 'session' } })]],
      ['modern unknown target kind', [task('bad', undefined, { target: { kind: 'future' } })]],
      ['modern invalid revision', [task('bad-revision', SESSION, { updatedAt: 12 })]],
    ].map(([label, rows]) => ({ label, schedule: modern(rows).schedule })),
    {
      label: 'modern revision conflict after retargeting',
      schedule: modern([task('conflict')], {
        result: async (request, state) => {
          state.rows[0].target.sessionId = 'other-session'
          state.rows[0].updatedAt = '2026-12-04T00:00:01.000Z'
          return { id: request.id, code: 'schedule_conflict' }
        },
      }).schedule,
    },
    {
      label: 'modern mismatched deletion receipt',
      schedule: modern([task('wrong-receipt')], {
        result: async (request, state) => {
          removeTask(request, state)
          return { id: 'another-task', deleted: true }
        },
      }).schedule,
    },
    {
      label: 'modern missing deletion receipt',
      schedule: modern([task('missing-receipt')], {
        result: async (request, state) => { removeTask(request, state) },
      }).schedule,
    },
    { label: 'modern task remains after reported deletion', schedule: modern([task('retained')], { keep: true }).schedule },
    {
      label: 'modern not-found receipt with a remaining task',
      schedule: modern([task('still-present')], {
        result: async request => ({ id: request.id, code: 'schedule_not_found' }),
      }).schedule,
    },
    {
      label: 'modern matching task appears during verification',
      schedule: modern([], {
        onCatalog(state) {
          if (state.reads === 2) state.rows.push(task('arrived-after-first-enumeration'))
        },
      }).schedule,
    },
    {
      label: 'modern catalog read fails during verification',
      schedule: modern([], {
        onCatalog(state) { if (state.reads === 2) throw new Error('Storage unavailable') },
      }).schedule,
    },
  ]
  for (const scenario of blocked) {
    const calls = { routes: new Map(), warnings: [] }
    const seen = []
    const home = await makeHome('schedule-blocked')
    const original = await readFile(join(home.dir, 'session.v4.jsonl'), 'utf8')
    try {
      const mode = { kind: 'alpha3', dir: home.dir, spillRoot: home.spillRoot, schedule: scenario.schedule }
      const ctx = fakeCtx(mode, calls)
      calls.push = name => seen.push(name)
      apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
      const res = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION })
      const payload = await res.json()
      assert.equal(res.status, 500, `${scenario.label}: deletion must be refused`)
      assert.equal(payload.error.code, 'gateway/internal', scenario.label)
      assert.match(payload.error.message, /scheduled reminders/i, scenario.label)
      assert.equal(await exists(home.dir), true, `${scenario.label}: log directory is retained`)
      assert.equal(await readFile(join(home.dir, 'session.v4.jsonl'), 'utf8'), original, `${scenario.label}: log contents are intact`)
      assert.ok(!seen.includes('persistence.remove'), `${scenario.label}: durable removal was not attempted`)
      assert.ok(!seen.includes('registry.unaccountSession'), `${scenario.label}: workspace membership is retained`)
      assert.ok(!seen.includes('emit.removed'), `${scenario.label}: no successful removal event`)
      assert.equal((await listBackups(backupRoot(home.home))).length, 1, `${scenario.label}: the completed backup remains available`)
      ok(`[schedule] ${scenario.label}: refusal preserves the session and backup`)
    } finally {
      await rm(home.home, { recursive: true, force: true })
    }
  }

  const allowed = [
    { label: 'optional schedule service absent', schedule: undefined },
    { label: 'optional schedule service null', schedule: null },
    { label: 'native purge verified empty', schedule: { deleteSessionTasks: async () => {}, list: async () => [] } },
    {
      label: 'modern catalog with six unrelated tasks and no target tasks', schedule: emptyTarget.schedule,
      verify() {
        assert.deepEqual(emptyTarget.state.edits, [])
        assert.deepEqual(emptyTarget.state.rows, unrelated)
        assert.ok(emptyTarget.state.reads >= 2)
      },
    },
    {
      label: 'modern targeted active paused ended and reserved tasks', schedule: matching.schedule,
      verify() {
        assert.deepEqual(matching.state.edits.map(row => row.id), ['own-active', 'own-paused', 'own-ended', 'own-reserved'])
        assert.deepEqual(matching.state.rows, unrelated)
      },
    },
    {
      label: 'modern task already removed by another caller', schedule: alreadyRemoved.schedule,
      verify() {
        assert.equal(alreadyRemoved.state.edits.length, 1)
        assert.deepEqual(alreadyRemoved.state.rows, [])
      },
    },
  ]
  for (const scenario of allowed) {
    const calls = { routes: new Map(), warnings: [] }
    const seen = []
    const home = await makeHome('schedule-allowed')
    try {
      const mode = { kind: 'alpha3', dir: home.dir, spillRoot: home.spillRoot, schedule: scenario.schedule }
      const ctx = fakeCtx(mode, calls)
      calls.push = name => seen.push(name)
      apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
      const res = await post(calls.routes, '/api/session.backup.delete', { sessionId: SESSION })
      assert.equal(res.status, 200, scenario.label)
      assert.equal((await res.json()).deleted.deleted, true, scenario.label)
      assert.equal(await exists(home.dir), false, `${scenario.label}: log is removed`)
      assert.ok(seen.includes('emit.removed'), `${scenario.label}: removal event emitted`)
      scenario.verify?.()
      ok(`[schedule] ${scenario.label}: supported deletion succeeds`)
    } finally {
      await rm(home.home, { recursive: true, force: true })
    }
  }
}

await runMode('alpha3')
await runMode('rc2')
await runBusyAndNotFound()
await runLeaseRefusal()
await runScheduleCompatibility()
console.log(process.exitCode ? '✗ FAIL' : '✓ all delete-route tests passed')
