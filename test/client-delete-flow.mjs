/**
 * Client request regressions, run with: node test/client-delete-flow.mjs
 *
 * Execute the actual createActions declaration from src/client.mjs in a Node VM.
 * Only its API/store/browser boundaries are stubbed: no rewritten action logic,
 * React/Cordis imports, network requests, or session/filesystem writes.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { Script, createContext } from 'node:vm'
import { randomUUID, webcrypto } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { OperationStore } from '../operations.js'

const clientUrl = new URL('../src/client.mjs', import.meta.url)
const source = await readFile(clientUrl, 'utf8')
// Top-level declarations end with an unindented brace; nested braces retain
// indentation. Fail clearly if that source boundary changes rather than falling
// back to a separately maintained implementation of the actions.
function declaration(name) {
  const match = source.match(new RegExp(`^function ${name}\\([^\\n]*\\) \\{\\r?\\n[\\s\\S]*?^\\}`, 'm'))
  assert.ok(match, `extract the real ${name} declaration from src/client.mjs`)
  return match[0]
}
const script = new Script(`"use strict";\n${declaration('visibleBackups')}\n${declaration('deletionFeedback')}\n${declaration('createActions')}\ncreateActions`, {
  filename: clientUrl.pathname,
})
const plain = value => structuredClone(value)
const legacyRemoval = (path, details = {}) => ({ removed: { path, removed: true, ...details } })

function fixture(respond = () => ({ deleted: { deleted: true } })) {
  const requests = []
  const wireRequests = []
  const statuses = []
  const failures = []
  const refreshes = []
  const sets = []
  const leaves = []
  const unexpected = name => () => { throw new Error(`Unexpected client boundary: ${name}`) }
  const context = createContext({
    DELETION_SCOPES: ['session', 'generated', 'attachments', 'all'],
    normalizedDeletionScope: value => ['session', 'generated', 'attachments', 'all'].includes(value) ? value : 'session',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    call: async (action, body) => {
      const copied = plain(body)
      const wireRequest = { action, body: copied }
      wireRequests.push(wireRequest)
      // Keep metadata available while established scope assertions focus on domain fields.
      const domain = copied && Object.hasOwn(copied, 'operationId') ? { ...copied } : copied
      if (domain && Object.hasOwn(domain, 'operationId') && ['create', 'delete', 'restore', 'remove'].includes(action)) delete domain.operationId
      const request = { action, body: domain }
      requests.push(request)
      return await respond(wireRequest, requests.length)
    },
    messageOf: error => String(error?.message ?? error),
    refreshList: () => refreshes.push('refreshList'),
    leaveIfCurrent: id => leaves.push(id),
    fetch: unexpected('fetch'),
    crypto: webcrypto,
  })
  for (const name of ['backupManagerBusy', 'sameBackupVersion', 'cleanupFileViewActive', 'absoluteBackupPath', 'backupRemovalReceipt', 'recordingWarningOf', 'operationWarningsOf']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  const store = new Script(`${declaration('createStore')}\ncreateStore()`).runInContext(context)
  for (const [method, records] of [['setStatus', statuses], ['fail', failures], ['set', sets]]) {
    const original = store[method]
    store[method] = value => { records.push(plain(value)); original(value) }
  }
  context.store = store
  for (const name of ['formatBytes', 'cleanupSummary', 'artifactCleanupDetails', 'attachmentCleanupDetails', 'previewCleanupDetails', 'backupFileOptions', 'backupFileSummaryText', 'backupDeletionScopeForFiles']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  const createActions = script.runInContext(context)
  const actions = createActions({})
  assert.equal(typeof actions.backupOne, 'function')
  assert.equal(typeof actions.deleteOne, 'function')
  return { actions, store, requests, wireRequests, statuses, failures, refreshes, sets, leaves, context }

}

let passed = 0
async function test(name, run) {
  await run()
  passed += 1
  console.log(`✓ ${name}`)
}

const sessionId = 'session-client-delete-flow-fixture'
const scopedBackupContents = {
  available: true, declared: { generated: true, artifacts: true, attachments: true },
  counts: { generated: 1, artifacts: 0, attachments: 1 },
  includedCounts: { generated: 1, artifacts: 0, attachments: 1 },
  items: [
    { id: 'generated:1', category: 'generated', kind: 'file', names: ['generated.txt'], bytes: 10, included: true },
    { id: 'attachments:1', category: 'attachments', kind: 'file', names: ['upload.txt'], bytes: 20, included: true },
  ],
  truncated: false,
}
const unknownBackupContents = { available: false,
  declared: { generated: false, artifacts: false, attachments: false },
  counts: { generated: 0, artifacts: 0, attachments: 0 }, items: [], truncated: false }
function seedBackupContents(store, backups, contents = unknownBackupContents) {
  store.set({ backupContents: Object.fromEntries(backups.map(backup => [backup.path, { loading: false, data: contents, error: null }])) })
}

// Inspect component output and invoke its actual callbacks without a DOM or renderer.
function backupComponents(f, locale = 'en') {
  const match = source.match(new RegExp(`^const ${locale} = \\{\\r?\\n[\\s\\S]*?^\\}`, 'm'))
  assert.ok(match, `extract actual ${locale} backup strings`)
  const dictionary = new Script(`${match[0]}\n${locale}`).runInContext(f.context)
  const t = (key, params = {}) => {
    assert.equal(typeof dictionary[key], 'string', `missing ${locale} key ${key}`)
    return dictionary[key].replace(/\{([^}]+)\}/g, (_match, name) => String(params[name] ?? `{${name}}`))
  }
  Object.assign(f.context, {
    useStore: () => f.store.getSnapshot(), useEffect: () => {}, useState: initial => [initial, () => {}],
    Fragment: 'Fragment', Modal: 'Modal', Button: 'Button', BackupContents: 'BackupContents', DeleteScopeOptions: 'DeleteScopeOptions', formatWhen: value => value ?? '',
    BackupRow: 'BackupRow', BackupHealthPanel: 'BackupHealthPanel', BackupSelectionToolbar: 'BackupSelectionToolbar', BackupRemovalConfirmation: 'BackupRemovalConfirmation',
    IconArchiveOutlineRegular: 'Archive', IconCheckOutlineRegular: 'Check', IconTrashOutlineRegular: 'Trash',
  })
  const component = name => new Script(`${declaration(name)}\n${name}`).runInContext(f.context)
  return { t, dictionary, component }
}
function componentNodes(node) {
  if (Array.isArray(node)) return node.flatMap(componentNodes)
  if (node == null || typeof node === 'boolean') return []
  if (typeof node !== 'object') return [node]
  return [node, ...componentNodes(node.children), ...componentNodes(node.props?.children)]
}
const componentText = node => componentNodes(node).filter(value => typeof value === 'string').join(' ')

await test('single and batch session deletions never request previews or forward legacy cleanup authorization', async () => {
  const f = fixture()
  assert.equal(Object.hasOwn(f.actions, 'loadDeletionPreview'), false)
  for (const deletionScope of ['session', 'generated', 'attachments', 'all', 'invalid', undefined, null]) {
    await f.actions.deleteOne(sessionId, {
      deletionScope, previewToken: 'legacy-single-token', previewTokens: { [sessionId]: 'legacy-batch-token' },
      cleanup: true, attachments: true, operationId: 'untrusted-operation-id',
    })
  }
  const ids = ['session-legacy-a', 'session-legacy-b']
  await f.actions.deleteMany(ids, 'all', { previewTokens: Object.fromEntries(ids.map(id => [id, 'legacy-token'])), stopActivity: true })
  assert.deepEqual(f.requests, [...Array(7).fill(sessionId), ...ids].map(id => ({ action: 'delete', body: { sessionId: id } })))
  for (const { action, body } of f.wireRequests) {
    assert.equal(action, 'delete', 'no preview request precedes any deletion')
    assert.deepEqual(Object.keys(body).sort(), ['operationId', 'sessionId'])
    assert.match(body.operationId, /^op-[0-9a-f-]{36}$/i)
    assert.notEqual(body.operationId, 'untrusted-operation-id')
  }
})

await test('actual cleanup summaries classify missing separately from retained and failed files', async () => {
  const f = fixture()
  const result = { removed: 1, bytes: 12, retained: 2, missing: 3, failed: [] }
  assert.deepEqual(plain(f.context.cleanupSummary([result])), {
    removed: 1, bytes: 12, retained: 2, missing: 3, deferred: 0, restartRequired: 0, failed: [], retainedDetails: [],
  })
  assert.deepEqual(plain(f.context.artifactCleanupDetails([result])), [
    { key: 'status.artifactsCleaned', params: { count: 1, bytes: '12 B' } },
    { key: 'status.artifactsRetained', params: { count: 2 } },
    { key: 'status.artifactsMissing', params: { count: 3 } },
  ])
  assert.deepEqual(plain(f.context.attachmentCleanupDetails([{ removed: 0, retained: 0, missing: 2, failed: [] }])), [
    { key: 'status.attachmentsMissing', params: { count: 2 } },
  ])
  assert.deepEqual(plain(f.context.artifactCleanupDetails([{ removed: 0, retained: 0, missing: 2, failed: [] }])), [
    { key: 'status.artifactsMissing', params: { count: 2 } },
  ], 'confirmed missing items are never mislabeled as retained')
})
await test('single and batch dialogs keep only session deletion state and preserve the activity upgrade', async () => {
  const f = fixture()
  const state = () => plain(f.store.getSnapshot())
  for (const key of ['batchDeleteScope', 'deletionPreviews', 'deletionPreviewRevision']) assert.equal(Object.hasOwn(state(), key), false)
  assert.equal(Object.hasOwn(f.store, 'setDeleteScope'), false)
  assert.equal(Object.hasOwn(f.store, 'setBatchDeleteScope'), false)
  assert.equal(state().deleteReq, null)
  f.store.openDeleteOne(sessionId, 'First session')
  assert.deepEqual(state().deleteReq, { sessionId, displayTitle: 'First session', activity: [] })
  const activity = [{ kind: 'agent', items: [{ id: 'fixture-run', label: 'Fixture run' }] }]
  f.store.setDeleteActivity(activity)
  assert.deepEqual(state().deleteReq, { sessionId, displayTitle: 'First session', activity })
  f.store.closeDeleteOne()
  f.store.openDeleteOne('session-second', 'Second session')
  assert.deepEqual(state().deleteReq, { sessionId: 'session-second', displayTitle: 'Second session', activity: [] })
  f.store.openDialog('confirmDelete')
  assert.equal(state().dialog, 'confirmDelete')
  assert.deepEqual(f.requests, [], 'opening and cancelling confirmations never issue file checks or mutations')
})

await test('backup deletion starts at session and cancellation or reopening resets its previous choice', async () => {
  const f = fixture()
  assert.equal(f.store.getSnapshot().removePending, null)
  assert.equal(f.store.getSnapshot().removeScope, 'session')
  assert.equal(f.store.getSnapshot().removeBusy, false)
  f.store.openDialog('backups')
  f.store.setRemovePending('session-a/backup')
  for (const scope of ['generated', 'attachments', 'all']) {
    f.store.setRemoveScope(scope)
    assert.equal(f.store.getSnapshot().removeScope, scope)
  }
  f.store.setRemoveScope('invalid')
  assert.equal(f.store.getSnapshot().removeScope, 'all', 'invalid scopes do not alter the selection')
  f.store.setRemovePending(null)
  assert.equal(f.store.getSnapshot().removePending, null)
  f.store.setRemovePending('session-a/backup')
  assert.equal(f.store.getSnapshot().removeScope, 'session', 'reopening the same backup resets the scope')
  f.store.setRemoveScope('all')
  f.store.setRemovePending('session-b/backup')
  assert.equal(f.store.getSnapshot().removeScope, 'session', 'another backup starts narrowly')
  f.store.setRemoveScope('attachments')
  f.store.closeDialog()
  f.store.openDialog('backups')
  assert.equal(f.store.getSnapshot().removePending, null)
  assert.equal(f.store.getSnapshot().removeScope, 'session')
  assert.deepEqual(f.requests, [], 'choosing, cancelling, and reopening never request deletion')
})

await test('manual backupOne then deleteOne sends exactly create, delete', async () => {
  const deleted = { deleted: true, sessionId }
  const f = fixture(({ action }) => action === 'create'
    ? { backup: { reused: false, updated: false } }
    : { deleted })
  await f.actions.backupOne(sessionId)
  const result = await f.actions.deleteOne(sessionId)
  assert.deepEqual(f.requests, [
    { action: 'create', body: { sessionId } },
    { action: 'delete', body: { sessionId } },
  ])
  assert.equal(result, deleted, 'return the Host delete result')
  assert.deepEqual(f.statuses, [{ key: 'status.backupCreated', params: { count: 1 } }])
  assert.deepEqual(f.failures, [])
})

await test('deleteOne alone sends exactly one delete and no create', async () => {
  const f = fixture()
  assert.deepEqual(plain(await f.actions.deleteOne(sessionId)), { deleted: true })
  assert.deepEqual(f.requests, [{ action: 'delete', body: { sessionId } }])
  assert.deepEqual(f.statuses, [])
  assert.deepEqual(f.failures, [])
})

for (const manualBackup of [false, true]) {
  await test(`busy refusal then stopActivity retry sends only delete again${manualBackup ? ' after manual backup' : ''}`, async () => {
    const activity = [{ kind: 'agent', items: [{ id: 'fixture-run', label: 'Fixture run' }] }]
    const busy = Object.assign(new Error('Session has active work'), {
      code: 'workspace/session-active', status: 409, details: { activity },
    })
    let deleteCalls = 0
    const f = fixture(({ action }) => {
      if (action === 'create') return { backup: { reused: true } }
      assert.equal(action, 'delete')
      if (++deleteCalls === 1) throw busy
      return { deleted: { deleted: true } }
    })
    f.store.openDeleteOne(sessionId, 'Fixture session')
    if (manualBackup) await f.actions.backupOne(sessionId)
    await assert.rejects(f.actions.deleteOne(sessionId, { deletionScope: 'all', previewToken: 'legacy-token' }), error => {
      assert.equal(error, busy, 'preserve the Host busy error for dialog upgrade')
      assert.deepEqual(error.details.activity, activity)
      return true
    })
    f.store.setDeleteActivity(activity)
    assert.deepEqual(plain(f.store.getSnapshot().deleteReq.activity), activity)
    const beforeRetry = [
      ...(manualBackup ? [{ action: 'create', body: { sessionId } }] : []),
      { action: 'delete', body: { sessionId } },
    ]
    assert.deepEqual(f.requests, beforeRetry)
    assert.deepEqual(plain(await f.actions.deleteOne(sessionId, {
      deletionScope: 'all', previewToken: 'legacy-token', stopActivity: true,
    })), { deleted: true })
    assert.deepEqual(f.requests, [...beforeRetry, { action: 'delete', body: { sessionId, stopActivity: true } }])
    const deletes = f.wireRequests.filter(request => request.action === 'delete')
    assert.notEqual(deletes[0].body.operationId, deletes[1].body.operationId)
    assert.deepEqual(Object.keys(deletes[1].body).sort(), ['operationId', 'sessionId', 'stopActivity'])
    assert.equal(deleteCalls, 2)
    assert.deepEqual(f.failures, [], 'busy errors propagate rather than becoming backup failures')
    assert.deepEqual(f.statuses, manualBackup ? [{ key: 'status.backupOneReused', params: { count: 1 } }] : [])
  })
}

await test('deleteMany deletes every requested session without preview, scope, token, or stop options', async () => {
  const ids = ['session-batch-a', 'session-batch-b', 'session-batch-c']
  for (const legacyScope of ['session', 'generated', 'attachments', 'all', { stopActivity: true, deletionScope: 'all' }]) {
    const f = fixture()
    await f.actions.deleteMany(ids, legacyScope, { previewTokens: { [ids[0]]: 'legacy-token' }, stopActivity: true })
    assert.deepEqual(f.requests, ids.map(sessionId => ({ action: 'delete', body: { sessionId } })))
    assert.deepEqual(f.leaves, ids)
    assert.deepEqual(f.refreshes, ids.map(() => 'refreshList'))
  }
})

await test('stopActivity is sent only for the boolean true and does not leak other options', async () => {
  for (const value of [true, false, undefined, null, 'true', 1]) {
    const f = fixture()
    await f.actions.deleteOne(sessionId, { stopActivity: value, unrelated: 'do not send' })
    assert.deepEqual(f.requests, [{
      action: 'delete',
      body: value === true
        ? { sessionId, stopActivity: true }
        : { sessionId },
    }], `request body for stopActivity=${String(value)}`)
  }
})

for (const [label, backup, key] of [
  ['reused', { reused: true }, 'status.backupOneReused'],
  ['updated', { reused: false, updated: true }, 'status.backupUpdated'],
  ['created', { reused: false, updated: false }, 'status.backupCreated'],
  ['reuse takes precedence', { reused: true, updated: true }, 'status.backupOneReused'],
]) {
  await test(`manual backupOne reports the ${label} status`, async () => {
    const f = fixture(({ action }) => {
      assert.equal(action, 'create')
      return { backup }
    })
    await f.actions.backupOne(sessionId)
    assert.deepEqual(f.requests, [{ action: 'create', body: { sessionId } }])
    assert.deepEqual(f.statuses, [{ key, params: { count: 1 } }])
    assert.deepEqual(f.failures, [])
  })
}

await test('manual backup results follow an externally changed backups-dialog context', async () => {
  let resolveCreate
  const succeeded = fixture(() => new Promise(resolve => { resolveCreate = resolve }))
  const pendingBackup = succeeded.actions.backupOne(sessionId)
  succeeded.store.set({ dialog: 'backups' })
  resolveCreate({ backup: { created: true } })
  await pendingBackup
  assert.equal(succeeded.store.getSnapshot().backupStatus.key, 'status.backupCreated')
  assert.equal(succeeded.store.getSnapshot().status, null)
  assert.equal(succeeded.store.getSnapshot().error, null)
  assert.deepEqual(succeeded.statuses, [])
  assert.deepEqual(succeeded.failures, [])

  let rejectCreate
  const failed = fixture(() => new Promise((_resolve, reject) => { rejectCreate = reject }))
  const pendingBatch = failed.actions.backupMany([sessionId])
  failed.store.set({ dialog: 'backups' })
  rejectCreate(new Error('cannot create backup'))
  await pendingBatch
  assert.deepEqual(plain(failed.store.getSnapshot().backupError), {
    key: 'error.requestFailed', params: { message: 'cannot create backup' },
  })
  assert.equal(failed.store.getSnapshot().status, null)
  assert.equal(failed.store.getSnapshot().error, null)
  assert.deepEqual(failed.statuses, [])
  assert.deepEqual(failed.failures, [])

  const outside = fixture(() => { throw new Error('cannot create backup') })
  await outside.actions.backupOne(sessionId)
  assert.deepEqual(outside.failures, [{ key: 'error.requestFailed', params: { message: 'cannot create backup' } }])
  assert.equal(outside.store.getSnapshot().error.key, 'error.requestFailed', 'without the backups dialog, keep the existing global feedback')
})

for (const batch of [false, true]) {
  await test(`${batch ? 'batch' : 'single'} manual backup owns the shared busy lock through every request`, async () => {
    const pending = [deferredResult(), deferredResult()]
    const f = fixture(({ action }, index) => {
      assert.equal(action, 'create', 'no competing operation may reach the Host')
      return pending[index - 1].promise
    })
    f.store.set({ ids: [sessionId, 'selected-other'], selecting: true })
    const backup = batch ? f.actions.backupMany([sessionId, 'backup-tail']) : f.actions.backupOne(sessionId)
    assert.equal(f.store.getSnapshot().sessionBackupBusy, true)
    await f.actions.backupOne('repeat-one')
    await f.actions.backupMany(['repeat-many'])
    assert.equal(await f.actions.deleteOne('repeat-delete'), null)
    await f.actions.deleteMany(['repeat-delete-many'])
    await f.actions.restoreOne({ path: 'repeat/backup' })
    await f.actions.removeOne({ path: 'repeat/backup' })
    f.store.exitSelecting()
    f.store.toggleId('selected-other')
    f.store.clearSelection()
    f.store.openDialog('backups')
    f.store.openDeleteOne('repeat-dialog', 'Repeated')
    assert.equal(f.store.getSnapshot().dialog, null)
    assert.equal(f.store.getSnapshot().selecting, true)
    assert.deepEqual(plain(f.store.getSnapshot().ids), [sessionId, 'selected-other'])
    assert.equal(f.requests.length, 1)
    pending[0].resolve({ backup: {} })
    if (batch) {
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(f.store.getSnapshot().sessionBackupBusy, true)
      assert.equal(f.requests.length, 2)
      pending[1].resolve({ backup: {} })
    }
    await backup
    assert.equal(f.store.getSnapshot().sessionBackupBusy, false)
  })
}

await test('manual backup failures release their lock and manager operations prevent new creates', async () => {
  for (const batch of [false, true]) {
    const f = fixture(() => { throw new Error('backup unavailable') })
    if (batch) await f.actions.backupMany([sessionId])
    else await f.actions.backupOne(sessionId)
    assert.equal(f.store.getSnapshot().sessionBackupBusy, false)
    assert.equal(f.store.getSnapshot().error.params.message, 'backup unavailable')
  }
  for (const [flag, value] of [['removeBusy', true], ['restoreBusy', true], ['cleanupRemovalBusy', true],
    ['operationBusy', { id: 'op' }], ['verificationBusy', 'path'], ['backupBatchBusy', { kind: 'prepare' }], ['backupHealthLoading', true]]) {
    const f = fixture(() => assert.fail(`create cannot race ${flag}`))
    f.store.set({ [flag]: value })
    await f.actions.backupOne(sessionId)
    await f.actions.backupMany([sessionId])
    assert.deepEqual(f.requests, [])
  }
})

for (const nextDialog of [null, 'deleteOne', 'operations']) {
  await test(`a backup-list error after leaving its context does not interrupt ${nextDialog ?? 'the closed dialog'}`, async () => {
    const pending = deferredResult()
    const f = fixture(() => pending.promise)
    f.store.openDialog('backups')
    const refresh = f.actions.refreshBackups()
    if (nextDialog === 'operations') f.store.setBackupView('operations')
    else {
      f.store.closeDialog()
      if (nextDialog === 'deleteOne') f.store.openDeleteOne('next-session', 'Next')
    }
    const before = plain(f.store.getSnapshot())
    pending.reject(new Error('obsolete backup-list failure'))
    await refresh
    assert.equal(f.store.getSnapshot().dialog, before.dialog)
    assert.deepEqual(plain(f.store.getSnapshot().deleteReq), before.deleteReq)
    assert.equal(f.store.getSnapshot().error, null)
    assert.equal(f.store.getSnapshot().backupError, null)
    assert.equal(f.store.getSnapshot().backupsLoading, false)
    assert.deepEqual(f.failures, [])
  })
}

await test('successful restoreOne refreshes the sidebar list so no reload is needed', async () => {
  const f = fixture(({ action }) => action === 'restore'
    ? { restored: { attached: true, placement: 'workspace', backupConsumed: true, pinned: true, title: 'Restored' } }
    : { backups: [] })
  await f.actions.restoreOne({ path: 'session-x/backup', title: 'Restored' })
  assert.deepEqual(f.requests.map((r) => r.action), ['restore', 'list'],
    'restore, then the backup-list refresh')
  assert.deepEqual(f.refreshes, ['refreshList'], 'sidebar session list refreshed once')
  assert.deepEqual(f.statuses, [{ key: 'status.restoredDone', params: { title: 'Restored', reason: '' } }])
  assert.deepEqual(f.failures, [])
  assert.match(f.wireRequests[0].body.operationId, /^op-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  assert.deepEqual(f.wireRequests[0].body, { path: 'session-x/backup', operationId: f.wireRequests[0].body.operationId })
})

await test('backup, delete, restore, and backup removal requests each carry a secure operation ID', async () => {
  const f = fixture(({ action, body }) => action === 'restore' ? { restored: {} }
    : action === 'remove' ? legacyRemoval(body.path)
      : action === 'create' ? { backup: {} }
        : action === 'delete' ? { deleted: { deleted: true } } : { backups: [{ path: 'session-y/backup' }] })
  seedBackupContents(f.store, [{ path: 'session-y/backup' }])
  await f.actions.backupOne(sessionId)
  await f.actions.deleteOne(sessionId)
  await f.actions.restoreOne({ path: 'session-x/backup' })
  await f.actions.removeOne({ path: 'session-y/backup' })
  const mutations = f.wireRequests.filter(request => ['create', 'delete', 'restore', 'remove'].includes(request.action))
  assert.deepEqual(mutations.map(request => request.action), ['create', 'delete', 'restore', 'remove'])
  const ids = mutations.map(request => request.body.operationId)
  assert.ok(ids.every(id => /^op-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)))
  assert.equal(new Set(ids).size, ids.length, 'each operation receives a distinct identifier')
})

await test('failed delete preserves the original Host error identity and exposes its operation ID', async () => {
  const busy = Object.assign(new Error('session active'), { code: 'workspace/session-active', details: { activity: [{ kind: 'agent' }] } })
  const f = fixture(() => { throw busy })
  await assert.rejects(f.actions.deleteOne(sessionId), error => {
    assert.equal(error, busy)
    assert.match(error.operationId, /^op-[0-9a-f-]{36}$/i)
    return true
  })
  assert.equal(f.store.getSnapshot().operationFailureId, busy.operationId)
  assert.equal(f.store.getSnapshot().sessionDeleteBusy, false, 'a refusal releases the shared delete lock')
})

for (const batch of [false, true]) {
  await test(`${batch ? 'batch' : 'single'} session deletion locks other deletion and backup actions before awaiting the Host`, async () => {
    const pending = deferredResult()
    const f = fixture(() => pending.promise)
    f.store.set({ ids: [sessionId, 'selected-other'], selecting: true })
    const deletion = batch ? f.actions.deleteMany([sessionId]) : f.actions.deleteOne(sessionId)
    assert.equal(f.store.getSnapshot().sessionDeleteBusy, true)
    assert.deepEqual(plain(f.store.getSnapshot().status), { key: 'status.deletingSessions', params: { done: 0, total: 1 } })
    assert.equal(await f.actions.deleteOne('repeat-single'), null)
    await f.actions.deleteMany(['repeat-batch'])
    await f.actions.backupOne('repeat-backup')
    await f.actions.backupMany(['repeat-backups'])
    f.store.openDialog('confirmDelete')
    f.store.openDeleteOne('repeat-dialog', 'Repeated')
    f.store.clearSelection()
    f.store.toggleId('selected-other')
    f.store.toggleFromMenu('new-selection')
    f.store.exitSelecting()
    assert.equal(f.store.getSnapshot().dialog, null)
    assert.equal(f.store.getSnapshot().selecting, true)
    assert.deepEqual(plain(f.store.getSnapshot().ids), [sessionId, 'selected-other'])
    assert.deepEqual(f.requests, [{ action: 'delete', body: { sessionId } }])
    pending.resolve({ deleted: { deleted: true } })
    await deletion
    assert.equal(f.store.getSnapshot().sessionDeleteBusy, false)
    await f.actions.backupOne('after-unlock')
    assert.equal(f.requests.at(-1).action, 'create', 'normal actions resume after completion')
  })
}

await test('batch deletion publishes completed progress between long-running Host requests and clears the lock on failure', async () => {
  const ids = ['progress-done', 'progress-failed', 'progress-tail']
  const pending = ids.map(() => deferredResult())
  const f = fixture(({ body }) => pending[ids.indexOf(body.sessionId)].promise)
  f.store.set({ ids })
  const deletion = f.actions.deleteMany(ids)
  assert.deepEqual(plain(f.store.getSnapshot().status.params), { done: 0, total: 3 })
  pending[0].resolve({ deleted: { deleted: true } })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(plain(f.store.getSnapshot().status), { key: 'status.deletingSessions', params: { done: 1, total: 3 } })
  assert.equal(f.store.getSnapshot().sessionDeleteBusy, true)
  assert.deepEqual(plain(f.store.getSnapshot().ids), ids.slice(1))
  pending[1].reject(new Error('backup unavailable'))
  await deletion
  assert.equal(f.store.getSnapshot().sessionDeleteBusy, false)
  assert.equal(f.store.getSnapshot().status.key, 'error.deleteFailed')
  assert.deepEqual(f.failures[0].details, [{ key: 'status.batchDeleteProgress', params: { deleted: 1, active: 0 } }])
  assert.deepEqual(f.requests.map(request => request.body.sessionId), ids.slice(0, 2))
})

for (const batch of [false, true]) {
  await test(`${batch ? 'batch' : 'single'} deletion preserves nested operation-record warnings through successful results`, async () => {
    const ids = [sessionId, 'receipt-successful-tail']
    const f = fixture(({ body }) => ({ deleted: { deleted: true,
      ...(body.sessionId === ids[0] ? { recordingWarning: { message: 'receipt store unavailable' } } : {}),
    } }))
    if (batch) await f.actions.deleteMany(ids)
    else assert.equal((await f.actions.deleteOne(ids[0])).deleted, true)
    assert.deepEqual(plain(f.store.getSnapshot().operationWarning), {
      id: f.wireRequests[0].body.operationId, message: 'receipt store unavailable',
    }, 'a later successful batch item cannot erase the receipt warning')
    assert.equal(f.store.getSnapshot().operationFailureId, null)
    assert.equal(f.store.getSnapshot().sessionDeleteBusy, false)
    assert.deepEqual(f.failures, [])
  })
}

await test('operation history checks and limited retries use dedicated routes and preserve the returned assessment', async () => {
  const operation = { operationId: 'operation-a', kind: 'delete', sessionId, stage: 'delete-log-removed', status: 'failed', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:01:00Z' }
  const assessment = { status: 'completed', summary: 'Log deletion confirmed', canRetryCaches: true, canRetryAttachment: false, canRecoverBackup: false }
  const f = fixture(({ action }) => action === 'operations' ? { operations: [operation], errors: [] }
    : action === 'operation-check' ? { operation, assessment }
      : action === 'operation-retry' ? { operation: { ...operation, stage: 'delete-caches-complete' }, assessment: { ...assessment, canRetryCaches: false } }
        : { backups: [] })
  await f.actions.refreshOperations()
  assert.deepEqual(f.requests[0], { action: 'operations', body: undefined })
  assert.equal(f.store.getSnapshot().operationsError, null)
  assert.deepEqual(plain(f.store.getSnapshot().operations), [operation])
  assert.deepEqual(await f.actions.checkOperation(operation), assessment)
  assert.deepEqual(f.requests[1], { action: 'operation-check', body: { operationId: operation.operationId } })
  await f.actions.retryOperation(operation)
  assert.deepEqual(f.requests[2], { action: 'operation-retry', body: { operationId: operation.operationId } })
  assert.equal(f.store.getSnapshot().operationAssessments[operation.operationId].canRetryCaches, false)
  assert.deepEqual(f.refreshes, ['refreshList'])
})

await test('operation retry refuses until an assessment grants a limited follow-up action', async () => {
  const operation = { operationId: 'operation-b', kind: 'delete', status: 'failed' }
  const f = fixture(() => ({ operations: [operation], errors: [] }))
  await f.actions.retryOperation(operation)
  assert.deepEqual(f.wireRequests, [], 'a retry is not inferred from the operation record alone')
})

for (const outcome of ['success', 'failure']) {
  await test(`operation pagination blocks granted retries and restores assessments after append ${outcome}`, async () => {
    const first = { operationId: 'operation-page-first', kind: 'delete', stage: 'delete-log-removed', status: 'failed' }
    const next = { ...first, operationId: 'operation-page-next' }
    const assessment = { status: 'completed', summary: 'Log deletion confirmed', canRetryCaches: true }
    const completed = { ...first, stage: 'delete-caches-complete', status: 'completed' }
    const pending = deferredResult()
    const route = 'operations?limit=100&cursor=next_page'
    const f = fixture(({ action }) => {
      if (action === route) return pending.promise
      if (action === 'operation-check') return { operation: first, assessment }
      if (action === 'operation-retry') return { operation: completed, assessment: { ...assessment, canRetryCaches: false } }
      assert.fail(`unexpected operation request: ${action}`)
    })
    // Only pagination fixtures need this browser global; preserve the existing
    // bare first-page regression in the default VM without URLSearchParams.
    f.context.URLSearchParams = URLSearchParams
    f.store.set({ operations: [first], operationsNextCursor: 'next_page',
      operationAssessments: { [first.operationId]: assessment } })
    const { component, t } = backupComponents(f)
    const history = component('OperationHistory')
    const render = () => history({ t, actions: f.actions })
    const oldRetry = componentNodes(render()).find(node => node.props?.key === 'canRetryCaches')
    assert.equal(oldRetry.props.disabled, false, 'the captured callback starts with explicit retry permission')

    const page = f.actions.loadMoreOperations()
    const before = plain(f.store.getSnapshot())
    const writes = f.sets.length
    oldRetry.props.onClick()
    assert.equal(await f.actions.retryOperation(first), undefined)
    assert.equal(f.requests.length, 1, 'neither a stale enabled callback nor a direct retry can compete with append')
    assert.deepEqual(plain(f.store.getSnapshot()), before, 'refusing a retry cannot retire the pending page or hide its progress')
    assert.equal(f.sets.length, writes)
    assert.equal(componentNodes(render()).find(node => node.props?.key === 'canRetryCaches').props.disabled, true)

    if (outcome === 'success') pending.resolve({ operations: [next], errors: [], nextCursor: 'last_page' })
    else pending.reject(new Error('append unavailable'))
    await page
    const state = f.store.getSnapshot()
    assert.equal(state.operationsLoading, false)
    assert.equal(state.operationBusy, null)
    assert.deepEqual(plain(state.operations), outcome === 'success' ? [first, next] : [first])
    assert.equal(state.operationsNextCursor, outcome === 'success' ? 'last_page' : 'next_page')
    assert.equal(state.operationsAppendError, outcome === 'success' ? null : 'append unavailable')
    assert.equal(state.operationsError, null)
    assert.equal(componentNodes(render()).find(node => node.props?.key === 'check-operation').props.disabled, false)
    assert.equal(componentNodes(render()).find(node => node.props?.key === 'canRetryCaches').props.disabled, false)

    assert.deepEqual(plain(await f.actions.checkOperation(first)), assessment)
    await f.actions.retryOperation(first)
    assert.deepEqual(f.requests.map(request => request.action), [route, 'operation-check', 'operation-retry'])
    assert.deepEqual(plain(f.store.getSnapshot().operations), outcome === 'success' ? [completed, next] : [completed])
    assert.equal(f.store.getSnapshot().operationAssessments[first.operationId].canRetryCaches, false)
    assert.equal(f.store.getSnapshot().operationBusy, null)
    assert.deepEqual(f.refreshes, ['refreshList'])
    assert.deepEqual(f.failures, [])
  })
}

for (const action of ['checkOperation', 'retryOperation']) for (const outcome of ['success', 'failure']) {
  await test(`operation ${action} blocks pagination and releases it after ${outcome}`, async () => {
    const first = { operationId: 'operation-assessing', kind: 'delete', stage: 'delete-log-removed', status: 'failed' }
    const next = { ...first, operationId: 'operation-after-assessment' }
    const updated = { ...first, stage: 'delete-caches-complete', status: 'completed' }
    const assessment = { status: 'completed', summary: 'Follow-up checked', canRetryCaches: false }
    const pending = deferredResult()
    const route = action === 'retryOperation' ? 'operation-retry' : 'operation-check'
    const pageRoute = 'operations?limit=100&cursor=after_assessment'
    const f = fixture(({ action: requested }) => {
      if (requested === route) return pending.promise
      if (requested === pageRoute) return { operations: [next], errors: [] }
      assert.fail(`unexpected operation request: ${requested}`)
    })
    f.context.URLSearchParams = URLSearchParams
    f.store.set({ operations: [first], operationsNextCursor: 'after_assessment',
      operationAssessments: { [first.operationId]: { ...assessment, canRetryCaches: true } } })
    const { component, t } = backupComponents(f)
    const history = component('OperationHistory')
    const render = () => history({ t, actions: f.actions })
    const oldMore = componentNodes(render()).find(node => node.props?.key === 'load-more-operations')
    assert.equal(oldMore.props.disabled, false)

    const checking = f.actions[action](first)
    assert.deepEqual(plain(f.store.getSnapshot().operationBusy), { id: first.operationId, retry: action === 'retryOperation' })
    const before = plain(f.store.getSnapshot())
    const writes = f.sets.length
    oldMore.props.onClick()
    assert.equal(await f.actions.loadMoreOperations(), null)
    assert.deepEqual(f.requests, [{ action: route, body: { operationId: first.operationId } }],
      'a stale pagination callback and a direct append cannot start while assessment owns the lock')
    assert.deepEqual(plain(f.store.getSnapshot()), before)
    assert.equal(f.sets.length, writes)
    assert.equal(componentNodes(render()).find(node => node.props?.key === 'load-more-operations').props.disabled, true)

    if (outcome === 'success') pending.resolve({ operation: updated, assessment })
    else pending.reject(new Error('assessment unavailable'))
    assert.deepEqual(plain(await checking), outcome === 'success' ? assessment : null)
    assert.equal(f.store.getSnapshot().operationBusy, null)
    assert.equal(f.store.getSnapshot().operationsNextCursor, 'after_assessment')
    assert.equal(f.store.getSnapshot().operationErrors[first.operationId], outcome === 'success' ? null : 'assessment unavailable')
    assert.equal(componentNodes(render()).find(node => node.props?.key === 'load-more-operations').props.disabled, false)

    await f.actions.loadMoreOperations()
    assert.deepEqual(f.requests.map(request => request.action), [route, pageRoute])
    assert.deepEqual(plain(f.store.getSnapshot().operations), [outcome === 'success' ? updated : first, next])
    assert.equal(f.store.getSnapshot().operationsLoading, false)
    assert.equal(f.store.getSnapshot().operationsNextCursor, null)
    assert.equal(f.store.getSnapshot().operationsError, null)
    assert.equal(f.store.getSnapshot().operationsAppendError, null)
    assert.deepEqual(f.refreshes, action === 'retryOperation' && outcome === 'success' ? ['refreshList'] : [])
    assert.deepEqual(f.failures, [])
  })
}

await test('backup verification displays limited status data without treating old manifests as healthy', async () => {
  const path = 'legacy/backup'
  const verification = { path, sessionId: 'legacy', verifiedAt: '2026-12-01T00:00:00Z', status: 'limited',
    checks: { logs: { status: 'healthy' }, generated: { status: 'unverified', legacy: true }, artifacts: { status: 'unverified', legacy: true }, attachments: { status: 'unverified', legacy: true } },
    errors: [{ part: 'generated', reason: 'legacy manifest unavailable' }] }
  const f = fixture(() => ({ verification }))
  assert.deepEqual(await f.actions.verifyBackup({ path }), verification)
  assert.deepEqual(f.requests, [{ action: 'verify', body: { path } }])
  assert.equal(f.store.getSnapshot().backupVerifications[path].data.status, 'limited')
})

await test('completed operation can report an operation-record warning without becoming a failed mutation', async () => {
  const f = fixture(() => ({ backup: {}, recordingWarning: 'operation store unavailable' }))
  await f.actions.backupOne(sessionId)
  assert.deepEqual(plain(f.store.getSnapshot().operationWarning), { id: f.wireRequests[0].body.operationId, message: 'operation store unavailable' })
  assert.equal(f.store.getSnapshot().operationFailureId, null)
  assert.deepEqual(f.failures, [])
})

await test('refused restoreOne (already exists) shows its error only in the backups dialog', async () => {
  const conflict = Object.assign(new Error('session "session-x" already exists at /fixture/sessions/session-x'), { code: 'session-backup/conflict', status: 409 })
  const f = fixture(({ action }) => {
    if (action === 'restore') throw conflict
    assert.fail('no list refresh runs after a refused restore')
  })
  f.store.openDialog('backups')
  await f.actions.restoreOne({ path: 'session-x/backup', title: 'Restored' })
  assert.deepEqual(f.refreshes, [], 'nothing changed for the sidebar on conflict')
  assert.deepEqual(f.requests.map((r) => r.action), ['restore'])
  assert.deepEqual(plain(f.store.getSnapshot().backupError), { key: 'error.restoreExists', params: {} })
  assert.equal(f.store.getSnapshot().error, null, 'the conflict stays out of the global error dialog')
  assert.equal(f.store.getSnapshot().restoreBusy, false, 'restore busy state is cleared')
  assert.deepEqual(f.failures, [])
})

await test('already-exists restore conflict outside backups does not open a global error', async () => {
  const conflict = Object.assign(new Error('session "session-x" already exists at /fixture/sessions/session-x'), { code: 'session-backup/conflict', status: 409 })
  const f = fixture(() => { throw conflict })
  await f.actions.restoreOne({ path: 'session-x/backup', title: 'Restored' })
  assert.equal(f.store.getSnapshot().error, null, 'backup-specific conflict does not reach the global error dialog')
  assert.equal(f.store.getSnapshot().backupError, null, 'do not leave an off-context backup alert behind')
  assert.deepEqual(f.failures, [])
  assert.deepEqual(f.refreshes, [])
  assert.equal(f.store.getSnapshot().restoreBusy, false)
})

await test('restoreOne preserves a file-content conflict reason instead of claiming the session exists', async () => {
  const message = 'generated file target /fixture/report.txt has different content'
  const conflict = Object.assign(new Error(message), { code: 'session-backup/conflict', status: 409 })
  const f = fixture(() => { throw conflict })
  await f.actions.restoreOne({ path: 'session-x/backup', title: 'Recovered' })
  assert.deepEqual(f.failures, [{ key: 'error.requestFailed', params: { message } }])
  assert.deepEqual(f.requests, [{ action: 'restore', body: { path: 'session-x/backup' } }])
  assert.deepEqual(f.refreshes, [], 'a refused restore does not refresh or report success')
  assert.deepEqual(f.statuses, [])
})

await test('restoreOne surfaces cleanup warnings while preserving its successful placement status', async () => {
  const f = fixture(({ action }) => action === 'restore'
    ? { restored: { placement: 'ungrouped', cleanupWarning: 'cleanup marker could not be reset', title: 'Recovered' } }
    : { backups: [] })
  await f.actions.restoreOne({ path: 'session-x/backup', title: 'Original' })
  assert.deepEqual(f.statuses, [{
    key: 'status.restoredUngrouped', params: { title: 'Recovered', reason: '' },
    details: ['cleanup marker could not be reset'],
  }])
  assert.deepEqual(f.failures, [])
})

await test('backup-list refresh failure cannot turn a successful restore into a failed restore', async () => {
  const f = fixture(({ action }) => {
    if (action === 'restore') return { restored: { attached: true, backupConsumed: true, cleanupWarning: 'marker warning' } }
    throw new Error('list unavailable')
  })
  await f.actions.restoreOne({ path: 'session-x/backup', title: 'Recovered' })
  assert.deepEqual(f.failures, [])
  assert.deepEqual(f.statuses.at(-1), {
    key: 'status.restoredDone', params: { title: 'Recovered', reason: '' },
    details: ['marker warning', { key: 'status.restoreRefreshFailed', params: { message: 'list unavailable' } }],
  })
  assert.equal(f.store.getSnapshot().backupsLoading, false)
  assert.deepEqual(f.refreshes, ['refreshList'])
})

await test('restore during deletion asks to wait rather than deleting the session again', async () => {
  const f = fixture(() => { throw Object.assign(new Error('deletion in progress'), { code: 'session-backup/deleting' }) })
  await f.actions.restoreOne({ path: 'session-x/backup', title: 'Recovered' })
  assert.deepEqual(f.failures, [{ key: 'error.restoreDeleting', params: {} }])
  assert.deepEqual(f.requests.map(request => request.action), ['restore'])
})

await test('standalone backup-list refresh still reports request failures', async () => {
  const f = fixture(() => { throw new Error('list unavailable') })
  await f.actions.refreshBackups()
  assert.deepEqual(f.failures, [{ key: 'error.requestFailed', params: { message: 'list unavailable' } }])
})

await test('batch counts only confirmed backups and retains mixed warnings', async () => {
  const states = [undefined, {}, { updated: false }, { reused: false }, { updated: true, reused: true },
    { updated: false, reused: false }, { updated: true, reused: false }, { updated: false, reused: true }, { updated: false, reused: true }]
  const ids = states.map((_, i) => `session-feedback-${i}`)
  const f = fixture(({ body }) => ({ deleted: { deleted: true, backup: states[ids.indexOf(body.sessionId)],
    warnings: body.sessionId === ids[0] ? ['A stop provider failed, but the session was confirmed idle.', 'history damaged'] : [] } }))
  await f.actions.deleteMany(ids)
  assert.deepEqual(f.statuses, [{ key: 'status.deleted', params: { count: ids.length }, details: [
    { key: 'status.batchDeleteBackups', params: { created: 1, updated: 1, reused: 2 } },
    { key: 'status.stopWarning' }, { key: 'status.deleteWarning', params: { message: 'history damaged' } },
  ] }])
})

await test('partial batch failure preserves deletion counts, warnings and only the remaining selection', async () => {
  const ids = ['session-done', 'session-active', 'session-failed', 'session-unattempted']
  const f = fixture(({ action, body }) => {
    assert.equal(action, 'delete')
    if (body.sessionId === ids[0]) return { deleted: {
      deleted: true, backup: { updated: true, reused: false }, warnings: ['cache unavailable'],
    } }
    if (body.sessionId === ids[1]) throw Object.assign(new Error('running'), { code: 'workspace/session-active' })
    throw new Error('backup failed')
  })
  f.store.set({ ids })
  await f.actions.deleteMany(ids)
  assert.deepEqual(plain(f.store.getSnapshot().ids), ids.slice(1))
  assert.deepEqual(f.requests.map(request => request.body.sessionId), ids.slice(0, 3))
  assert.deepEqual(f.leaves, [ids[0]])
  assert.deepEqual(f.refreshes, ['refreshList'])
  assert.deepEqual(f.failures, [{
    key: 'error.deleteFailed', params: { message: 'backup failed' }, details: [
      { key: 'status.batchDeleteProgress', params: { deleted: 1, active: 1 } },
      { key: 'status.batchDeleteBackups', params: { created: 0, updated: 1, reused: 0 } },
      { key: 'status.deleteWarning', params: { message: 'cache unavailable' } },
    ],
  }])
})

await test('batch completion reports active skips and retains active selections without stopping work', async () => {
  const ids = ['session-done', 'session-active']
  const f = fixture(({ body }) => {
    if (body.sessionId === ids[1]) throw Object.assign(new Error('running'), { code: 'workspace/session-active' })
    return { deleted: { deleted: true } }
  })
  f.store.set({ ids })
  await f.actions.deleteMany(ids)
  assert.deepEqual(plain(f.store.getSnapshot().ids), [ids[1]])
  assert.deepEqual(f.requests, ids.map(sessionId => ({ action: 'delete', body: { sessionId } })))
  assert.deepEqual(f.statuses, [{ key: 'status.deletedWithSkipped', params: { deleted: 1, active: 1, count: 1 }, details: [
    { key: 'status.batchDeleteProgress', params: { deleted: 1, active: 1 } },
  ] }])
  assert.deepEqual(f.failures, [])
})

await test('successful batch surfaces post-delete cache warnings and clears only deleted selections', async () => {
  const f = fixture(() => ({ deleted: { warnings: ['workspace cache unavailable'] } }))
  f.store.set({ ids: ['session-done', 'session-selected-later'] })
  await f.actions.deleteMany(['session-done'])
  assert.deepEqual(plain(f.store.getSnapshot().ids), ['session-selected-later'])
  assert.deepEqual(f.statuses, [{ key: 'status.deleted', params: { count: 1 }, details: [
    { key: 'status.deleteWarning', params: { message: 'workspace cache unavailable' } },
  ] }])
})

await test('session batches ignore obsolete file-cleanup result fields without reporting file reclamation', async () => {
  const f = fixture(() => ({ deleted: { deleted: true,
    cleanup: { removed: 5, failed: [{ reason: 'legacy-generated-warning' }] },
    attachments: { removed: 2, failed: [{ reason: 'legacy-upload-warning' }] },
    cleanupSkipped: { code: 'preview-stale', reason: 'legacy-preview-warning' },
  } }))
  f.store.set({ ids: [sessionId] })
  await f.actions.deleteMany([sessionId])
  assert.deepEqual(f.requests, [{ action: 'delete', body: { sessionId } }])
  assert.deepEqual(f.statuses, [{ key: 'status.deleted', params: { count: 1 } }])
  assert.deepEqual(f.failures, [])
  assert.deepEqual(plain(f.store.getSnapshot().ids), [])
})

await test('removeOne sends the default or each supported scope without borrowing another permission', async () => {
  const backup = { path: 'session-a/backup' }
  for (const requestedScope of [undefined, null, 'invalid', 'session', 'generated', 'attachments', 'all']) {
    const f = fixture(({ action, body }) => action === 'remove' ? legacyRemoval(body.path) : { backups: [] })
    f.store.set({ backupContents: { [backup.path]: { data: scopedBackupContents } } })
    await f.actions.removeOne(backup, requestedScope)
    const deletionScope = ['session', 'generated', 'attachments', 'all'].includes(requestedScope) ? requestedScope : 'session'
    assert.deepEqual(f.requests, [
      { action: 'remove', body: { path: backup.path, deletionScope } },
      { action: 'list', body: undefined },
    ])
    assert.equal(f.store.getSnapshot().removeBusy, false)
    assert.deepEqual(f.failures, [])
  }
})

await test('failed backup removal retains its chosen scope and a narrower retry sends only that scope', async () => {
  const backup = { path: 'session-a/backup' }
  let removals = 0
  const f = fixture(({ action, body }) => {
    if (action === 'remove' && ++removals === 1) throw Object.assign(new Error('backup in use'), { status: 409 })
    return action === 'remove' ? legacyRemoval(body.path) : { backups: [] }
  })
  f.store.set({ backups: [backup], backupContents: { [backup.path]: { data: scopedBackupContents } } })
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  await f.actions.removeOne(backup, f.store.getSnapshot().removeScope)
  assert.equal(f.store.getSnapshot().removePending, backup.path)
  assert.equal(f.store.getSnapshot().removeScope, 'all')
  assert.equal(f.store.getSnapshot().removeBusy, false)
  assert.deepEqual(plain(f.store.getSnapshot().backups), [backup])
  assert.deepEqual(f.requests, [{ action: 'remove', body: { path: backup.path, deletionScope: 'all' } }])
  f.store.setRemoveScope('attachments')
  await f.actions.removeOne(backup, f.store.getSnapshot().removeScope)
  assert.deepEqual(f.requests, [
    { action: 'remove', body: { path: backup.path, deletionScope: 'all' } },
    { action: 'remove', body: { path: backup.path, deletionScope: 'attachments' } },
    { action: 'list', body: undefined },
  ])
  assert.equal(f.store.getSnapshot().removePending, null)
})

await test('backup removal locks synchronously and blocks repeated requests and scope changes while busy', async () => {
  const backup = { path: 'session-a/backup' }
  let resolveRemoval
  const pending = new Promise(resolve => { resolveRemoval = resolve })
  const f = fixture(({ action }) => action === 'remove' ? pending : { backups: [] })
  f.store.openDialog('backups')
  f.store.set({ backups: [backup], backupContents: { [backup.path]: { data: scopedBackupContents } } })
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  const removal = f.actions.removeOne(backup, 'all')
  assert.equal(f.store.getSnapshot().removeBusy, true, 'lock before the first asynchronous boundary')
  await f.actions.removeOne(backup, 'session')
  await f.actions.removeOne({ path: 'session-b/backup' }, 'attachments')
  f.store.setRemoveScope('session')
  f.store.setRemovePending(null)
  f.store.closeDialog()
  assert.equal(f.store.getSnapshot().dialog, 'backups')
  assert.equal(f.store.getSnapshot().removePending, backup.path)
  assert.equal(f.store.getSnapshot().removeScope, 'all')
  assert.deepEqual(f.requests, [{ action: 'remove', body: { path: backup.path, deletionScope: 'all' } }])
  resolveRemoval(legacyRemoval(backup.path))
  await removal
  assert.equal(f.store.getSnapshot().removeBusy, false)
  assert.equal(f.store.getSnapshot().removePending, null)
  assert.deepEqual(f.requests.map(request => request.action), ['remove', 'list'])
})

await test('batch removal preparation waits for and reuses an in-flight contents read', async () => {
  const backup = { path: 'session-in-flight/backup', title: 'Fixture' }
  let resolveContents
  const response = new Promise(resolve => { resolveContents = resolve })
  const f = fixture(({ action }) => {
    assert.equal(action, 'contents')
    return response
  })
  f.store.openDialog('backups')
  f.store.set({ backups: [backup], backupSelection: [backup.path] })
  const directRead = f.actions.loadBackupContents(backup, { force: true })
  assert.equal(f.store.getSnapshot().backupContents[backup.path].loading, true)
  const prepare = f.actions.prepareBackupRemoval()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.requests, [{ action: 'contents', body: { path: backup.path } }],
    'preparation must share the existing promise rather than issue a duplicate read')
  assert.deepEqual(f.store.getSnapshot().backupRemovalPending, null, 'confirmation stays closed until all manifests are ready')
  assert.equal(f.store.getSnapshot().backupBatchBusy?.kind, 'prepare')
  resolveContents({ contents: scopedBackupContents })
  await Promise.all([directRead, prepare])
  assert.equal(f.store.getSnapshot().backupContents[backup.path].loading, false)
  assert.equal(f.store.getSnapshot().backupContents[backup.path].data.includedCounts.attachments, 1)
  assert.deepEqual(f.store.getSnapshot().backupRemovalPending, [backup])
  assert.deepEqual(f.requests.map(request => request.action), ['contents'])
})

await test('backup removal reports actual upload reclamation, retained copies and failure reasons', async () => {
  const backup = { path: 'session-x/backup', title: 'Backup' }
  const f = fixture(({ action }) => action === 'remove' ? legacyRemoval(backup.path, { attachments: {
    removed: 4, bytes: 3072, retained: 2, deferred: 1, failed: [{ id: 'upload', reason: 'file changed' }],
  } }) : { backups: [] })
  seedBackupContents(f.store, [backup], scopedBackupContents)
  await f.actions.removeOne(backup, 'attachments')
  assert.deepEqual(f.requests, [
    { action: 'remove', body: { path: 'session-x/backup', deletionScope: 'attachments' } },
    { action: 'list', body: undefined },
  ])
  const removalStatus = plain(f.statuses[0])
  assert.match(removalStatus.operationId, /^op-[0-9a-f-]{36}$/i)
  delete removalStatus.operationId
  assert.deepEqual([removalStatus], [{ key: 'status.backupRemoved', params: {}, details: [
    { key: 'status.attachmentsCleaned', params: { count: 4, bytes: '3.0 KB' } },
    { key: 'status.attachmentsRetained', params: { count: 2 } },
    { key: 'status.attachmentsDeferred', params: { count: 1 } },
    { key: 'status.attachmentsFailed', params: { count: 1, message: 'file changed' } },
  ] }])
  assert.deepEqual(f.failures, [])
})

await test('a backup-list refresh failure preserves successful removal, reclamation and the removed row', async () => {
  const backup = { path: 'session-x/backup', title: 'Backup' }
  const remaining = { path: 'session-y/backup', title: 'Remaining' }
  const f = fixture(({ action }) => {
    if (action === 'remove') return legacyRemoval(backup.path, { attachments: { removed: 2, bytes: 128, retained: 0, deferred: 0, failed: [] } })
    throw new Error('list unavailable')
  })
  seedBackupContents(f.store, [backup])
  f.store.set({ backups: [backup, remaining], removePending: backup.path })
  await f.actions.removeOne(backup)
  assert.deepEqual(f.failures, [])
  assert.deepEqual(f.statuses.at(-1), { key: 'status.backupRemoved', params: {}, details: [
    { key: 'status.attachmentsCleaned', params: { count: 2, bytes: '128 B' } },
    { key: 'status.backupRemoveRefreshFailed', params: { message: 'list unavailable' } },
  ] })
  assert.deepEqual(plain(f.store.getSnapshot().backups), [remaining])
  assert.equal(f.store.getSnapshot().removePending, null)
  assert.equal(f.store.getSnapshot().backupsLoading, false)
})

await test('refused backup removal keeps the backup row and does not refresh the list', async () => {
  const backup = { path: 'session-x/backup', title: 'Backup' }
  const f = fixture(() => { throw Object.assign(new Error('backup in use'), { status: 409 }) })
  seedBackupContents(f.store, [backup])
  f.store.set({ backups: [backup] })
  await f.actions.removeOne(backup)
  assert.deepEqual(f.failures, [{ key: 'error.requestFailed', params: { message: 'backup in use' } }])
  assert.deepEqual(plain(f.store.getSnapshot().backups), [backup])
  assert.deepEqual(f.requests.map(request => request.action), ['remove'])
  assert.deepEqual(f.statuses, [])
})

await test('legacy backup removal responses still report success', async () => {
  const backup = { path: '/fixture/backups/sessions/session-x/backup' }
  const f = fixture(({ action }) => action === 'remove' ? legacyRemoval(backup.path) : { backups: [] })
  seedBackupContents(f.store, [backup])
  await f.actions.removeOne(backup)
  const status = plain(f.statuses[0])
  assert.match(status.operationId, /^op-[0-9a-f-]{36}$/i)
  delete status.operationId
  assert.deepEqual([status], [{ key: 'status.backupRemoved', params: {} }])
  assert.deepEqual(f.failures, [])
})

await test('backup removal feedback stays inside the backups dialog', async () => {
  const backup = { path: 'session-x/backup', title: 'Backup' }
  const succeeded = fixture(({ action }) => action === 'remove' ? legacyRemoval(backup.path) : { backups: [] })
  seedBackupContents(succeeded.store, [backup])
  succeeded.store.openDialog('backups')
  succeeded.store.set({ backups: [backup], removePending: backup.path })
  await succeeded.actions.removeOne(backup)
  assert.equal(succeeded.store.getSnapshot().backupStatus.key, 'status.backupRemoved')
  assert.equal(succeeded.store.getSnapshot().status, null, 'success is not duplicated in the shared footer')
  assert.deepEqual(succeeded.statuses, [])

  const failed = fixture(() => { throw Object.assign(new Error('backup in use'), { status: 409 }) })
  seedBackupContents(failed.store, [backup])
  failed.store.openDialog('backups')
  failed.store.set({ backups: [backup], removePending: backup.path })
  await failed.actions.removeOne(backup)
  assert.deepEqual(plain(failed.store.getSnapshot().backupError), { key: 'error.requestFailed', params: { message: 'backup in use' } })
  assert.equal(failed.store.getSnapshot().status, null, 'failure is not duplicated below the backups dialog')
  assert.equal(failed.store.getSnapshot().error, null, 'failure does not open the global error dialog')
  assert.deepEqual(failed.statuses, [])
  assert.deepEqual(failed.failures, [])
})

await test('restore locks synchronously through refresh and prevents duplicate restore, removal, closing, and dialog switches', async () => {
  const backup = { path: 'session-x/backup', title: 'Recovered' }
  let resolveRestore, rejectList
  let restoreCalls = 0
  const f = fixture(({ action }) => {
    if (action === 'restore') {
      if (++restoreCalls > 1) throw Object.assign(new Error('session "session-x" already exists at /fixture/session-x'), { code: 'session-backup/conflict' })
      return new Promise(resolve => { resolveRestore = resolve })
    }
    if (action === 'list') return new Promise((_resolve, reject) => { rejectList = reject })
    assert.fail('removal cannot race a restore')
  })
  f.store.openDialog('backups')
  f.store.set({ backups: [backup], selecting: true })
  f.store.setRemovePending(backup.path)
  const restore = f.actions.restoreOne(backup)
  assert.equal(f.store.getSnapshot().restoreBusy, true)
  assert.equal(f.store.getSnapshot().restoringPath, backup.path)
  assert.equal(f.store.getSnapshot().removePending, null)
  await f.actions.restoreOne(backup)
  await f.actions.restoreOne({ path: 'session-y/backup' })
  await f.actions.removeOne(backup, 'all')
  f.store.closeDialog()
  f.store.openDialog('confirmDelete')
  f.store.openDeleteOne('session-y', 'Y')
  f.store.exitSelecting()
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  assert.equal(f.store.getSnapshot().dialog, 'backups')
  assert.equal(f.store.getSnapshot().selecting, true)
  assert.equal(f.store.getSnapshot().removePending, null)
  assert.equal(f.store.getSnapshot().removeScope, 'session')
  assert.deepEqual(f.requests, [{ action: 'restore', body: { path: backup.path } }])
  resolveRestore({ restored: { title: 'Recovered', backupConsumed: true, attachmentFiles: { restored: 2, existing: 1, legacy: false } } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.store.getSnapshot().restoreBusy, true, 'retain the lock during list refresh')
  assert.deepEqual(plain(f.store.getSnapshot().backups), [], 'a consumed backup stays removed even if list refresh fails')
  await f.actions.restoreOne(backup)
  await f.actions.removeOne(backup)
  rejectList(new Error('list unavailable'))
  await restore
  assert.equal(f.store.getSnapshot().restoreBusy, false)
  assert.equal(f.store.getSnapshot().restoringPath, null)
  assert.equal(f.store.getSnapshot().backupError, null)
  assert.equal(f.store.getSnapshot().backupStatus.key, 'status.restoredDone')
  assert.equal(f.store.getSnapshot().backupStatus.key, 'status.restoredDone')
  assert.equal(f.store.getSnapshot().backupStatus.details.at(-1).key, 'status.restoreRefreshFailed')
  assert.equal(f.store.getSnapshot().status, null, 'backup dialog success stays out of the shared footer status')
  assert.deepEqual(f.statuses, [], 'backup dialog success is not published to the shared status channel')
  assert.deepEqual(f.requests.map(request => request.action), ['restore', 'list'])
  assert.deepEqual(f.failures, [], 'a suppressed duplicate cannot replace success with a conflict')
})

await test('restore cannot start while backup deletion owns the busy lock', async () => {
  let resolveRemove
  const backup = { path: 'session-x/backup' }
  const f = fixture(({ action }) => action === 'remove'
    ? new Promise(resolve => { resolveRemove = resolve }) : { backups: [] })
  seedBackupContents(f.store, [backup])
  const removal = f.actions.removeOne(backup)
  await f.actions.restoreOne(backup)
  assert.equal(f.store.getSnapshot().restoreBusy, false)
  assert.deepEqual(f.requests.map(request => request.action), ['remove'])
  resolveRemove(legacyRemoval(backup.path))
  await removal
  assert.equal(f.store.getSnapshot().removeBusy, false)
})

await test('restore results publish only actual numeric counts and an explicit legacy attachment warning', async () => {
  const f = fixture(({ action }) => action === 'restore' ? { restored: {
    generatedFiles: { restored: 3, existing: 0 },
    artifactFiles: { restored: 1, existing: 2 },
    attachmentFiles: { restored: 4, existing: 5, legacy: false },
  } } : { backups: [] })
  await f.actions.restoreOne({ path: 'v4/backup' })
  assert.deepEqual(plain(f.store.getSnapshot().backupStatus.details), [
    { key: 'status.restoreGenerated.restored', params: { count: 3 } },
    { key: 'status.restoreGenerated.existing', params: { count: 0 } },
    { key: 'status.restoreArtifacts.restored', params: { count: 1 } },
    { key: 'status.restoreArtifacts.existing', params: { count: 2 } },
    { key: 'status.restoreAttachments.restored', params: { count: 4 } },
    { key: 'status.restoreAttachments.existing', params: { count: 5 } },
  ])
  const legacy = fixture(({ action }) => action === 'restore' ? { restored: {
    generatedFiles: { restored: 2 }, artifactFiles: { existing: null },
    attachmentFiles: { restored: '0', existing: -1, legacy: true },
  } } : { backups: [] })
  await legacy.actions.restoreOne({ path: 'v3/backup' })
  assert.deepEqual(plain(legacy.store.getSnapshot().backupStatus.details), [
    { key: 'status.restoreGenerated.restored', params: { count: 2 } },
    { key: 'status.restoreAttachmentsLegacy', params: {} },
  ])
  const oldHost = fixture(({ action }) => action === 'restore' ? { restored: {} } : { backups: [] })
  await oldHost.actions.restoreOne({ path: 'legacy/backup' })
  assert.equal(oldHost.store.getSnapshot().backupStatus.details, undefined, 'missing payload counts never become zero')
})

await test('modal failures stay local, unlock in finally, and clear on a deliberate successful retry', async () => {
  let tries = 0
  const f = fixture(({ action }) => {
    if (action === 'restore' && ++tries === 1) throw new Error('attachment payload is missing')
    return action === 'restore' ? { restored: { title: 'Recovered' } } : { backups: [] }
  })
  f.store.openDialog('backups')
  await f.actions.restoreOne({ path: 'session-x/backup' })
  assert.deepEqual(plain(f.store.getSnapshot().backupError), { key: 'error.requestFailed', params: { message: 'attachment payload is missing' } })
  assert.equal(f.store.getSnapshot().error, null, 'do not open a second error modal above Backup')
  assert.equal(f.store.getSnapshot().backupStatus, null)
  assert.equal(f.store.getSnapshot().restoreBusy, false)
  assert.equal(f.store.getSnapshot().restoringPath, null)
  await f.actions.restoreOne({ path: 'session-x/backup' })
  assert.equal(f.store.getSnapshot().backupError, null)
  assert.equal(f.store.getSnapshot().backupStatus.key, 'status.restored')
  assert.deepEqual(f.failures, [])

  const listFailure = fixture(() => { throw new Error('list unavailable') })
  listFailure.store.openDialog('backups')
  await listFailure.actions.refreshBackups()
  assert.equal(listFailure.store.getSnapshot().backupError.params.message, 'list unavailable')
  assert.equal(listFailure.store.getSnapshot().error, null)
})

function deferredResult() {
  let resolve, reject
  const promise = new Promise((fulfill, fail) => { resolve = fulfill; reject = fail })
  return { promise, resolve, reject }
}

for (const outcome of ['success', 'failure']) for (const phase of ['newer pending', 'newer complete']) {
  await test(`a stale list ${outcome} cannot change state while the ${phase}`, async () => {
    const older = deferredResult(), newer = deferredResult()
    let lists = 0
    const f = fixture(() => (++lists === 1 ? older : newer).promise)
    const cached = { path: 'cached/backup' }, current = { path: 'current/backup' }
    const status = { key: 'status.backupRemoved', params: {} }
    f.store.openDialog('backups')
    f.store.set({ backups: [cached], status, backupStatus: status })
    const oldRefresh = f.actions.refreshBackups()
    const newRefresh = f.actions.refreshBackups()
    if (phase === 'newer complete') {
      newer.resolve({ backups: [current] })
      await newRefresh
    }
    const before = plain(f.store.getSnapshot())
    const writes = f.sets.length
    if (outcome === 'success') older.resolve({ backups: [{ path: 'obsolete/backup' }] })
    else older.reject(new Error('stale list unavailable'))
    assert.equal(await oldRefresh, null, 'an invalidated failure must not propagate to its caller')
    assert.deepEqual(plain(f.store.getSnapshot()), before)
    assert.equal(f.sets.length, writes, 'stale responses cannot update list, loading, or feedback')
    if (phase === 'newer pending') {
      assert.equal(f.store.getSnapshot().backupsLoading, true)
      newer.resolve({ backups: [current] })
      await newRefresh
    }
    assert.deepEqual(plain(f.store.getSnapshot().backups), [current])
    assert.equal(f.store.getSnapshot().backupsLoading, false)
    assert.deepEqual(plain(f.store.getSnapshot().backupStatus), status)
    assert.deepEqual(f.failures, [])
  })
}

for (const operation of ['remove', 'restore']) for (const outcome of ['success', 'failure']) {
  for (const phase of ['mutation pending', 'refresh pending', 'mutation complete']) {
    await test(`a pre-${operation} list ${outcome} is ignored with ${phase}`, async () => {
      const older = deferredResult(), mutation = deferredResult(), newer = deferredResult()
      const backup = { path: 'session-a/backup', title: 'A' }, remaining = { path: 'session-b/backup' }
      let lists = 0
      const f = fixture(({ action }) => {
        if (action === 'list') return (++lists === 1 ? older : newer).promise
        assert.equal(action, operation)
        return mutation.promise
      })
      f.store.openDialog('backups')
      f.store.set({ backups: [backup, remaining] })
      seedBackupContents(f.store, [backup])
      const oldRefresh = f.actions.refreshBackups()
      assert.equal(f.store.getSnapshot().backupsLoading, true)
      const pendingMutation = operation === 'remove' ? f.actions.removeOne(backup) : f.actions.restoreOne(backup)
      assert.equal(f.store.getSnapshot().backupsLoading, false, 'mutation start invalidates the old loading request')
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(f.requests.at(-1).action, operation, 'the mutation has started before comparing stale-list writes')
      const settleOlder = async () => {
        const before = plain(f.store.getSnapshot())
        const writes = f.sets.length
        if (outcome === 'success') older.resolve({ backups: [backup, { path: 'obsolete/backup' }] })
        else older.reject(new Error('stale list unavailable'))
        assert.equal(await oldRefresh, null)
        assert.deepEqual(plain(f.store.getSnapshot()), before)
        assert.equal(f.sets.length, writes)
      }
      if (phase === 'mutation pending') await settleOlder()
      mutation.resolve(operation === 'remove'
        ? legacyRemoval(backup.path)
        : { restored: { title: 'A', backupConsumed: true } })
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(lists, 2)
      assert.equal(f.store.getSnapshot().backupsLoading, true)
      assert.deepEqual(plain(f.store.getSnapshot().backups), [remaining])
      if (phase === 'refresh pending') await settleOlder()
      newer.resolve({ backups: [remaining] })
      await pendingMutation
      if (phase === 'mutation complete') await settleOlder()
      assert.deepEqual(plain(f.store.getSnapshot().backups), [remaining], 'the consumed or removed row never returns')
      assert.equal(f.store.getSnapshot().backupsLoading, false)
      assert.equal(f.store.getSnapshot().backupError, null)
      assert.equal(f.store.getSnapshot().error, null)
      assert.equal(f.store.getSnapshot().backupStatus.key, operation === 'remove' ? 'status.backupRemoved' : 'status.restoredDone')
      assert.equal(f.store.getSnapshot().status, null, 'backup dialog feedback is not copied to shared status')
       assert.deepEqual(f.statuses, [], 'backup dialog feedback never enters the shared status channel')
      assert.deepEqual(f.failures, [])
    })
  }
}

for (const refreshFails of [false, true]) {
  await test(`confirmed single Trash removal preserves its path and cleanup warning${refreshFails ? ' when list refresh fails' : ''}`, async () => {
    const backup = { path: '/fixture/backups/sessions/session-trash/backup', title: 'Trash fixture' }
    const trashPath = '/Users/fixture/.Trash/backup 2'
    const f = fixture(({ action, body }) => {
      if (action === 'remove') {
        assert.equal(body.path, backup.path, 'the original library path remains the request identity')
        return { removed: { path: backup.path, trashed: true, trashPath, warnings: ['post-move capture unavailable'],
          cleanup: { removed: 1, bytes: 12, retained: 0, failed: [] } } }
      }
      assert.equal(action, 'list')
      if (refreshFails) throw new Error('list unavailable')
      return { backups: [] }
    })
    f.store.openDialog('backups')
    f.store.set({ backups: [backup], removePending: backup.path, backupSelection: [backup.path] })
    seedBackupContents(f.store, [backup], scopedBackupContents)
    await f.actions.removeOne(backup, 'generated')
    const state = plain(f.store.getSnapshot())
    assert.equal(state.backupStatus.key, 'status.backupTrashed')
    assert.equal(state.backupError, null)
    assert.equal(state.removeBusy, false)
    assert.equal(state.removePending, null)
    assert.deepEqual(state.backups, [])
    assert.deepEqual(state.backupSelection, [])
    assert.ok(state.backupStatus.details.some(detail => detail.key === 'status.backupTrashPath' && detail.params.path === trashPath))
    assert.ok(state.backupStatus.details.some(detail => detail.key === 'status.artifactsCleaned' && detail.params.count === 1))
    assert.ok(state.backupStatus.details.some(detail => detail.key === 'status.backupCleanupWarning' && detail.params.message === 'post-move capture unavailable'))
    assert.equal(state.backupStatus.details.some(detail => detail.key === 'status.backupRemoveRefreshFailed'), refreshFails)
    assert.deepEqual(f.requests.map(request => request.action), ['remove', 'list'])
    assert.deepEqual(f.failures, [])
  })
}

for (const [scope, partial] of [['generated', false], ['attachments', false], ['all', true]]) {
  await test(`single ${scope} cleanup refusal keeps the backup and selection with actual ${partial ? 'partial' : 'zero'} cleanup counts`, async () => {
    const backup = { path: `/fixture/backups/sessions/retained-${scope}/backup`, title: 'Retained backup' }
    const reason = partial ? 'selected upload could not be removed' : 'selected files are still protected'
    const details = { backupRetained: true, path: backup.path, deletionScope: scope, reason,
      ...(scope !== 'attachments' ? { cleanup: { removed: partial ? 1 : 0, bytes: partial ? 12 : 0, retained: partial ? 0 : 1, failed: [],
        retainedDetails: partial ? [] : [{ path: '/fixture/shared.txt', sessionId: 'session-other', code: 'shared-reference', reason: 'another session still references this file' }] } } : {}),
      ...(scope !== 'generated' ? { attachments: { removed: 0, bytes: 0, retained: partial ? null : 1,
        failed: partial ? [{ reason: 'upload unlink failed' }] : [], deferred: partial ? 0 : 1 } } : {}),
    }
    const f = fixture(() => { throw Object.assign(new Error('Selected cleanup is incomplete'), {
      status: 409, code: 'session-backup/cleanup-incomplete', details,
    }) })
    f.store.openDialog('backups')
    f.store.set({ backups: [backup], removePending: backup.path, removeScope: scope, backupSelection: [backup.path] })
    seedBackupContents(f.store, [backup], scopedBackupContents)
    await f.actions.removeOne(backup, scope)
    const state = plain(f.store.getSnapshot())
    assert.equal(state.backupStatus, null)
    assert.equal(state.backupError.key, 'error.backupRetained')
    assert.equal(state.backupError.params.message, reason)
    assert.equal(state.removePending, backup.path)
    assert.equal(state.removeScope, scope)
    assert.equal(state.removeBusy, false)
    assert.deepEqual(state.backups, [backup])
    assert.deepEqual(state.backupSelection, [backup.path])
    assert.match(state.operationFailureId, /^op-[0-9a-f-]{36}$/i)
    const counts = state.backupError.details.filter(detail => ['status.artifactsCleaned', 'status.attachmentsCleaned'].includes(detail.key))
    assert.equal(counts.reduce((total, detail) => total + detail.params.count, 0), partial ? 1 : 0)
    assert.ok(counts.length > 0, 'confirmed zero cleanup is explicit rather than omitted')
    assert.ok(state.backupError.details.some(detail => detail.key === 'status.backupRetainedReason'))
    assert.ok(state.backupError.details.every(detail => detail.key !== 'status.backupTrashPath'))
    assert.deepEqual(f.requests, [{ action: 'remove', body: { path: backup.path, deletionScope: scope } }], 'retention never refreshes away the row or replays deletion')
    assert.deepEqual(f.failures, [], 'backup feedback stays inside the backup workflow')
    for (const locale of ['zh', 'en']) {
      const { t, dictionary } = backupComponents(f, locale)
      const message = t(state.backupError.key, state.backupError.params)
      assert.match(message, locale === 'zh' ? /会话备份仍保留.*未移入废纸篓/ : /session backup remains.*was not moved to Trash/)
      assert.ok(message.includes(reason))
      assert.equal(message.includes(dictionary['status.backupTrashed']), false)
      assert.equal(message.includes(dictionary['status.backupRemoved']), false)
    }
  })
}

for (const refreshFails of [false, true]) {
  await test(`legacy single post-Trash failure keeps the confirmed move and cleanup evidence${refreshFails ? ' without a successful refresh' : ''}`, async () => {
    const backup = { path: '/fixture/backups/sessions/legacy-post-trash/backup' }
    const trashPath = '/Users/fixture/.Trash/legacy-backup'
    const f = fixture(({ action }) => {
      if (action === 'remove') throw Object.assign(new Error('legacy follow-up failed'), { status: 500,
        details: { path: backup.path, trashed: true, trashPath, cleanup: { removed: 1, bytes: 12, retained: 0, failed: [] } } })
      assert.equal(action, 'list')
      if (refreshFails) throw new Error('list unavailable')
      return { backups: [] }
    })
    f.store.openDialog('backups')
    f.store.set({ backups: [backup], backupSelection: [backup.path], removePending: backup.path })
    seedBackupContents(f.store, [backup], scopedBackupContents)
    await f.actions.removeOne(backup, 'generated')
    const state = plain(f.store.getSnapshot())
    assert.equal(state.backupStatus.key, 'status.backupTrashed')
    assert.equal(state.backupError, null)
    assert.deepEqual(state.backups, [])
    assert.deepEqual(state.backupSelection, [])
    assert.equal(state.removePending, null)
    assert.ok(state.backupStatus.details.some(detail => detail.key === 'status.backupTrashPath' && detail.params.path === trashPath))
    assert.ok(state.backupStatus.details.some(detail => detail.key === 'status.artifactsCleaned' && detail.params.count === 1))
    assert.ok(state.backupStatus.details.some(detail => detail.key === 'dialog.backups.batchResult.followUpFailed' && detail.params.message === 'legacy follow-up failed'))
    assert.equal(state.backupStatus.details.some(detail => detail.key === 'status.backupRemoveRefreshFailed'), refreshFails)
    assert.deepEqual(f.requests.map(request => request.action), ['remove', 'list'])
  })
}

await test('single removal never reports success for a missing or invalid acknowledgment', async () => {
  const backup = { path: '/fixture/backups/sessions/session-invalid/backup' }
  for (const payload of [undefined, null, {}, { removed: {} }, { removed: { path: '/wrong/backup' } },
    { removed: { path: backup.path, backupRetained: true } },
    { removed: { path: backup.path, trashed: true } }, { removed: { path: backup.path, trashed: true, trashPath: '.Trash/relative' } },
    ...[false, null, 'true'].map(trashed => ({ removed: { path: backup.path, trashed, trashPath: '/Users/fixture/.Trash/backup' } }))]) {
    const f = fixture(() => payload)
    f.store.openDialog('backups')
    f.store.set({ backups: [backup], removePending: backup.path, backupSelection: [backup.path] })
    seedBackupContents(f.store, [backup])
    await f.actions.removeOne(backup)
    const state = plain(f.store.getSnapshot())
    assert.equal(state.backupStatus, null)
    assert.equal(state.backupError.key, 'error.backupRemoveUnconfirmed')
    assert.match(state.operationFailureId, /^op-[0-9a-f-]{36}$/i)
    assert.equal(state.removePending, backup.path)
    assert.deepEqual(state.backups, [backup])
    assert.deepEqual(state.backupSelection, [backup.path])
    assert.equal(state.removeBusy, false)
    assert.deepEqual(f.requests.map(request => request.action), ['remove'], 'invalid acknowledgment does not trigger another mutation or an optimistic list refresh')
  }
})

await test('a lost single Trash acknowledgment is unconfirmed and is never replayed', async () => {
  const backup = { path: '/fixture/backups/sessions/session-lost/backup' }
  const f = fixture(() => { throw new TypeError('connection lost after sending request') })
  f.store.openDialog('backups')
  f.store.set({ backups: [backup], removePending: backup.path })
  seedBackupContents(f.store, [backup])
  await f.actions.removeOne(backup)
  const state = plain(f.store.getSnapshot())
  assert.equal(state.backupStatus, null)
  assert.equal(state.backupError.key, 'error.backupRemoveUnconfirmed')
  assert.match(state.operationFailureId, /^op-[0-9a-f-]{36}$/i)
  assert.deepEqual(state.backups, [backup])
  assert.deepEqual(f.requests.map(request => request.action), ['remove'])
})

await test('batch removal distinguishes Trash, legacy deletion, and a post-Trash failure per item', async () => {
  const backups = ['trashed', 'legacy', 'post-trash-failure', 'retained'].map(name => ({ path: `/fixture/backups/sessions/${name}/backup`, title: name }))
  const f = fixture(({ action, body }) => {
    if (action === 'remove-batch') return { items: body.items.map((request, index) => ({
      path: request.path, operationId: request.operationId, success: index < 2,
      ...(index === 0 || index === 2 ? { result: { path: request.path, trashed: true, trashPath: `/Users/fixture/.Trash/${index}`, warnings: ['follow-up warning'] } }
        : index === 1 ? { result: legacyRemoval(request.path).removed }
          : { result: { path: request.path, cleanup: { removed: 1, bytes: 8, failed: [] } } }),
      ...(index >= 2 ? { error: { code: 'fixture/follow-up', message: index === 2 ? 'post-Trash cleanup failed' : 'backup retained; Trash unavailable' } } : {}),
    })) }
    assert.equal(action, 'list')
    return { backups: [backups[3]] }
  })
  f.store.openDialog('backups')
  f.store.set({ backups, backupSelection: backups.map(backup => backup.path), backupRemovalPending: backups, removeScope: 'all' })
  seedBackupContents(f.store, backups, scopedBackupContents)
  const result = plain(await f.actions.removeSelectedBackups())
  assert.deepEqual([result.succeeded, result.failed, result.unknown], [2, 2, 0])
  assert.equal(result.items[0].removed.trashed, true)
  assert.equal(result.items[1].removed.trashed, undefined)
  assert.equal(result.items[2].success, false)
  assert.equal(result.items[2].removed.trashed, true)
  assert.equal(result.items[2].error, 'post-Trash cleanup failed')
  assert.ok(result.items[3].details.some(detail => detail.key === 'status.artifactsCleaned'))
  assert.deepEqual(f.requests.map(request => request.action), ['remove-batch', 'list'])
  assert.equal(f.store.getSnapshot().backupBatchBusy, null)
  for (const locale of ['zh', 'en']) {
    const { component, t, dictionary } = backupComponents(f, locale)
    const tree = component('BackupSelectionToolbar')({ t, actions: f.actions })
    const resultRows = componentNodes(tree).filter(node => node?.type === 'li')
    assert.equal(resultRows.length, 4)
    assert.ok(componentText(resultRows[0]).includes(dictionary['status.backupTrashed']))
    assert.ok(componentText(resultRows[1]).includes(dictionary['status.backupRemoved']))
    assert.ok(componentText(resultRows[2]).includes(dictionary['status.backupTrashed']))
    assert.ok(componentText(resultRows[2]).includes(t('dialog.backups.batchResult.followUpFailed', { message: 'post-Trash cleanup failed' })))
    assert.match(componentText(resultRows[2]), /post-Trash cleanup failed/)
    assert.match(componentText(resultRows[2]), /\/Users\/fixture\/\.Trash\/2/)
    assert.match(componentText(resultRows[3]), /backup retained; Trash unavailable/)
  }
})

await test('batch removal treats missing, malformed, and lost acknowledgments as unconfirmed', async () => {
  const backup = { path: '/fixture/backups/sessions/session-batch-invalid/backup', title: 'Unconfirmed' }
  const variations = [
    () => undefined,
    () => ({ items: [] }),
    request => ({ items: [{ ...request, success: true }] }),
    request => ({ items: [{ ...request, operationId: 'wrong', success: true, result: { path: request.path } }] }),
    ...[undefined, 'relative/path'].map(trashPath => request => ({ items: [{ ...request, success: true, result: { path: request.path, trashed: true, trashPath } }] })),
    ...[undefined, 'relative/path'].map(trashPath => request => ({ items: [{ ...request, success: false,
      error: { message: 'legacy follow-up failed' }, result: { path: request.path, trashed: true, trashPath } }] })),
    request => ({ items: [{ ...request, success: true, result: { path: request.path, backupRetained: true } }] }),
    ...[false, 'true'].map(trashed => request => ({ items: [{ ...request, success: true, result: { path: request.path, trashed, trashPath: '/Users/fixture/.Trash/backup' } }] })),
    () => { throw new TypeError('connection lost after sending batch') },
  ]
  for (const response of variations) {
    const f = fixture(({ action, body }) => action === 'remove-batch' ? response(body.items[0]) : { backups: [backup] })
    f.store.openDialog('backups')
    f.store.set({ backups: [backup], backupSelection: [backup.path], backupRemovalPending: [backup] })
    seedBackupContents(f.store, [backup])
    const result = plain(await f.actions.removeSelectedBackups())
    assert.deepEqual([result.succeeded, result.failed, result.unknown], [0, 0, 1])
    assert.equal(result.items[0].outcomeUnknown, true)
    assert.match(result.items[0].operationId, /^op-[0-9a-f-]{36}$/i)
    assert.equal(f.store.getSnapshot().backupStatus, null)
    assert.deepEqual(plain(f.store.getSnapshot().backups), [backup])
    assert.deepEqual(plain(f.store.getSnapshot().backupSelection), [backup.path])
    assert.equal(f.store.getSnapshot().backupBatchBusy, null)
    assert.deepEqual(f.requests.map(request => request.action), ['remove-batch', 'list'], 'only read-only refresh follows an uncertain batch; no replay')
  }
})

for (const locale of ['zh', 'en']) {
  await test(`${locale} single and batch confirmations say Trash and keep permanent source cleanup separate`, async () => {
    const backup = { path: '/fixture/backups/sessions/wording/backup', title: 'Wording fixture' }
    const f = fixture()
    f.store.openDialog('backups')
    f.store.set({ backups: [backup], removePending: backup.path, removeScope: 'all' })
    seedBackupContents(f.store, [backup], scopedBackupContents)
    const { component, t, dictionary } = backupComponents(f, locale)
    const calls = []
    const row = component('BackupRow')({ backup, pending: true, t, actions: { removeOne: (...args) => calls.push(args) } })
    const singleConfirm = componentNodes(row).find(node => node?.props?.key === 'removeConfirm')
    assert.equal(singleConfirm.props.disabled, false)
    assert.match(componentText(row), locale === 'zh' ? /移入废纸篓/ : /Move.*to Trash/)
    assert.match(componentText(row), /macOS/)
    assert.match(componentText(row), locale === 'zh' ? /清空废纸篓后可能无法恢复/ : /Emptying Trash may make recovery impossible/)
    singleConfirm.props.onClick()
    assert.deepEqual(calls, [[backup, 'all']])
    const scope = component('DeleteScopeOptions')({ value: 'all', onChange: () => {}, t, options: { generated: { count: 1 }, attachments: { count: 1 } } })
    assert.match(componentText(scope), locale === 'zh' ? /原位置.*永久|永久.*原位置/ : /permanent cleanup of original-location/)
    assert.match(componentText(scope), locale === 'zh' ? /原存储位置/ : /original storage locations/)
    f.store.set({ removePending: null, backupRemovalPending: [backup] })
    let batchCalls = 0
    const batch = component('BackupRemovalConfirmation')({ t, actions: { removeSelectedBackups: () => { batchCalls += 1 } } })
    const batchConfirm = componentNodes(batch).find(node => node?.props?.key === 'confirmBatchRemove')
    assert.equal(batchConfirm.props.disabled, false)
    assert.match(componentText(batch), locale === 'zh' ? /1 份备份移入废纸篓/ : /Move 1.*backups to Trash/)
    assert.ok(componentText(batch).includes(dictionary['dialog.backups.removeDescription']))
    batchConfirm.props.onClick()
    assert.equal(batchCalls, 1)
  })
}

// Exercise actual Host tracking and on-disk OperationStore receipts with a stub
// worker. Only the private temporary receipt store is written, never sessions,
// backup payloads, HTTP, or the real system Trash.
const hostSource = await readFile(new URL('../index.js', import.meta.url), 'utf8')
const trackedStart = hostSource.indexOf('  const tracked = async (kind, body, request, work) => {')
const trackedEnd = hostSource.indexOf('\n  let attachmentGuard', trackedStart)
assert.ok(trackedStart > 0 && trackedEnd > trackedStart, 'extract the actual Host tracked boundary')
const buildTracked = new Script(`(operations, paths, activeOperations, ctx, randomUUID, assertInside, relative, sep, badRequest, assertSessionId, basename, dirname, assertDeletedSession, conflict, pathExists) => {\n${hostSource.slice(trackedStart, trackedEnd)}\nreturn tracked\n}`).runInThisContext()
const checkpointSource = hostSource.match(/^async function operationCheckpoint\([^\n]*\) \{\r?\n[\s\S]*?^\}/m)?.[0]
assert.ok(checkpointSource, 'extract the actual Host committed checkpoint handler')
const operationCheckpoint = new Script(`${checkpointSource}\noperationCheckpoint`).runInThisContext()

for (const mode of ['completion', 'checkpoint']) for (const action of ['create', 'restore', 'remove', 'delete']) {
  await test(`actual Host ${mode} recording failure remains visible after successful ${action}`, async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-client-recording-'))
    try {
      const operations = new OperationStore(home)
      const complete = operations.complete.bind(operations)
      operations.complete = async (...args) => {
        if (mode === 'completion') throw Object.assign(new Error('fixture receipt write failed'), { code: 'EIO' })
        return complete(...args)
      }
      const paths = { home, backupRoot: join(home, 'session-backups'), sessionsRoot: join(home, 'sessions') }
      const tracked = buildTracked(operations, paths, new Set(), { logger: {} }, randomUUID,
        (root, path) => { assert.ok(resolve(path).startsWith(resolve(root) + sep)); return resolve(path) },
        relative, sep, message => new Error(message), value => value, basename, dirname,
        async () => {}, message => new Error(message), async () => false)
      const backup = { path: join(paths.backupRoot, 'session-fixture', 'snapshot'), title: 'Receipt fixture', sessionId: 'session-fixture' }
      let worked = 0
      const f = fixture(async ({ action: requested, body }) => {
        if (requested === 'list') return { backups: [] }
        assert.equal(requested, action)
        const request = ['create', 'delete'].includes(action) ? { sessionId: body.sessionId } : { path: body.path }
        const value = action === 'create' ? backup : action === 'restore' ? { title: backup.title, attached: true, backupConsumed: true }
          : action === 'delete' ? { deleted: true } : { path: backup.path, trashed: true, trashPath: join(home, 'fake-trash', 'snapshot') }
        const result = await tracked(action, body, request, async options => {
          worked += 1
          if (mode === 'checkpoint') await operationCheckpoint({ ...options, operation: { ...options.operation,
            checkpoint: async () => { throw Object.assign(new Error('fixture receipt write failed'), { code: 'EIO' }) },
          } }, 'fixture-committed', {}, true)
          return value
        })
        assert.match(result.recordingWarning, /fixture receipt write failed/)
        return { [{ create: 'backup', restore: 'restored', remove: 'removed', delete: 'deleted' }[action]]: result }
      })
      if (action !== 'delete') f.store.openDialog('backups')
      if (action === 'create') await f.actions.backupOne('session-fixture')
      if (action === 'restore') { f.store.set({ backups: [backup] }); await f.actions.restoreOne(backup) }
      if (action === 'remove') {
        f.store.set({ backups: [backup], removePending: backup.path })
        seedBackupContents(f.store, [backup])
        await f.actions.removeOne(backup)
      }
      if (action === 'delete') assert.equal((await f.actions.deleteOne('session-fixture')).deleted, true)
      const state = f.store.getSnapshot()
      const operationId = f.wireRequests.find(request => request.action === action).body.operationId
      assert.equal((await operations.get(operationId)).status, mode === 'completion' ? 'running' : 'completed')
      assert.equal(worked, 1, 'receipt failure cannot replay the committed business operation')
      assert.equal(state.operationFailureId, null)
      assert.equal(state.backupError, null)
      assert.deepEqual(f.failures, [])
      for (const locale of ['zh', 'en']) {
        const { component, t } = backupComponents(f, locale)
        const rendered = componentText(component(action === 'delete' ? 'OperationNotice' : 'BackupsDialog')({ open: true, t, actions: f.actions }))
        assert.ok(rendered.includes('fixture receipt write failed'))
        assert.ok(rendered.includes(operationId))
        assert.ok(rendered.includes(t('operations.recordingWarning', state.operationWarning)))
        if (action !== 'delete') assert.ok(rendered.includes(t(state.backupStatus.key, state.backupStatus.params)))
      }
    } finally {
      assert.equal(dirname(resolve(home)), resolve(tmpdir()), 'cleanup is confined to the owned temporary fixture')
      assert.ok(basename(home).startsWith('dsh-client-recording-'))
      await rm(home, { recursive: true, force: true })
    }
  })
}

console.log(`✓ ${passed} client delete-flow tests passed (actual Host tracking, OperationStore, createActions/store and component callbacks; no DOM, network, session, or Trash writes)`)
