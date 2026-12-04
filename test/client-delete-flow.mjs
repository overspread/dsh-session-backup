/**
 * Client request regressions, run with: node test/client-delete-flow.mjs
 *
 * Execute the actual createActions declaration from src/client.mjs in a Node VM.
 * Only its API/store/browser boundaries are stubbed: no rewritten action logic,
 * React/Cordis imports, network requests, or session/filesystem writes.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Script, createContext } from 'node:vm'
import { webcrypto } from 'node:crypto'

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
const script = new Script(`"use strict";\n${declaration('createActions')}\ncreateActions`, {
  filename: clientUrl.pathname,
})
const plain = value => structuredClone(value)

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
  context.backupManagerBusy = new Script(`${declaration('backupManagerBusy')}\nbackupManagerBusy`).runInContext(context)
  const store = new Script(`${declaration('createStore')}\ncreateStore()`).runInContext(context)
  for (const [method, records] of [['setStatus', statuses], ['fail', failures], ['set', sets]]) {
    const original = store[method]
    store[method] = value => { records.push(plain(value)); original(value) }
  }
  context.store = store
  for (const name of ['formatBytes', 'cleanupSettingsOf', 'cleanupSummary', 'artifactCleanupDetails', 'attachmentCleanupDetails', 'deletionFileDecision', 'deletionFileOptions', 'deletionScopeForFiles', 'deletionPreviewSummary', 'deletionActionLabel', 'backupFileOptions', 'backupDeletionScopeForFiles']) {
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

await test('delete scope choices follow detected files and preserve both independent checkboxes', async () => {
  const f = fixture()
  const render = new Script(`${declaration('DeleteScopeOptions')}\nDeleteScopeOptions`).runInContext(f.context)
  const options = { attachments: { count: 2, unknown: false }, generated: { count: 1, unknown: false } }
  const inputs = tree => (tree?.children ?? []).filter(child => child?.type === 'label').map(label => label.children[0])
  const changed = []
  const treeFor = (value, detected = options) => render({
    value, options: detected, name: 'test-delete-scope', onChange: scope => changed.push(scope), t: (key, params = {}) => `${key} ${JSON.stringify(params)}`,
  })
  let tree = treeFor('session')
  assert.equal(tree.type, 'fieldset')
  assert.deepEqual(inputs(tree).map(input => input.props.value), ['attachments', 'generated'])
  assert.deepEqual(inputs(tree).map(input => input.props.checked), [false, false])
  assert.deepEqual(inputs(tree).map(input => input.props.name), ['test-delete-scope-attachments', 'test-delete-scope-generated'])
  assert.equal(tree.children.some(child => child?.props?.className === 'dshsb-delete-base'), false)
  assert.match(JSON.stringify(tree), /deleteScope.count/)
  inputs(tree)[0].props.onChange({ target: { checked: true } })
  assert.equal(changed.at(-1), 'attachments')
  inputs(treeFor(changed.at(-1)))[1].props.onChange({ target: { checked: true } })
  assert.equal(changed.at(-1), 'all')
  inputs(treeFor(changed.at(-1)))[0].props.onChange({ target: { checked: false } })
  assert.equal(changed.at(-1), 'generated')
  inputs(treeFor(changed.at(-1)))[1].props.onChange({ target: { checked: false } })
  assert.equal(changed.at(-1), 'session')

  const empty = { count: 0, unknown: false }
  assert.equal(treeFor('session', { attachments: empty, generated: empty }), null)
  assert.deepEqual(inputs(treeFor('session', { ...options, generated: empty })).map(input => input.props.value), ['attachments'])
  assert.deepEqual(inputs(treeFor('session', { ...options, attachments: empty })).map(input => input.props.value), ['generated'])
  const uncertain = { attachments: { count: 0, unknown: true }, generated: empty }
  const unknownTree = treeFor('session', uncertain)
  const unknownInput = inputs(unknownTree)[0]
  assert.equal(unknownInput.props.disabled, true, 'unknown categories cannot be newly selected')
  assert.match(JSON.stringify(unknownTree), /deleteScope.unknown/)
  const beforeUnknownClick = changed.length
  unknownInput.props.onChange({ target: { checked: true } })
  assert.equal(changed.length, beforeUnknownClick, 'stale or synthetic events cannot select an unknown category')
  const selectedUnknown = inputs(treeFor('attachments', uncertain))[0]
  assert.equal(selectedUnknown.props.checked, true)
  assert.equal(selectedUnknown.props.disabled, false, 'a previous selection can still be cancelled')
  selectedUnknown.props.onChange({ target: { checked: false } })
  assert.equal(changed.at(-1), 'session')
  const backup = render({ value: 'session', localePrefix: 'backupDeleteScope', onChange() {}, t: key => key })
  assert.deepEqual(inputs(backup).map(input => input.props.value), ['attachments', 'generated'], 'backup deletion retains its existing independent choices')
})

await test('file options aggregate current sources while missing, backup-only and failed reads stay distinct', async () => {
  const f = fixture()
  const group = (files, errors = []) => ({ loading: false, error: null, data: {
    sessionId, files, errors, backups: [], token: 'token', expiresAt: Date.now() + 60_000,
  } })
  const state = { deletionPreviews: {
    [sessionId]: group([
      { source: 'attachments', id: 'upload', disposition: 'retained' },
      { source: 'generated', id: 'created', disposition: 'candidate' },
      { source: 'artifacts', id: 'registered', disposition: 'candidate' },
      { source: 'delivered', id: 'presented', disposition: 'retained' },
      { source: 'attachments', id: 'gone', disposition: 'missing' },
      { source: 'artifacts', id: 'backup', status: 'backup-only', disposition: 'retained' },
    ]),
    other: group([{ source: 'attachments', id: 'second', disposition: 'candidate' }]),
  } }
  const options = f.context.deletionFileOptions
  const scope = f.context.deletionScopeForFiles
  assert.deepEqual(plain(options(state, [sessionId, 'other'])), {
    attachments: { count: 2, unknown: false }, generated: { count: 3, unknown: false },
  })
  for (const status of ['missing', 'backup-only']) {
    state.deletionPreviews[sessionId] = group([{ source: 'artifacts', id: 'unverified', status, disposition: 'unknown' }])
    const uncertain = options(state, [sessionId])
    assert.deepEqual(plain(uncertain.generated), { count: 1, unknown: true }, 'unknown disposition overrides a stale missing or backup-only status')
    assert.equal(f.context.deletionFileDecision(state.deletionPreviews[sessionId].data.files[0], 'generated'), 'unknown')
    assert.equal(f.context.deletionPreviewSummary(state, [sessionId], 'generated').blocked, true)
  }
  state.deletionPreviews[sessionId] = group([])
  assert.equal(scope('all', options(state, [sessionId, 'other'])), 'attachments')
  assert.equal(scope('generated', options(state, [sessionId, 'other'])), 'session')
  state.deletionPreviews[sessionId] = group([], [{ source: 'generated', reason: 'unreadable' }])
  const partial = options(state, [sessionId])
  assert.equal(partial.attachments.unknown, false)
  assert.equal(partial.generated.unknown, true)
  assert.equal(scope('generated', partial), 'generated', 'unknown categories are never silently dropped from authorization')
  for (const entry of [undefined, { loading: true }, { error: 'failed' }, { ...group([]), data: { ...group([]).data, expiresAt: Date.now() - 1 } }]) {
    state.deletionPreviews[sessionId] = entry
    assert.deepEqual(plain(options(state, [sessionId])), {
      attachments: { count: 0, unknown: true }, generated: { count: 0, unknown: true },
    })
  }
})

await test('deletion preview summary blocks only unknown or failed selected sources and separates missing', async () => {
  const f = fixture()
  const group = (files, errors = []) => ({ loading: false, error: null, data: {
    sessionId, title: 'Fixture', files, errors, backups: [], token: 'preview-token', expiresAt: Date.now() + 60_000,
  } })
  const file = (source, disposition) => ({ source, id: `${source}-${disposition}`, name: `${source}.txt`, disposition })
  const state = { deletionPreviews: {
    [sessionId]: group([
      file('attachments', 'candidate'), file('artifacts', 'retained'), file('generated', 'missing'),
    ]),
  } }
  const summary = f.context.deletionPreviewSummary
  assert.deepEqual(plain(summary(state, [sessionId], 'all')), {
    count: 3, candidates: 1, retained: 1, missing: 1, unknown: 0, ready: true, blocked: false,
  }, 'missing rows are counted as missing, not retained')

  state.deletionPreviews[sessionId] = group([file('artifacts', 'unknown'), file('attachments', 'candidate')])
  const unselectedUnknown = summary(state, [sessionId], 'attachments')
  assert.equal(unselectedUnknown.ready, true)
  assert.equal(unselectedUnknown.blocked, false, 'unknown generated content does not block an attachments-only action')
  assert.equal(unselectedUnknown.unknown, 1, 'unknown is still represented in the impact summary')
  assert.equal(f.context.deletionFileDecision(state.deletionPreviews[sessionId].data.files[0], 'attachments'), 'unknown')

  state.deletionPreviews[sessionId] = group([file('artifacts', 'unknown')])
  assert.equal(summary(state, [sessionId], 'generated').blocked, true, 'unknown selected files prevent broad deletion')
  state.deletionPreviews[sessionId] = group([], [{ source: 'attachments', reason: 'upload ledger unavailable' }])
  assert.equal(summary(state, [sessionId], 'attachments').blocked, true, 'selected-source inventory errors prevent broad deletion')
  assert.equal(summary(state, [sessionId], 'generated').blocked, false, 'errors from unselected source categories do not block')
  assert.equal(summary({ deletionPreviews: {} }, [sessionId], 'session').blocked, false, 'session-only remains allowed before preview')
  assert.equal(summary({ deletionPreviews: {} }, [sessionId], 'all').blocked, true, 'broad cleanup waits for the preview')
})

await test('deletion preview reads are cached, explicit retries force a fresh request, and failures can recover', async () => {
  let serial = 0
  const group = (id, token) => ({ sessionId: id, title: id, files: [], errors: [], backups: [], token, expiresAt: Date.now() + 60_000 })
  const f = fixture(({ action, body }) => {
    assert.equal(action, 'delete-preview')
    serial += 1
    return { preview: { groups: body.sessionIds.map(id => group(id, `token-${serial}-${id}`)), errors: [] } }
  })
  await f.actions.loadDeletionPreview([sessionId, 'session-preview-b', sessionId])
  assert.deepEqual(f.requests, [{ action: 'delete-preview', body: { sessionIds: [sessionId, 'session-preview-b'] } }])
  assert.equal(f.store.getSnapshot().deletionPreviews[sessionId].data.token, `token-1-${sessionId}`)
  assert.equal(f.store.getSnapshot().deletionPreviews['session-preview-b'].loading, false)
  await f.actions.loadDeletionPreview([sessionId, 'session-preview-b'])
  assert.equal(f.requests.length, 1, 'valid cached previews do not issue another read')
  await f.actions.loadDeletionPreview([sessionId], { force: true })
  assert.deepEqual(f.requests.at(-1), { action: 'delete-preview', body: { sessionIds: [sessionId] } })
  assert.equal(f.store.getSnapshot().deletionPreviews[sessionId].data.token, `token-2-${sessionId}`)

  let attempts = 0
  const retry = fixture(() => {
    if (++attempts === 1) throw new Error('preview unavailable')
    return { preview: { groups: [group(sessionId, 'recovered-token')], errors: [] } }
  })
  await retry.actions.loadDeletionPreview([sessionId])
  assert.deepEqual(plain(retry.store.getSnapshot().deletionPreviews[sessionId]), {
    loading: false, data: null, error: 'preview unavailable',
  })
  await retry.actions.loadDeletionPreview([sessionId])
  assert.equal(retry.store.getSnapshot().deletionPreviews[sessionId].data.token, 'recovered-token')
  assert.equal(retry.store.getSnapshot().deletionPreviews[sessionId].error, null)
  assert.deepEqual(retry.requests.map(request => request.action), ['delete-preview', 'delete-preview'])
})

await test('a stale deletion-preview response cannot replace a newer request for the same session', async () => {
  const pending = []
  const group = token => ({ sessionId, title: 'Fixture', files: [], errors: [], backups: [], token, expiresAt: Date.now() + 60_000 })
  const f = fixture(() => new Promise(resolve => pending.push(resolve)))
  const oldRequest = f.actions.loadDeletionPreview([sessionId])
  f.store.openDeleteOne(sessionId, 'Reopened')
  const newRequest = f.actions.loadDeletionPreview([sessionId])
  pending[1]({ preview: { groups: [group('new-token')], errors: [] } })
  await newRequest
  pending[0]({ preview: { groups: [group('old-token')], errors: [] } })
  await oldRequest
  assert.equal(f.store.getSnapshot().deletionPreviews[sessionId].data.token, 'new-token')
})

await test('single and batch delete actions forward per-session preview tokens only when supplied', async () => {
  const f = fixture()
  await f.actions.deleteOne(sessionId, { deletionScope: 'all', previewToken: 'single-preview-token' })
  await f.actions.deleteOne('session-without-token', { deletionScope: 'generated', previewToken: '' })
  const ids = ['session-token-a', 'session-token-b']
  await f.actions.deleteMany(ids, 'attachments', { previewTokens: { [ids[0]]: 'batch-token-a', [ids[1]]: 'batch-token-b' } })
  assert.deepEqual(f.requests, [
    { action: 'delete', body: { sessionId, deletionScope: 'all', previewToken: 'single-preview-token' } },
    { action: 'delete', body: { sessionId: 'session-without-token', deletionScope: 'generated' } },
    { action: 'delete', body: { sessionId: ids[0], deletionScope: 'attachments', previewToken: 'batch-token-a' } },
    { action: 'delete', body: { sessionId: ids[1], deletionScope: 'attachments', previewToken: 'batch-token-b' } },
  ])
})
await test('actual cleanup summaries classify missing separately from retained and failed files', async () => {
  const f = fixture()
  const result = { removed: 1, bytes: 12, retained: 2, missing: 3, failed: [] }
  assert.deepEqual(plain(f.context.cleanupSummary([result])), {
    removed: 1, bytes: 12, retained: 2, missing: 3, deferred: 0, restartRequired: 0, failed: [],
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
await test('single and batch dialog scopes default narrowly and reset on new opening/session', async () => {
  const f = fixture()
  assert.equal(f.store.getSnapshot().deleteReq, null)
  f.store.openDeleteOne(sessionId, 'First session')
  assert.equal(f.store.getSnapshot().deleteReq.deletionScope, 'session')
  f.store.setDeleteScope('generated')
  const activity = [{ kind: 'agent', items: [{ id: 'fixture-run', label: 'Fixture run' }] }]
  f.store.setDeleteActivity(activity)
  assert.equal(f.store.getSnapshot().deleteReq.deletionScope, 'generated', 'activity upgrade retains the selected scope')
  assert.deepEqual(plain(f.store.getSnapshot().deleteReq.activity), activity)
  f.store.closeDeleteOne()
  f.store.openDeleteOne('session-second', 'Second session')
  assert.equal(f.store.getSnapshot().deleteReq.deletionScope, 'session', 'a new session starts at the narrow default')
  f.store.setDeleteScope('all')
  f.store.openDeleteOne(sessionId, 'Reopened session')
  assert.equal(f.store.getSnapshot().deleteReq.deletionScope, 'session', 'reopening resets the previous session choice')
  f.store.setDeleteScope('not-a-scope')
  assert.equal(f.store.getSnapshot().deleteReq.deletionScope, 'session', 'invalid values are ignored')

  f.store.openDialog('confirmDelete')
  assert.equal(f.store.getSnapshot().batchDeleteScope, 'session')
  f.store.setBatchDeleteScope('all')
  assert.equal(f.store.getSnapshot().batchDeleteScope, 'all')
  f.store.closeDialog()
  f.store.openDialog('confirmDelete')
  assert.equal(f.store.getSnapshot().batchDeleteScope, 'session', 'a new batch dialog starts at the narrow default')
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
    { action: 'delete', body: { sessionId, deletionScope: 'session' } },
  ])
  assert.equal(result, deleted, 'return the Host delete result')
  assert.deepEqual(f.statuses, [{ key: 'status.backupCreated', params: { count: 1 } }])
  assert.deepEqual(f.failures, [])
})

await test('deleteOne alone sends exactly one delete and no create', async () => {
  const f = fixture()
  assert.deepEqual(plain(await f.actions.deleteOne(sessionId)), { deleted: true })
  assert.deepEqual(f.requests, [{ action: 'delete', body: { sessionId, deletionScope: 'session' } }])
  assert.deepEqual(f.statuses, [])
  assert.deepEqual(f.failures, [])
})

for (const manualBackup of [false, true]) for (const deletionScope of ['generated', 'attachments']) {
  await test(`busy refusal then stopActivity retry keeps ${deletionScope} and sends only delete again${manualBackup ? ' after manual backup' : ''}`, async () => {
    const activity = [{ kind: 'agent', items: [{ id: 'fixture-run', label: 'Fixture run' }] }]
    const busy = Object.assign(new Error('Session has active work'), {
      code: 'workspace/session-active',
      status: 409,
      details: { activity },
    })
    let deleteCalls = 0
    const f = fixture(({ action }) => {
      if (action === 'create') return { backup: { reused: true } }
      assert.equal(action, 'delete')
      if (++deleteCalls === 1) throw busy
      return { deleted: { deleted: true } }
    })
    f.store.openDeleteOne(sessionId, 'Fixture session')
    f.store.setDeleteScope(deletionScope)
    if (manualBackup) await f.actions.backupOne(sessionId)
    await assert.rejects(f.actions.deleteOne(sessionId, {
      deletionScope: f.store.getSnapshot().deleteReq.deletionScope,
    }), error => {
      assert.equal(error, busy, 'preserve the Host busy error for dialog upgrade')
      assert.deepEqual(error.details.activity, activity)
      return true
    })
    f.store.setDeleteActivity(activity)
    const retryRequest = f.store.getSnapshot().deleteReq
    assert.equal(retryRequest.deletionScope, deletionScope, 'activity upgrade preserves the selected scope')
    const beforeRetry = [
      ...(manualBackup ? [{ action: 'create', body: { sessionId } }] : []),
      { action: 'delete', body: { sessionId, deletionScope } },
    ]
    assert.deepEqual(f.requests, beforeRetry, 'busy refusal must not create a backup')
    assert.deepEqual(plain(await f.actions.deleteOne(sessionId, {
      deletionScope: retryRequest.deletionScope, stopActivity: true,
    })), { deleted: true })
    assert.deepEqual(f.requests, [
      ...beforeRetry,
      { action: 'delete', body: { sessionId, deletionScope, stopActivity: true } },
    ], 'retry forwards the same scope and stopActivity without another create request')
    assert.equal(deleteCalls, 2)
    assert.deepEqual(f.failures, [], 'busy errors propagate rather than becoming backup failures')
    assert.deepEqual(f.statuses, manualBackup
      ? [{ key: 'status.backupOneReused', params: { count: 1 } }]
      : [])
  })
}

await test('deleteOne forwards each supported scope and normalizes unsupported values to session', async () => {
  for (const deletionScope of ['session', 'generated', 'attachments', 'all']) {
    const f = fixture()
    await f.actions.deleteOne(sessionId, { deletionScope })
    assert.deepEqual(f.requests, [{ action: 'delete', body: { sessionId, deletionScope } }])
  }
  for (const deletionScope of [undefined, null, 'invalid']) {
    const f = fixture()
    await f.actions.deleteOne(sessionId, { deletionScope })
    assert.deepEqual(f.requests, [{ action: 'delete', body: { sessionId, deletionScope: 'session' } }])
  }
})

await test('deleteMany forwards one selected scope to every individual request', async () => {
  const ids = ['session-batch-a', 'session-batch-b', 'session-batch-c']
  for (const deletionScope of ['session', 'generated', 'attachments', 'all']) {
    const f = fixture()
    await f.actions.deleteMany(ids, deletionScope)
    assert.deepEqual(f.requests, ids.map(sessionId => ({
      action: 'delete', body: { sessionId, deletionScope },
    })))
    assert.deepEqual(f.leaves, ids)
    assert.deepEqual(f.refreshes, ids.map(() => 'refreshList'))
  }

  const defaults = fixture()
  await defaults.actions.deleteMany(ids)
  assert.deepEqual(defaults.requests, ids.map(sessionId => ({
    action: 'delete', body: { sessionId, deletionScope: 'session' },
  })))
})

await test('stopActivity is sent only for the boolean true and does not leak other options', async () => {
  for (const value of [true, false, undefined, null, 'true', 1]) {
    const f = fixture()
    await f.actions.deleteOne(sessionId, { stopActivity: value, unrelated: 'do not send' })
    assert.deepEqual(f.requests, [{
      action: 'delete',
      body: value === true
        ? { sessionId, deletionScope: 'session', stopActivity: true }
        : { sessionId, deletionScope: 'session' },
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

await test('manual backup results follow the current backups-dialog context', async () => {
  let resolveCreate
  const succeeded = fixture(() => new Promise(resolve => { resolveCreate = resolve }))
  const pendingBackup = succeeded.actions.backupOne(sessionId)
  succeeded.store.openDialog('backups')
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
  failed.store.openDialog('backups')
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
  assert.equal(f.wireRequests[0].body.keepBackup, false, 'the default explicitly preserves historical consume behavior')
})

await test('restore can explicitly retain the source backup', async () => {
  const f = fixture(({ action }) => action === 'restore'
    ? { restored: { attached: true, placement: 'workspace', backupConsumed: false, pinned: true } } : { backups: [] })
  await f.actions.restoreOne({ path: 'session-x/backup' }, { keepBackup: true })
  assert.deepEqual(f.wireRequests[0].body, { path: 'session-x/backup', keepBackup: true, operationId: f.wireRequests[0].body.operationId })
  assert.match(f.wireRequests[0].body.operationId, /^op-[0-9a-f-]{36}$/i)
})

await test('backup, delete, restore, and backup removal requests each carry a secure operation ID', async () => {
  const f = fixture(({ action }) => action === 'restore' ? { restored: {} }
    : action === 'remove' ? { removed: { removed: true } }
      : action === 'create' ? { backup: {} }
        : action === 'delete' ? { deleted: { deleted: true } } : { backups: [] })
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
})

await test('operation history checks and limited retries use dedicated routes and preserve the returned assessment', async () => {
  const operation = { operationId: 'operation-a', kind: 'delete', sessionId, stage: 'delete-log-removed', status: 'failed', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:01:00Z' }
  const assessment = { status: 'completed', summary: 'Log deletion confirmed', canRetryCaches: true, canRetryAttachment: false, canRecoverBackup: false }
  const f = fixture(({ action }) => action === 'operations' ? { operations: [operation], errors: [] }
    : action === 'operation-check' ? { operation, assessment }
      : action === 'operation-retry' ? { operation: { ...operation, stage: 'delete-caches-complete' }, assessment: { ...assessment, canRetryCaches: false } }
        : { backups: [] })
  await f.actions.refreshOperations()
  assert.deepEqual(f.requests[0], { action: 'operations', body: undefined })
  assert.deepEqual(f.store.getSnapshot().operations, [operation])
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
  assert.deepEqual(f.requests, [{ action: 'restore', body: { path: 'session-x/backup', keepBackup: false } }])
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

await test('partial batch failure preserves deletion counts, warnings and only the remaining selection', async () => {
  const ids = ['session-done', 'session-active', 'session-failed', 'session-unattempted']
  const f = fixture(({ action, body }) => {
    assert.equal(action, 'delete')
    if (body.sessionId === ids[0]) return { deleted: {
      deleted: true, cleanup: { removed: 2, failed: [{ reason: 'object changed' }] }, warnings: ['cache unavailable'],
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
      { key: 'status.batchDeleteProgress', params: { deleted: 1, active: 1, pending: 1, files: 2 } },
      { key: 'status.deleteWarning', params: { message: 'cache unavailable' } },
      { key: 'status.artifactsCleaned', params: { count: 2, bytes: '0 B' } },
      { key: 'status.artifactsFailed', params: { count: 1, message: 'object changed' } },
    ],
  }])
})

await test('partial batch preview-stale stops the loop, preserves progress, and invalidates only unattempted previews', async () => {
  const ids = ['session-batch-done', 'session-batch-stale', 'session-batch-tail']
  const preview = id => ({ loading: false, error: null, data: {
    sessionId: id, title: id, files: [], errors: [], backups: [], token: `preview-${id}`, expiresAt: Date.now() + 60_000,
  } })
  const f = fixture(({ body }) => {
    if (body.sessionId === ids[0]) return { deleted: {
      deleted: true, cleanup: { removed: 2, bytes: 11, retained: 1, failed: [] },
    } }
    if (body.sessionId === ids[1]) throw Object.assign(new Error('stale preview token'), { code: 'session-backup/preview-stale' })
    throw new Error('tail session must not be attempted')
  })
  f.store.set({ ids, deletionPreviews: Object.fromEntries(ids.map(id => [id, preview(id)])) })
  await f.actions.deleteMany(ids, 'generated', { previewTokens: Object.fromEntries(ids.map(id => [id, `preview-${id}`])) })

  assert.deepEqual(f.requests, [
    { action: 'delete', body: { sessionId: ids[0], deletionScope: 'generated', previewToken: `preview-${ids[0]}` } },
    { action: 'delete', body: { sessionId: ids[1], deletionScope: 'generated', previewToken: `preview-${ids[1]}` } },
  ], 'the failed item stops the batch before the tail and completed items are not replayed')
  const snapshot = f.store.getSnapshot()
  assert.deepEqual(plain(snapshot.ids), ids.slice(1), 'the completed session stays removed from selection')
  assert.equal(snapshot.deletionPreviews[ids[0]].data.token, `preview-${ids[0]}`, 'completed preview is not invalidated')
  for (const id of ids.slice(1)) assert.deepEqual(plain(snapshot.deletionPreviews[id]), {
    loading: false, data: null, error: 'stale preview token', errorKey: 'deleteImpact.changed',
  })
  assert.deepEqual(f.failures, [{
    key: 'deleteImpact.batchChanged', params: { message: 'stale preview token' }, details: [
      { key: 'status.batchDeleteProgress', params: { deleted: 1, active: 0, pending: 0, files: 2 } },
      { key: 'status.artifactsCleaned', params: { count: 2, bytes: '11 B' } },
      { key: 'status.artifactsRetained', params: { count: 1 } },
    ],
  }], 'partial work is reported with its actual progress, not as a total failure')
  assert.equal(snapshot.error.key, 'deleteImpact.batchChanged')
})
await test('batch completion displays both active skips and pending cleanup and retains active selections', async () => {
  const ids = ['session-done', 'session-active']
  const f = fixture(({ body }) => {
    if (body.sessionId === ids[1]) throw Object.assign(new Error('running'), { code: 'workspace/session-active' })
    return { deleted: { cleanup: { removed: 1, failed: [{ reason: 'file changed' }] } } }
  })
  f.store.set({ ids })
  await f.actions.deleteMany(ids)
  assert.deepEqual(plain(f.store.getSnapshot().ids), [ids[1]])
  assert.deepEqual(f.statuses, [{ key: 'status.deletedCleanupPending', details: [
    { key: 'status.batchDeleteProgress', params: { deleted: 1, active: 1, pending: 1, files: 1 } },
    { key: 'status.artifactsCleaned', params: { count: 1, bytes: '0 B' } },
    { key: 'status.artifactsFailed', params: { count: 1, message: 'file changed' } },
  ] }])
  assert.deepEqual(f.failures, [])
})

await test('successful batch surfaces post-delete cache warnings and clears only deleted selections', async () => {
  const f = fixture(() => ({ deleted: { warnings: ['workspace cache unavailable'] } }))
  f.store.set({ ids: ['session-done', 'session-selected-later'] })
  await f.actions.deleteMany(['session-done'])
  assert.deepEqual(plain(f.store.getSnapshot().ids), ['session-selected-later'])
  assert.deepEqual(f.statuses, [{ key: 'status.deleted', params: { count: 1, files: 0 }, details: [
    { key: 'status.deleteWarning', params: { message: 'workspace cache unavailable' } },
  ] }])
})

await test('batch deletion aggregates uploaded object counts and retains references without a failure status', async () => {
  const ids = ['session-a', 'session-b']
  const f = fixture(({ body }) => ({ deleted: {
    cleanup: { removed: 1, failed: [] }, attachments: body.sessionId === ids[0]
      ? { removed: 2, bytes: 1024, retained: 2, deferred: 1, failed: [] }
      : { removed: 1, bytes: 1024, retained: 1, deferred: 0, failed: [] },
  } }))
  f.store.set({ ids })
  await f.actions.deleteMany(ids)
  assert.deepEqual(f.statuses, [{ key: 'status.deletedManyCleaned', params: { count: 2, files: 5 }, details: [
    { key: 'status.artifactsCleaned', params: { count: 2, bytes: '0 B' } },
    { key: 'status.attachmentsCleaned', params: { count: 3, bytes: '2.0 KB' } },
    { key: 'status.attachmentsRetained', params: { count: 3 } },
    { key: 'status.attachmentsDeferred', params: { count: 1 } },
  ] }])
  assert.deepEqual(f.failures, [])
  assert.deepEqual(plain(f.store.getSnapshot().ids), [])
})

await test('batch attachment failures preserve actual counts and warnings when a later delete fails', async () => {
  const ids = ['session-a', 'session-failed']
  const f = fixture(({ body }) => {
    if (body.sessionId === ids[1]) throw new Error('backup failed')
    return { deleted: { attachments: {
      removed: 2, bytes: 50, retained: 1, deferred: 0, failed: [{ id: 'upload', reason: 'upload changed' }],
    } } }
  })
  f.store.set({ ids })
  await f.actions.deleteMany(ids)
  assert.deepEqual(f.failures, [{ key: 'error.deleteFailed', params: { message: 'backup failed' }, details: [
    { key: 'status.batchDeleteProgress', params: { deleted: 1, active: 0, pending: 1, files: 2 } },
    { key: 'status.attachmentsCleaned', params: { count: 2, bytes: '50 B' } },
    { key: 'status.attachmentsRetained', params: { count: 1 } },
    { key: 'status.attachmentsFailed', params: { count: 1, message: 'upload changed' } },
  ] }])
  assert.deepEqual(plain(f.store.getSnapshot().ids), [ids[1]])
})

await test('completed batch attachment failures explicitly report cleanup pending', async () => {
  const f = fixture(() => ({ deleted: { attachments: {
    removed: 1, bytes: 30, retained: 0, deferred: 0, failed: [{ id: 'upload', code: 'invalid-candidate' }],
  } } }))
  await f.actions.deleteMany(['session-a'])
  assert.equal(f.statuses.at(-1).key, 'status.deletedCleanupPending')
  assert.deepEqual(f.statuses.at(-1).details.at(-1), {
    key: 'status.attachmentsFailed', params: { count: 1, message: 'invalid-candidate' },
  })
  assert.deepEqual(f.failures, [])
})

await test('preview-stale cleanup protection stays informational, not pending or retained', async () => {
  const id = 'session-preview-stale-result'
  const f = fixture(() => ({ deleted: {
    deleted: true,
    cleanup: { removed: 0, retained: 0, missing: 0, failed: [] },
    cleanupSkipped: { code: 'preview-stale', reason: 'source changed after preview' },
  } }))
  f.store.set({ ids: [id] })
  await f.actions.deleteMany([id], 'generated', { previewTokens: { [id]: 'stale-token' } })
  assert.deepEqual(f.requests, [{ action: 'delete', body: {
    sessionId: id, deletionScope: 'generated', previewToken: 'stale-token',
  } }])
  assert.deepEqual(f.statuses, [{ key: 'status.deleted', params: { count: 1, files: 0 }, details: [
    { key: 'status.deleteCleanupChanged', params: { sessionId: id, message: 'source changed after preview' } },
  ] }])
  assert.deepEqual(f.failures, [])
  assert.deepEqual(plain(f.store.getSnapshot().ids), [])
})
await test('removeOne sends the default or each supported scope without borrowing another permission', async () => {
  const backup = { path: 'session-a/backup' }
  for (const requestedScope of [undefined, null, 'invalid', 'session', 'generated', 'attachments', 'all']) {
    const f = fixture(({ action }) => action === 'remove' ? { removed: { removed: true } } : { backups: [] })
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
  const f = fixture(({ action }) => {
    if (action === 'remove' && ++removals === 1) throw new Error('backup in use')
    return action === 'remove' ? { removed: { removed: true } } : { backups: [] }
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
  resolveRemoval({ removed: { removed: true } })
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
  const f = fixture(({ action }) => action === 'remove' ? { removed: { attachments: {
    removed: 4, bytes: 3072, retained: 2, deferred: 1, failed: [{ id: 'upload', reason: 'file changed' }],
  } } } : { backups: [] })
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
    if (action === 'remove') return { removed: { attachments: { removed: 2, bytes: 128, retained: 0, deferred: 0, failed: [] } } }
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
  const f = fixture(() => { throw new Error('backup in use') })
  seedBackupContents(f.store, [backup])
  f.store.set({ backups: [backup] })
  await f.actions.removeOne(backup)
  assert.deepEqual(f.failures, [{ key: 'error.requestFailed', params: { message: 'backup in use' } }])
  assert.deepEqual(plain(f.store.getSnapshot().backups), [backup])
  assert.deepEqual(f.requests.map(request => request.action), ['remove'])
  assert.deepEqual(f.statuses, [])
})

await test('legacy backup removal responses still report success', async () => {
  const f = fixture(({ action }) => action === 'remove' ? {} : { backups: [] })
  seedBackupContents(f.store, [{ path: 'session-x/backup' }])
  await f.actions.removeOne({ path: 'session-x/backup' })
  const status = plain(f.statuses[0])
  assert.match(status.operationId, /^op-[0-9a-f-]{36}$/i)
  delete status.operationId
  assert.deepEqual([status], [{ key: 'status.backupRemoved', params: {} }])
  assert.deepEqual(f.failures, [])
})

await test('backup removal feedback stays inside the backups dialog', async () => {
  const backup = { path: 'session-x/backup', title: 'Backup' }
  const succeeded = fixture(({ action }) => action === 'remove' ? { removed: { removed: true } } : { backups: [] })
  seedBackupContents(succeeded.store, [backup])
  succeeded.store.openDialog('backups')
  succeeded.store.set({ backups: [backup], removePending: backup.path })
  await succeeded.actions.removeOne(backup)
  assert.equal(succeeded.store.getSnapshot().backupStatus.key, 'status.backupRemoved')
  assert.equal(succeeded.store.getSnapshot().status, null, 'success is not duplicated in the shared footer')
  assert.deepEqual(succeeded.statuses, [])

  const failed = fixture(() => { throw new Error('backup in use') })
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
  assert.deepEqual(f.requests, [{ action: 'restore', body: { path: backup.path, keepBackup: false } }])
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
  resolveRemove({ removed: { removed: true } })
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
        ? { removed: { removed: true } }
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

console.log(`✓ ${passed} client delete-flow tests passed (actual createActions/store; no network or session writes)`)
