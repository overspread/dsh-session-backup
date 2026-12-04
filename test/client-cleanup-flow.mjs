/** Exercise actual Client actions and control callbacks without a running profile. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Script, createContext } from 'node:vm'
import { webcrypto } from 'node:crypto'
import test from 'node:test'

const source = await readFile(new URL('../src/client.mjs', import.meta.url), 'utf8')
const stylesheet = source.match(/^const CSS = `([\s\S]*?)`/m)?.[1] ?? ''
function declaration(name) {
  const match = source.match(new RegExp(`^function ${name}\\([^\\n]*\\) \\{\\r?\\n[\\s\\S]*?^\\}`, 'm'))
  assert.ok(match, `Actual ${name} source must be present`)
  return match[0]
}
const plain = value => structuredClone(value)
function fixture(respond) {
  const requests = []
  const wireRequests = []
  const refreshes = []
  const clipboard = []
  const hookStates = new Map()
  let currentHooks
  let store
  const context = createContext({
    DELETION_SCOPES: ['session', 'generated', 'attachments', 'all'],
    normalizedDeletionScope: value => ['session', 'generated', 'attachments', 'all'].includes(value) ? value : 'session',
    call: async (action, body) => {
      const copied = plain(body)
      wireRequests.push({ action, body: copied })
      // Operation metadata is asserted separately from the established scope contracts.
      const domain = copied && Object.hasOwn(copied, 'operationId') ? { ...copied } : copied
      if (domain && Object.hasOwn(domain, 'operationId') && ['create', 'delete', 'restore', 'remove'].includes(action)) delete domain.operationId
      requests.push({ action, body: domain })
      return await respond(action, body)
    },
    messageOf: error => String(error?.message ?? error),
    useStore: () => store.getSnapshot(),
    useState: initial => {
      const hooks = currentHooks
      const index = hooks.cursor++
      if (!(index in hooks.values)) hooks.values[index] = initial
      return [hooks.values[index], value => {
        hooks.values[index] = typeof value === 'function' ? value(hooks.values[index]) : value
      }]
    },
    useEffect: (effect, dependencies) => {
      const hooks = currentHooks
      const index = hooks.cursor++
      const previous = hooks.values[index]
      if (!previous || dependencies.some((value, i) => value !== previous[i])) hooks.effects.push(effect)
      hooks.values[index] = dependencies
    },
    refreshList: () => refreshes.push('refreshList'),
    leaveIfCurrent: id => refreshes.push(id),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'Fragment', Modal: 'Modal', Button: 'Button', IconArchiveOutlineRegular: 'Archive', CleanupFileInventory: 'CleanupFileInventory',
    CleanupFilePath: 'CleanupFilePath', CleanupSessionFiles: 'CleanupSessionFiles', OperationHistory: 'OperationHistory',
    navigator: { clipboard: { writeText: async text => clipboard.push(text) } },
    crypto: webcrypto,
  })
  context.DeleteScopeOptions = new Script(`${declaration('DeleteScopeOptions')}\nDeleteScopeOptions`).runInContext(context)
  for (const name of ['backupManagerBusy', 'cleanupFileViewActive']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  for (const name of ['formatBytes', 'deletionFileDecision', 'deletionFileOptions', 'deletionScopeForFiles', 'deletionPreviewSummary', 'deletionActionLabel', 'backupFileOptions', 'backupDeletionScopeForFiles']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  context.DeletionImpact = new Script(`${declaration('DeletionImpact')}\nDeletionImpact`).runInContext(context)
  store = new Script(`${declaration('createStore')}\ncreateStore()`).runInContext(context)
  context.store = store
  context.BackupContents = new Script(`${declaration('BackupContents')}\nBackupContents`).runInContext(context)
  context.CleanupSettings = new Script(`${declaration('CleanupSettings')}\nCleanupSettings`).runInContext(context)
  context.BackupsDialog = new Script(`${declaration('BackupsDialog')}\nBackupsDialog`).runInContext(context)
  context.BackupHealthPanel = new Script(`${declaration('BackupHealthPanel')}\nBackupHealthPanel`).runInContext(context)
  context.OperationHistory = new Script(`${declaration('OperationHistory')}\nOperationHistory`).runInContext(context)
  context.BackupRow = new Script(`${declaration('BackupRow')}\nBackupRow`).runInContext(context)
  for (const name of ['BackupSelectionToolbar', 'BackupRemovalConfirmation']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  for (const name of ['cleanupFileKey', 'cleanupFileSelectable', 'cleanupGroupFingerprint', 'busyActivityOf', 'activityLineOf', 'formatBytes', 'formatWhen', 'cleanupSettingsOf', 'cleanupSummary', 'artifactCleanupDetails', 'attachmentCleanupDetails']) {
    context[name] = new Script(`${declaration(name)}\n${name}`).runInContext(context)
  }
  const actions = new Script(`${declaration('createActions')}\ncreateActions({})`).runInContext(context)
  const render = (name, runEffects = false) => {
    const component = new Script(`${declaration(name)}\n${name}`).runInContext(context)
    return props => {
      if (!hookStates.has(name)) hookStates.set(name, { values: [], cursor: 0, effects: [] })
      currentHooks = hookStates.get(name)
      currentHooks.cursor = 0
      currentHooks.effects = []
      const tree = component(props)
      if (runEffects) for (const effect of currentHooks.effects) effect()
      return tree
    }
  }
  return { actions, store, requests, wireRequests, refreshes, clipboard, render, state: () => plain(store.getSnapshot()), set: store.set, context }
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  return tree == null || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)]
}
function textOf(tree) {
  if (tree == null) return ''
  if (typeof tree !== 'object') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join(' ')
  return textOf(tree.children.length > 0 ? tree.children : tree.props.children)
}
const translate = (key, params = {}) => `${key} ${JSON.stringify(params)}`
const sampleBackupContents = {
  available: true,
  declared: { generated: true, artifacts: true, attachments: true },
  counts: { generated: 1, artifacts: 1, attachments: 1 },
  items: [
    { id: 'generated:1', category: 'generated', kind: 'file', names: ['report.txt'], bytes: 32, included: true },
    { id: 'artifacts:1', category: 'artifacts', kind: 'artifact', names: ['registered.txt'], bytes: 64, included: true },
    { id: 'attachments:1', category: 'attachments', kind: 'file', names: ['upload.txt'], bytes: 128, included: true },
  ],
  truncated: false,
}
function seedBackupContents(f, backups, contents = sampleBackupContents) {
  f.set({ backupContents: Object.fromEntries(backups.map(backup => [backup.path, { loading: false, data: contents, error: null }])) })
}
function withoutOperationId(value) {
  const copy = plain(value)
  if (copy && typeof copy === 'object') delete copy.operationId
  return copy
}
const flush = () => new Promise(resolve => setImmediate(resolve))
function confirmButton(dialog) {
  return nodes(dialog.props.footer).find(node => node.props.key === 'confirm')
}

function backupContentsWith(items = [], extra = {}) {
  const counts = { generated: 0, artifacts: 0, attachments: 0 }
  const includedCounts = { ...counts }
  for (const item of items) {
    counts[item.category] += 1
    if (item.included === true) includedCounts[item.category] += 1
  }
  return { available: true, declared: { generated: true, artifacts: true, attachments: true },
    counts, includedCounts, items, truncated: false, ...extra }
}

function backupItem(category, included = true, kind = 'file') {
  return { id: `${category}:1`, category, included, kind, names: [`${category}.txt`], bytes: 10 }
}

test('backup cleanup choices use included contents and distinguish empty, skipped, and unknown manifests', () => {
  const f = fixture(async () => ({}))
  const path = 'session-contents/backup'
  const options = data => plain(f.context.backupFileOptions({ backupContents: {
    [path]: { loading: false, error: null, data },
  } }, [path]))
  const empty = { attachments: { count: 0, unknown: false }, generated: { count: 0, unknown: false } }
  assert.deepEqual(options(backupContentsWith()), empty)
  assert.deepEqual(options(backupContentsWith([backupItem('generated', false), backupItem('artifacts', false)])), empty,
    'entries skipped during backup do not become optional source-cleanup candidates')
  assert.deepEqual(options(backupContentsWith([backupItem('attachments')])), {
    attachments: { count: 1, unknown: false }, generated: { count: 0, unknown: false },
  })
  assert.deepEqual(options(backupContentsWith([backupItem('artifacts'), backupItem('generated', true, 'directory')])), {
    attachments: { count: 0, unknown: false }, generated: { count: 2, unknown: false },
  }, 'registered objects and owned directories share the generated-content choice')
  const legacy = options({ available: false, declared: { generated: false, artifacts: false, attachments: false }, items: [] })
  assert.equal(legacy.attachments.unknown, true)
  assert.equal(legacy.generated.unknown, true)
  const partial = options(backupContentsWith([], { declared: { generated: true, artifacts: false, attachments: true } }))
  assert.equal(partial.generated.unknown, true)
  assert.equal(partial.attachments.unknown, false)
  for (const entry of [undefined, { loading: true }, { loading: false, error: 'cannot read manifest', data: null }]) {
    const detected = f.context.backupFileOptions({ backupContents: { [path]: entry } }, [path])
    assert.ok(Object.values(detected).every(option => option.unknown), 'unavailable content cannot be treated as an empty manifest')
  }
})

test('complete included counts survive truncated display lists, while older truncated lists remain uncertain', () => {
  const f = fixture(async () => ({}))
  const path = 'session-truncated/backup'
  const detected = contents => plain(f.context.backupFileOptions({ backupContents: { [path]: { data: contents } } }, [path]))
  const data = backupContentsWith([backupItem('generated')], { truncated: true,
    counts: { generated: 700, artifacts: 2, attachments: 4 },
    includedCounts: { generated: 699, artifacts: 2, attachments: 4 } })
  assert.deepEqual(detected(data), { attachments: { count: 4, unknown: false }, generated: { count: 701, unknown: false } })
  const older = { ...data }
  delete older.includedCounts
  const uncertain = detected(older)
  assert.equal(uncertain.attachments.unknown, true)
  assert.equal(uncertain.generated.unknown, true)
  const complete = backupContentsWith([backupItem('attachments'), backupItem('generated', false)])
  delete complete.includedCounts
  assert.deepEqual(detected(complete), { attachments: { count: 1, unknown: false }, generated: { count: 0, unknown: false } },
    'complete older API responses can still be counted from included items')
})

test('backup cleanup scope cannot retain hidden or uncertain categories from an older selection', () => {
  const f = fixture(async () => ({}))
  const normalize = f.context.backupDeletionScopeForFiles
  assert.equal(normalize('all', { attachments: { count: 0, unknown: false }, generated: { count: 2, unknown: false } }), 'generated')
  assert.equal(normalize('all', { attachments: { count: 1, unknown: true }, generated: { count: 2, unknown: false } }), 'generated')
  assert.equal(normalize('all', { attachments: { count: 0, unknown: false }, generated: { count: 0, unknown: false } }), 'session')
  assert.equal(normalize('all', { attachments: { count: 1, unknown: false }, generated: { count: 2, unknown: false } }), 'all')
})

test('single-backup confirmation hides irrelevant cleanup choices and normalizes a stale all scope on click', async () => {
  const backup = { path: 'session-empty/backup', title: 'No files' }
  const f = fixture(async action => action === 'remove' ? { removed: {} } : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupContents: { [backup.path]: { data: backupContentsWith() } } })
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  const tree = f.render('BackupRow')({ backup, pending: true, t: translate, actions: f.actions })
  const scope = nodes(tree).find(node => node.props.localePrefix === 'backupDeleteScope')
  assert.equal(scope ? scope.type(scope.props) : null, null, 'empty manifests render no optional cleanup fieldset')
  const confirm = nodes(tree).find(node => node.props.key === 'removeConfirm')
  assert.equal(confirm.props.disabled, false)
  confirm.props.onClick()
  await flush()
  assert.deepEqual(f.requests.find(request => request.action === 'remove')?.body, { path: backup.path, deletionScope: 'session' })
})

test('single-backup cleanup checkboxes match known categories and hide legacy choices', () => {
  const cases = [
    [backupContentsWith([backupItem('attachments')]), ['attachments']],
    [backupContentsWith([backupItem('artifacts')]), ['generated']],
    [backupContentsWith([backupItem('generated', false)]), []],
    [backupContentsWith([backupItem('generated')], { declared: { generated: true, artifacts: false, attachments: true } }), []],
    [{ available: false, declared: { generated: false, artifacts: false, attachments: false }, items: [] }, []],
  ]
  for (const [data, kinds] of cases) {
    const f = fixture(async () => ({}))
    const backup = { path: 'session-kinds/backup', title: 'Kinds' }
    f.store.openDialog('backups')
    f.set({ backups: [backup], backupContents: { [backup.path]: { data } } })
    f.store.setRemovePending(backup.path)
    const detected = f.context.backupFileOptions(f.state(), [backup.path])
    if (data.available === false) assert.ok(Object.values(detected).every(option => option.unknown), 'legacy manifests remain unknown in the current row state')
    const row = f.render('BackupRow')({ backup, pending: true, t: translate, actions: f.actions })
    const option = nodes(row).find(node => node.props.localePrefix === 'backupDeleteScope')
    const fieldset = option ? option.type(option.props) : null
    const checkboxes = nodes(fieldset).filter(node => node.props.type === 'checkbox')
    assert.deepEqual(checkboxes.map(node => node.props.value), kinds)
    assert.ok(checkboxes.every(node => node.props.disabled === false))
    assert.equal(nodes(row).find(node => node.props.key === 'removeConfirm').props.disabled, false,
      'a legacy manifest may still be deleted with the narrow backup-only scope')
  }
})

test('backup selection is independent, supports select-all and rejects missing paths and changes while busy', () => {
  const backups = [{ path: 'session-a/one', title: 'A' }, { path: 'session-a/two', title: 'A' }, { path: 'session-b/one', title: 'B' }]
  const f = fixture(async () => ({}))
  f.store.openDialog('backups')
  f.set({ backups, ids: ['live-session'] })
  f.store.toggleBackup(backups[0].path)
  assert.deepEqual(f.state().backupSelection, [backups[0].path])
  assert.deepEqual(f.state().ids, ['live-session'])
  f.store.toggleBackup('missing/backup')
  assert.deepEqual(f.state().backupSelection, [backups[0].path])
  f.store.toggleAllBackups()
  assert.deepEqual(new Set(f.state().backupSelection), new Set(backups.map(backup => backup.path)))
  f.store.toggleAllBackups()
  assert.deepEqual(f.state().backupSelection, [])
  const row = f.render('BackupRow')({ backup: backups[1], pending: false, t: translate, actions: f.actions })
  const checkbox = nodes(row).find(node => node.props.name === 'backupSelection')
  assert.ok(checkbox, 'each backup exposes its own accessible selection checkbox')
  checkbox.props.onChange({ target: { checked: true } })
  assert.deepEqual(f.state().backupSelection, [backups[1].path], 'different snapshots of the same session remain independently selectable')
  const toolbar = f.render('BackupSelectionToolbar')({ t: translate, actions: f.actions })
  assert.deepEqual(nodes(toolbar).filter(node => node.type === 'Button').map(node => node.props.key), ['removeSelected', 'clearSelection'])
  f.set({ backupBatchBusy: { kind: 'prepare', total: 1, done: 0 } })
  f.store.toggleBackup(backups[0].path)
  f.store.toggleAllBackups()
  f.store.clearBackupSelection()
  assert.deepEqual(f.state().backupSelection, [backups[1].path])
  const busyRow = f.render('BackupRow')({ backup: backups[1], pending: false, t: translate, actions: f.actions })
  assert.equal(nodes(busyRow).find(node => node.props.name === 'backupSelection').props.disabled, true)
})

test('backup refresh removes stale selections without selecting newly discovered snapshots', async () => {
  const old = { path: 'session-a/old' }
  const retained = { path: 'session-b/retained' }
  const fresh = { path: 'session-a/new' }
  const f = fixture(async () => ({ backups: [retained, fresh] }))
  f.set({ backups: [old, retained], backupSelection: [old.path, retained.path],
    backupContents: { [old.path]: { data: backupContentsWith() }, [retained.path]: { data: backupContentsWith() } } })
  await f.actions.refreshBackups()
  assert.deepEqual(f.state().backupSelection, [retained.path])
  assert.equal(f.state().backupContents[old.path], undefined)
})

test('refresh cancels the whole frozen deletion when any backup disappears and rejects stale confirmation callbacks', async () => {
  const [missing, retained, fresh] = ['missing', 'retained', 'fresh'].map(name => ({ path: `session-${name}/backup` }))
  const f = fixture(async action => {
    assert.equal(action, 'list', 'a cancelled confirmation must remain read-only')
    return { backups: [retained, fresh] }
  })
  f.store.openDialog('backups')
  f.set({ backups: [missing, retained], backupSelection: [missing.path, retained.path] })
  seedBackupContents(f, [missing, retained], backupContentsWith([backupItem('attachments')]))
  f.store.setBackupRemovalPending([missing, retained])
  f.store.setRemoveScope('attachments')
  const render = f.render('BackupRemovalConfirmation')
  const staleConfirm = nodes(render({ t: translate, actions: f.actions })).find(node => node.props.key === 'confirmBatchRemove')
  assert.equal(staleConfirm.props.disabled, false)
  await f.actions.refreshBackups()
  assert.equal(f.state().backupRemovalPending, null, 'refresh cannot shrink an already-confirmed deletion to its surviving subset')
  assert.equal(f.state().removeScope, 'session')
  assert.deepEqual(f.state().backupSelection, [retained.path])
  assert.ok(f.state().backupStatus || f.state().backupError, 'the user is told that the confirmation was cancelled')
  assert.equal(render({ t: translate, actions: f.actions }), null)
  staleConfirm.props.onClick()
  await f.actions.removeSelectedBackups()
  await flush()
  assert.deepEqual(f.requests.map(request => request.action), ['list'])
})

test('refresh adds newly found backups without expanding a frozen deletion', async () => {
  const [first, second, fresh] = ['first', 'second', 'fresh'].map(name => ({ path: `session-${name}/backup` }))
  let lists = 0
  const f = fixture(async action => {
    if (action === 'remove') return { removed: {} }
    assert.equal(action, 'list')
    return { backups: ++lists === 1 ? [first, second, fresh] : [fresh] }
  })
  f.store.openDialog('backups')
  f.set({ backups: [first, second], backupSelection: [first.path, second.path] })
  seedBackupContents(f, [first, second], backupContentsWith())
  f.store.setBackupRemovalPending([first, second])
  const render = f.render('BackupRemovalConfirmation')
  const confirm = nodes(render({ t: translate, actions: f.actions })).find(node => node.props.key === 'confirmBatchRemove')
  await f.actions.refreshBackups()
  assert.deepEqual(f.state().backupRemovalPending, [first, second])
  assert.deepEqual(f.state().backupSelection, [first.path, second.path])
  confirm.props.onClick()
  await flush()
  assert.deepEqual(f.requests.filter(request => request.action === 'remove').map(request => request.body), [
    { path: first.path, deletionScope: 'session' }, { path: second.path, deletionScope: 'session' },
  ])
  assert.deepEqual(f.state().backups, [fresh])
})

test('preparing a batch deletion freezes exact selected backups and cancellation cannot invoke a stale confirmation', async () => {
  const backups = [{ path: 'session-a/one' }, { path: 'session-b/two' }, { path: 'session-c/unselected' }]
  const f = fixture(async action => {
    assert.equal(action, 'contents', 'preparation is read-only')
    return { contents: backupContentsWith() }
  })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: [backups[0].path, backups[1].path] })
  await f.actions.prepareBackupRemoval()
  assert.deepEqual(f.state().backupRemovalPending, [backups[0], backups[1]])
  assert.deepEqual(f.requests.map(request => request.body.path), [backups[0].path, backups[1].path])
  const confirm = f.actions.removeSelectedBackups
  f.store.setBackupRemovalPending(null)
  await confirm()
  assert.deepEqual(f.requests.map(request => request.action), ['contents', 'contents'])
})

test('batch deletion normalizes each scope, continues failures and excludes backups added after confirmation', async () => {
  const [failed, attachments, empty, unselected, fresh] = ['failed', 'attachments', 'empty', 'unselected', 'fresh']
    .map(name => ({ path: `session-${name}/backup`, title: name }))
  const loaded = {
    [failed.path]: backupContentsWith([backupItem('generated')]),
    [attachments.path]: backupContentsWith([backupItem('attachments')]),
    [empty.path]: backupContentsWith(),
  }
  let releaseFirst
  const first = new Promise(resolve => { releaseFirst = resolve })
  const f = fixture(async (action, body) => {
    if (action === 'contents') return { contents: loaded[body.path] }
    if (action === 'remove') {
      if (body.path === failed.path) { await first; throw new Error('backup in use') }
      return { removed: {} }
    }
    assert.equal(action, 'list')
    return { backups: [failed, unselected, fresh] }
  })
  f.store.openDialog('backups')
  f.set({ backups: [failed, attachments, empty, unselected], backupSelection: [failed.path, attachments.path, empty.path] })
  await f.actions.prepareBackupRemoval()
  f.store.setRemoveScope('all')
  const pending = f.actions.removeSelectedBackups()
  assert.ok(f.state().backupBatchBusy)
  f.set({ backups: [...f.state().backups, fresh] })
  f.store.toggleBackup(fresh.path)
  f.store.setBackupRemovalPending([fresh])
  await f.actions.removeSelectedBackups()
  await f.actions.verifyBackup(unselected)
  assert.deepEqual(f.requests.filter(request => request.action === 'remove').map(request => request.body.path), [failed.path])
  releaseFirst()
  await pending
  assert.deepEqual(f.requests.filter(request => request.action === 'remove').map(request => request.body), [
    { path: failed.path, deletionScope: 'generated' },
    { path: attachments.path, deletionScope: 'attachments' },
    { path: empty.path, deletionScope: 'session' },
  ])
  assert.equal(f.requests.filter(request => request.action === 'list').length, 1)
  const operationIds = f.wireRequests.filter(request => request.action === 'remove').map(request => request.body.operationId)
  assert.equal(new Set(operationIds).size, 3, 'each removal has its own audit receipt')
  assert.ok(operationIds.every(id => /^op-[0-9a-f-]{36}$/i.test(id)))
  assert.deepEqual(f.state().backupSelection, [failed.path])
  assert.deepEqual(f.state().backups, [failed, unselected, fresh])
  assert.equal(f.state().backupRemovalPending, null)
  assert.equal(f.state().backupBatchBusy, null)
  assert.equal(f.state().backupBatchResult.total, 3)
  assert.equal(f.state().backupBatchResult.succeeded, 2)
  assert.equal(f.state().backupBatchResult.failed, 1)
  assert.match(f.state().backupBatchResult.items.find(item => item.path === failed.path).error, /backup in use/)
})

test('batch deletion waits for readable contents and never treats a read error as an empty backup', async () => {
  const backups = [{ path: 'session-ready/backup' }, { path: 'session-unreadable/backup' }]
  const f = fixture(async action => { assert.fail(`unexpected ${action} mutation`) })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path), backupContents: {
    [backups[0].path]: { data: backupContentsWith() },
    [backups[1].path]: { loading: true, data: null, error: null },
  } })
  f.store.setBackupRemovalPending(backups)
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.requests, [])
  f.set({ backupContents: { ...f.state().backupContents, [backups[1].path]: { loading: false, data: null, error: 'read failed' } } })
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.requests, [])
  assert.deepEqual(f.state().backupSelection, backups.map(backup => backup.path))
})

test('successful batch removals leave the selection immediately even when the final refresh fails', async () => {
  const backups = [{ path: 'session-a/backup' }, { path: 'session-b/backup' }]
  const f = fixture(async action => {
    if (action === 'remove') return { removed: {} }
    throw new Error('list unavailable')
  })
  f.store.openDialog('backups')
  f.set({ backups, backupSelection: backups.map(backup => backup.path), backupContents: Object.fromEntries(
    backups.map(backup => [backup.path, { data: backupContentsWith() }])) })
  f.store.setBackupRemovalPending(backups)
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.state().backups, [])
  assert.deepEqual(f.state().backupSelection, [])
  assert.equal(f.state().backupBatchResult.succeeded, 2)
  assert.equal(f.state().backupBatchResult.failed, 0)
  assert.equal(f.state().backupBatchBusy, null)
})

test('the backup dialog keeps batch progress and detailed results visible after deleting every backup', async () => {
  const backup = { path: 'session-last/backup', title: 'Last backup' }
  const f = fixture(async action => action === 'remove'
    ? { removed: { warnings: ['fixture cleanup warning'] }, recordingWarning: { message: 'fixture receipt warning' } }
    : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupSelection: [backup.path] })
  seedBackupContents(f, [backup], backupContentsWith())
  f.store.setBackupRemovalPending([backup])
  await f.actions.removeSelectedBackups()
  assert.deepEqual(f.state().backups, [])
  const render = f.render('BackupsDialog')
  const toolbar = () => {
    const dialog = render({ open: true, t: translate, actions: f.actions })
    const element = nodes(dialog.props.children).find(node => node.type === f.context.BackupSelectionToolbar)
    assert.ok(element, 'an empty backup list must still expose the latest batch feedback')
    return element.type(element.props)
  }
  const result = textOf(toolbar())
  assert.match(result, /dialog.backups.batchResult.remove/)
  assert.match(result, /fixture cleanup warning/)
  assert.match(result, /fixture receipt warning/)
  assert.match(result, /op-[0-9a-f-]{36}/i, 'the individual operation receipt remains available in its disclosure')
  f.set({ backupBatchResult: null, backupBatchBusy: { kind: 'remove', done: 1, total: 1 } })
  assert.match(textOf(toolbar()), /dialog.backups.batchProgress.remove/)
})

test('starting batch deletion invalidates an older list request even when the final refresh fails', async () => {
  const [first, second, unselected] = ['first', 'second', 'unselected'].map(name => ({ path: `session-${name}/backup` }))
  let releaseList
  const oldList = new Promise(resolve => { releaseList = resolve })
  let releaseSecond
  const secondRemoval = new Promise(resolve => { releaseSecond = resolve })
  let lists = 0
  const f = fixture(async (action, body) => {
    if (action === 'list') {
      if (++lists === 1) return await oldList
      throw new Error('final list unavailable')
    }
    assert.equal(action, 'remove')
    if (body.path === second.path) await secondRemoval
    return { removed: {} }
  })
  f.store.openDialog('backups')
  f.set({ backups: [first, second, unselected], backupSelection: [first.path, second.path] })
  seedBackupContents(f, [first, second], backupContentsWith())
  f.store.setBackupRemovalPending([first, second])
  const refreshing = f.actions.refreshBackups()
  assert.equal(f.state().backupsLoading, true)
  const removing = f.actions.removeSelectedBackups()
  await flush()
  assert.equal(f.state().backupsLoading, false, 'deletion retires the list request before changing visible rows')
  assert.deepEqual(f.state().backups, [second, unselected])
  releaseList({ backups: [first, second, unselected] })
  await refreshing
  assert.deepEqual(f.state().backups, [second, unselected], 'an old list response cannot resurrect the first successful removal')
  releaseSecond()
  await removing
  assert.deepEqual(f.state().backups, [unselected])
  assert.deepEqual(f.state().backupSelection, [])
  assert.equal(f.state().backupBatchResult.succeeded, 2)
  assert.match(f.state().backupBatchResult.refreshError, /final list unavailable/)
  assert.equal(f.state().backupBatchBusy, null)
  assert.equal(f.state().backupsLoading, false)
})

test('cleanup settings load the Host value and never guess enabled on failed reads', async () => {
  const f = fixture(async () => ({ settings: { cleanupOnDelete: false, editable: true, pending: [] } }))
  await f.actions.refreshCleanup()
  assert.deepEqual(f.requests, [{ action: 'cleanup-settings', body: undefined }])
  assert.equal(f.state().cleanupSettings.cleanupOnDelete, false)
  assert.equal(f.state().cleanupLoading, false)
  const refused = fixture(async () => { throw new Error('Host unavailable') })
  await refused.actions.refreshCleanup()
  assert.equal(refused.state().cleanupSettings, null)
  assert.equal(refused.state().cleanupError, 'Host unavailable')
})

test('checkbox changes acknowledge persisted settings, with no optimistic enable on failure', async () => {
  const f = fixture(async (_action, body) => ({ settings: { cleanupOnDelete: body.cleanupOnDelete, editable: true, pending: [] } }))
  await f.actions.saveCleanup(true)
  assert.deepEqual(f.requests, [{ action: 'cleanup-settings', body: { cleanupOnDelete: true } }])
  assert.equal(f.state().cleanupSettings.cleanupOnDelete, true)
  assert.deepEqual(f.state().cleanupStatus, { key: 'cleanup.saved' })
  const refused = fixture(async () => { throw new Error('Configuration is overridden') })
  refused.set({ cleanupSettings: { cleanupOnDelete: false } })
  await refused.actions.saveCleanup(true)
  assert.equal(refused.state().cleanupSettings.cleanupOnDelete, false)
  assert.equal(refused.state().cleanupError, 'Configuration is overridden')
  assert.equal(refused.state().cleanupSaving, false)
})

test('a malformed settings response cannot show a saved setting', async () => {
  const f = fixture(async () => ({}))
  f.set({ cleanupSettings: { cleanupOnDelete: false } })
  await f.actions.saveCleanup(true)
  assert.equal(f.state().cleanupSettings.cleanupOnDelete, false)
  assert.equal(f.state().cleanupStatus, null)
  assert.match(f.state().cleanupError, /not saved/)
})

test('retry reports partial failures and keeps Host pending inventory visible', async () => {
  const f = fixture(async () => ({
    settings: { cleanupOnDelete: true, editable: true, pending: [{ sessionId: 'session-a', count: 1 }] },
    results: [{ removed: 2, failed: [] }, { removed: 0, failed: [{ id: 'a', reason: 'file changed' }] }],
  }))
  await f.actions.retryCleanup()
  assert.deepEqual(f.requests, [{ action: 'cleanup-retry', body: {} }])
  assert.deepEqual(f.state().cleanupStatus, { key: 'cleanup.partial', params: { message: 'file changed' } })
  assert.equal(f.state().cleanupSettings.pending.length, 1)
  assert.equal(f.state().cleanupSaving, false)
})

test('retry reports actual removal count and transport failures', async () => {
  const f = fixture(async () => ({ settings: { cleanupOnDelete: true, pending: [] }, results: [{ removed: 3, failed: [] }] }))
  await f.actions.retryCleanup()
  assert.deepEqual(f.state().cleanupStatus, { key: 'cleanup.done', params: { count: 3 } })
  const refused = fixture(async () => { throw new Error('cleanup off') })
  await refused.actions.retryCleanup()
  assert.equal(refused.state().cleanupStatus, null)
  assert.equal(refused.state().cleanupError, 'cleanup off')
})

test('sidebar keeps cleanup settings separate from backups and file details', () => {
  const f = fixture(async () => ({}))
  const tree = f.render('FooterActions')({ t: key => key, actions: f.actions })
  const buttons = nodes(tree).filter(node => node.type === 'Button')
  assert.deepEqual(buttons.map(node => node.props.children), ['footer.select', 'footer.backups', 'footer.cleanup'])
  buttons.find(node => node.props.children === 'footer.backups').props.onClick()
  assert.equal(f.state().dialog, 'backups')
  assert.equal(f.state().backupView, 'backups')
  buttons.find(node => node.props.children === 'footer.cleanup').props.onClick()
  assert.equal(f.state().dialog, 'cleanup')
})

test('settings reflect Host state and contain no direct file-removal controls', () => {
  const f = fixture(async () => ({}))
  f.set({ cleanupSettings: { cleanupOnDelete: false, editable: false, pending: [{ sessionId: 'x', count: 1 }] } })
  const dialog = f.render('CleanupSettings')({ open: true, t: key => key, actions: f.actions })
  const body = nodes(dialog)
  const checkbox = body.find(node => node.type === 'input')
  assert.equal(checkbox.props.type, 'checkbox')
  assert.equal(checkbox.props.checked, false)
  assert.equal(checkbox.props.disabled, true)
  const attachmentCheckbox = body.find(node => node.props.name === 'cleanupAttachmentsOnDelete')
  assert.equal(attachmentCheckbox.props.checked, false)
  assert.equal(attachmentCheckbox.props.disabled, true)
  const retry = body.find(node => node.type === 'Button' && node.props.children === 'cleanup.retry')
  assert.equal(retry, undefined)
  f.set({ cleanupSettings: { cleanupOnDelete: true, editable: true, pending: [] }, cleanupSaving: true })
  const saving = nodes(f.render('CleanupSettings')({ open: true, t: key => key, actions: f.actions }))
  assert.equal(saving.filter(node => node.type === 'input').length, 2)
  assert.ok(saving.filter(node => node.type === 'input').every(node => node.props.disabled))
})

test('unreadable ledgers and pending files belong to file details, not settings', async () => {
  const settings = { cleanupOnDelete: true, editable: true, pending: [{ sessionId: 'pending', count: 1 }],
    pendingErrors: [{ sessionId: 'session-corrupt', reason: 'ledger JSON is invalid' }] }
  const f = fixture(async action => action === 'cleanup-settings' ? { settings } : { groups: [], errors: [] })
  await f.actions.refreshCleanup()
  const dialog = f.render('CleanupSettings')({ open: true, t: translate, actions: f.actions })
  assert.doesNotMatch(textOf(dialog), /session-corrupt|ledger JSON|cleanup.pending/)
  const inventory = f.render('CleanupFileInventory', true)
  inventory({ revision: 0, t: translate, actions: f.actions }); await flush()
  const details = inventory({ revision: 0, t: translate, actions: f.actions })
  assert.match(textOf(details), /session-corrupt/)
  assert.match(textOf(details), /ledger JSON is invalid/)
  assert.match(textOf(details), /cleanup.pending/)
  assert.doesNotMatch(textOf(details), /cleanup.filesEmpty/)
  assert.equal(nodes(details).find(node => textOf(node) === 'cleanup.retry'), undefined)
})

test('attachment cleanup defaults off independently of an enabled legacy setting', async () => {
  const f = fixture(async () => ({ settings: { cleanupOnDelete: true, editable: true, pending: [] } }))
  await f.actions.refreshCleanup()
  assert.equal(f.state().cleanupSettings.cleanupOnDelete, true)
  assert.equal(f.state().cleanupSettings.cleanupAttachmentsOnDelete, false)
  assert.deepEqual(f.state().cleanupSettings.attachmentPending, [])
  const dialog = f.render('CleanupSettings')({ open: true, t: translate, actions: f.actions })
  const inputs = nodes(dialog).filter(node => node.type === 'input')
  assert.deepEqual(inputs.map(input => input.props.checked), [true, false])
})

test('both checkbox callbacks save only their own setting and retain the acknowledged other value', async () => {
  let settings = { cleanupOnDelete: true, cleanupAttachmentsOnDelete: false, editable: true, pending: [], attachmentPending: [] }
  const f = fixture(async (_action, body) => ({ settings: settings = { ...settings, ...body } }))
  await f.actions.refreshCleanup()
  const render = f.render('CleanupSettings')
  const checkbox = name => nodes(render({ open: true, t: translate, actions: f.actions }))
    .find(node => node.props.name === name)
  checkbox('cleanupAttachmentsOnDelete').props.onChange({ target: { checked: true } })
  await flush()
  assert.equal(f.state().cleanupSettings.cleanupOnDelete, true)
  assert.equal(checkbox('cleanupAttachmentsOnDelete').props.checked, true)
  checkbox('cleanupOnDelete').props.onChange({ target: { checked: false } })
  await flush()
  assert.equal(checkbox('cleanupOnDelete').props.checked, false)
  assert.equal(f.state().cleanupSettings.cleanupAttachmentsOnDelete, true)
  assert.deepEqual(f.requests, [
    { action: 'cleanup-settings', body: undefined },
    { action: 'cleanup-settings', body: { cleanupAttachmentsOnDelete: true } },
    { action: 'cleanup-settings', body: { cleanupOnDelete: false } },
  ])
})

test('failed attachment saves and missing acknowledgments cannot enable the new checkbox', async () => {
  for (const respond of [async () => { throw new Error('configuration refused') },
    async () => ({ settings: { cleanupOnDelete: true } })]) {
    const f = fixture(respond)
    f.set({ cleanupSettings: { cleanupOnDelete: true, cleanupAttachmentsOnDelete: false } })
    await f.actions.saveAttachmentCleanup(true)
    assert.equal(f.state().cleanupSettings.cleanupAttachmentsOnDelete, false)
    assert.equal(f.state().cleanupSettings.cleanupOnDelete, true)
    assert.equal(f.state().cleanupStatus, null)
    assert.ok(f.state().cleanupError)
    assert.equal(f.state().cleanupSaving, false)
  }
})

test('neither enabled setting reintroduces file operations or inventories into settings', () => {
  const f = fixture(async () => ({}))
  for (const field of ['pending', 'pendingErrors', 'attachmentPending', 'attachmentPendingErrors']) {
    for (const cleanupOnDelete of [false, true]) for (const cleanupAttachmentsOnDelete of [false, true]) {
      f.set({ cleanupSettings: { cleanupOnDelete, cleanupAttachmentsOnDelete, editable: true,
        [field]: [{ sessionId: 'hidden-pending', count: 1, reason: 'inventory unavailable' }] },
        cleanupStatus: { key: 'cleanup.partial', details: [{ key: 'status.attachmentsFailed' }] }, cleanupError: 'file removal error' })
      const dialog = f.render('CleanupSettings')({ open: true, t: translate, actions: f.actions })
      assert.doesNotMatch(textOf(dialog), /hidden-pending|inventory unavailable|cleanup.partial|status.attachmentsFailed|file removal error/)
      assert.equal(nodes(dialog).filter(node => node.type === 'input').length, 2)
      assert.equal(nodes(dialog).filter(node => node.type === 'Button').length, 0)
    }
  }
})

test('upload inventory errors and cleanup results are visible only in file details', async () => {
  const settings = { cleanupOnDelete: false, cleanupAttachmentsOnDelete: true, editable: true, pending: [], attachmentPending: [],
    attachmentPendingErrors: [{ sessionId: 'session-upload', reason: 'candidate inventory unreadable' }] }
  const f = fixture(async action => action === 'cleanup-settings' ? { settings } : { settings, results: [
    { kind: 'attachments', removed: 0, bytes: 0, retained: 1, deferred: 0, failed: [{ reason: 'candidate inventory unreadable' }] },
  ] })
  await f.actions.refreshCleanup()
  const props = { revision: 0, t: translate, actions: f.actions }
  assert.match(textOf(f.render('CleanupFileInventory')(props)), /cleanup.attachmentPendingErrors.*session-upload.*candidate inventory unreadable/)
  await f.actions.retryCleanup() // Legacy API remains covered, but no UI button invokes it.
  const inventory = f.render('CleanupFileInventory')(props)
  assert.match(textOf(inventory), /status.attachmentsFailed/)
  assert.match(textOf(inventory), /candidate inventory unreadable/)
  assert.doesNotMatch(textOf(f.render('CleanupSettings')({ open: true, t: translate, actions: f.actions })), /status.attachmentsFailed|candidate inventory unreadable/)
})

test('mixed retries total actual removals and treat referenced or deferred uploads as normal retention', async () => {
  const f = fixture(async () => ({
    settings: { cleanupOnDelete: true, cleanupAttachmentsOnDelete: true, pending: [], attachmentPending: [{ sessionId: 'a', count: 3 }] },
    results: [
      { removed: 2, bytes: 20, failed: [] },
      { kind: 'attachments', removed: 3, bytes: 1024, retained: 2, deferred: 1, failed: [] },
      { kind: 'attachments', removed: 1, bytes: 1024, retained: 1, deferred: 0, failed: [] },
    ],
  }))
  await f.actions.retryCleanup()
  assert.deepEqual(f.state().cleanupStatus, {
    key: 'cleanup.done', params: { count: 6 }, details: [
      { key: 'status.attachmentsCleaned', params: { count: 4, bytes: '2.0 KB' } },
      { key: 'status.attachmentsRetained', params: { count: 3 } },
      { key: 'status.attachmentsDeferred', params: { count: 1 } },
    ],
  })
  const rendered = textOf(f.render('CleanupFileInventory')({ revision: 0, t: translate, actions: f.actions }))
  assert.match(rendered, /status.attachmentsRetained/)
  assert.match(rendered, /status.attachmentsDeferred/)
  assert.doesNotMatch(rendered, /status.attachmentsFailed|cleanup.partial/)
})

test('retry groups three hot-start candidates into one restart notice without failure or usage claims', async () => {
  const f = fixture(async () => ({
    settings: { cleanupOnDelete: false, cleanupAttachmentsOnDelete: true, pending: [], attachmentPending: [{ sessionId: 'a', count: 3 }] },
    results: [{ kind: 'attachments', removed: 0, bytes: 0, retained: 3, deferred: 3, restartRequired: 3, failed: [] }],
  }))
  await f.actions.retryCleanup()
  assert.deepEqual(f.state().cleanupStatus, {
    key: 'cleanup.done', params: { count: 0 }, details: [
      { key: 'status.attachmentsRetained', params: { count: 3 } },
      { key: 'status.attachmentsRestartRequired', params: { count: 3 } },
    ],
  })
  assert.equal(f.state().cleanupSettings.attachmentPending[0].count, 3)
  const rendered = textOf(f.render('CleanupFileInventory')({ revision: 0, t: translate, actions: f.actions }))
  assert.equal((rendered.match(/status.attachmentsRestartRequired/g) ?? []).length, 1)
  assert.doesNotMatch(rendered, /status.attachmentsDeferred|status.attachmentsFailed|cleanup.partial/)
})

test('retry separates startup protection from used copies and keeps real failures with deduplicated reasons', async () => {
  const f = fixture(async () => ({
    settings: { cleanupOnDelete: false, cleanupAttachmentsOnDelete: true, pending: [], attachmentPending: [] },
    results: [
      { kind: 'attachments', removed: 0, retained: 2, deferred: 2, restartRequired: 2, failed: [] },
      { kind: 'attachments', removed: 0, retained: 1, deferred: 1, restartRequired: 1, failed: [] },
      { kind: 'attachments', removed: 0, retained: 1, deferred: 1, failed: [] },
      { kind: 'attachments', removed: 0, retained: 2, deferred: 0, failed: [{ id: 'bad-a', reason: 'upload changed' }, { id: 'bad-b', reason: 'upload changed' }] },
    ],
  }))
  await f.actions.retryCleanup()
  assert.deepEqual(f.state().cleanupStatus, {
    key: 'cleanup.partial', params: { message: 'upload changed' }, details: [
      { key: 'status.attachmentsRetained', params: { count: 6 } },
      { key: 'status.attachmentsDeferred', params: { count: 1 } },
      { key: 'status.attachmentsRestartRequired', params: { count: 3 } },
      { key: 'status.attachmentsFailed', params: { count: 2, message: 'upload changed' } },
    ],
  })
})

test('mixed retry failures include reasons from both artifact kinds', async () => {
  const f = fixture(async () => ({
    settings: { cleanupOnDelete: true, cleanupAttachmentsOnDelete: true, pending: [], attachmentPending: [] },
    results: [
      { removed: 1, failed: [{ reason: 'temporary file changed' }] },
      { kind: 'attachments', removed: 2, bytes: 22, retained: 0, deferred: 0, failed: [{ id: 'upload', reason: 'upload is unreadable' }] },
    ],
  }))
  await f.actions.retryCleanup()
  assert.equal(f.state().cleanupStatus.key, 'cleanup.partial')
  assert.equal(f.state().cleanupStatus.params.message, 'temporary file changed; upload is unreadable')
  assert.deepEqual(f.state().cleanupStatus.details.at(-1), {
    key: 'status.attachmentsFailed', params: { count: 1, message: 'upload is unreadable' },
  })
})

test('localized cleanup text explains independent policies and upload retention in both languages', () => {
  const dictionary = locale => {
    const match = source.match(new RegExp(`^const ${locale} = \\{[\\s\\S]*?^\\}`, 'm'))
    assert.ok(match)
    return new Script(`${match[0]}\n${locale}`).runInNewContext()
  }
  const zh = dictionary('zh')
  const en = dictionary('en')
  assert.match(zh['status.artifactsFailed'], /未确认/)
  assert.doesNotMatch(zh['status.artifactsFailed'], /文件已保留/)
  assert.match(en['status.artifactsFailed'], /unconfirmed/)
  assert.doesNotMatch(en['status.artifactsFailed'], /files were kept/)
  assert.equal(zh['footer.cleanup'], '清理设置')
  assert.equal(en['footer.cleanup'], 'Cleanup settings')
  assert.match(zh['cleanup.attachmentsDescription'], /不影响原件/)
  assert.match(zh['cleanup.attachmentsDescription'], /仍被备份或其他会话引用的副本会保留/)
  assert.match(zh['cleanup.attachmentsDescription'], /已登记的上传副本.*历史孤儿文件/)
  assert.match(en['cleanup.attachmentsDescription'], /originals are unaffected/)
  assert.match(en['cleanup.attachmentsDescription'], /backups or other sessions.*remain/)
  assert.match(en['cleanup.attachmentsDescription'], /Only registered upload copies.*historical orphan files are not scanned/)
  for (const key of ['cleanup.attachmentsDescription', 'status.attachmentsDeferred']) {
    assert.match(zh[key], /Host 运行/)
    assert.match(en[key], /this Host run/)
  }
  assert.match(zh['status.attachmentsRetained'], /原件不受影响.*正常保留.*不是清理失败/)
  assert.match(en['status.attachmentsRetained'], /Originals are unaffected.*normal retention, not a cleanup failure/)
  assert.doesNotMatch(zh['status.attachmentsRetained'], /回收失败|使用过/)
  assert.doesNotMatch(en['status.attachmentsRetained'], /cleanup failed|were used/)
  assert.match(zh['cleanup.attachmentsDescription'], /Host 完全重启后再试/)
  assert.match(en['cleanup.attachmentsDescription'], /Host fully restarts/)
  assert.match(zh['status.attachmentsDeferred'], /Host 完全退出并重新启动后可重试/)
  assert.match(en['status.attachmentsDeferred'], /Host fully exits and restarts/)
  assert.match(zh['status.attachmentsRestartRequired'], /观察器在 Web 服务启动后才启用.*单纯重试无效/)
  assert.match(en['status.attachmentsRestartRequired'], /observer started after the Web service.*retrying alone will not help/)
  assert.doesNotMatch(zh['status.attachmentsRestartRequired'], /使用过|回收失败/)
  assert.doesNotMatch(en['status.attachmentsRestartRequired'], /were used|Cleanup failed/)
  assert.match(zh['cleanup.default'], /独立/)
  assert.match(en['cleanup.default'], /independently/)
  for (const key of ['cleanup.artifactHint', 'cleanup.description', 'cleanup.attachmentsDescription', 'cleanup.default']) {
    assert.match(zh[key], /仅用于重试待清理/)
    assert.match(zh[key], /会话.*备份.*各自/)
    assert.doesNotMatch(zh[key], /用于移除备份|移除备份和重试/)
    assert.match(en[key], /only control.*pending cleanup retries/)
    assert.match(en[key], /[Ss]ession.*backup.*(own confirmation|own confirmations)/)
    assert.doesNotMatch(en[key], /when removing backups/)
  }
  for (const key of ['cleanup.enabled', 'cleanup.attachmentsEnabled']) {
    assert.match(zh[key], /重试清理/)
    assert.doesNotMatch(zh[key], /移除备份/)
    assert.match(en[key], /cleanup retries/)
    assert.doesNotMatch(en[key], /removing backups/)
  }
  assert.deepEqual(['session', 'generated', 'attachments', 'all'].map(scope => zh[`backupDeleteScope.${scope}`]), [
    '仅备份', '备份及生成内容', '备份及上传附件', '备份、上传附件及生成内容',
  ])
  assert.equal(zh['dialog.backups.removeDescription'], '备份及其中快照将永久删除。')
  assert.equal(en['dialog.backups.removeDescription'], 'Permanently deletes the backup and its snapshots.')
  for (const locale of [zh, en]) for (const scope of ['session', 'generated', 'attachments', 'all']) {
    assert.ok(locale[`backupDeleteScope.${scope}`])
    assert.ok(locale[`backupDeleteScope.${scope}Desc`])
  }
  assert.match(zh['backupDeleteScope.sessionDesc'], /只删除备份及快照.*不处理关联文件/)
  assert.match(zh['backupDeleteScope.generatedDesc'], /生成文件和登记对象.*被引用、已变更或不安全.*保留/)
  assert.match(zh['backupDeleteScope.attachmentsDesc'], /上传副本.*原件.*被引用副本会保留/)
  assert.match(zh['backupDeleteScope.allDesc'], /生成内容和上传副本.*被引用、已变更或不安全.*保留.*不删原件/)
  assert.match(en['backupDeleteScope.sessionDesc'], /Deletes only the backup and snapshots.*associated files are untouched/)
  assert.match(en['backupDeleteScope.generatedDesc'], /generated files and registered objects.*referenced, changed, or unsafe.*remain/)
  assert.match(en['backupDeleteScope.attachmentsDesc'], /upload copies.*originals stay untouched.*referenced copies remain/)
  assert.match(en['backupDeleteScope.allDesc'], /generated content and upload copies.*referenced, changed, or unsafe.*remain.*Originals stay untouched/)
  assert.match(zh['backupFiles.unavailable'], /旧备份无文件清单.*无法判断关联文件.*仍会删除备份及快照/)
  assert.match(en['backupFiles.unavailable'], /older backup has no file list.*associated files are unknown.*still be deleted/)
  for (const locale of [zh, en]) {
    assert.match(locale['cleanup.filesScope'], /deliverables\/presented/)
    assert.match(locale['cleanup.filesScope'], /shell/)
    assert.ok(locale['cleanup.fileKind.delivered'])
    assert.ok(locale['cleanup.deliveredHint'])
    assert.ok(locale['cleanup.fileStatus.external'])
  }
  for (const key of ['cleanup.artifactHint', 'cleanup.description', 'cleanup.filesScope', 'cleanup.removePreviewDescription']) {
    assert.match(zh[key], /删除源文件后备份内副本仍保留，恢复会话时还原；删除备份才移除该备份副本/)
    assert.match(en[key], /Deleting a source file keeps its backup copy for session restoration; deleting that backup removes its copy/)
    assert.doesNotMatch(zh[key], /原件只读，不纳入清理|实体交付原件不受影响|无法通过会话备份恢复/)
    assert.doesNotMatch(en[key], /Originals are read-only and excluded|delivered originals are unaffected|cannot be restored/)
  }
  assert.match(zh['cleanup.description'], /生成内容包括.*可验证原生创建记录.*归属空文件夹/)
  assert.match(en['cleanup.description'], /Generated content includes.*verified native creation records.*owned empty folders/)
  assert.match(zh['cleanup.description'], /预存文件夹.*无归属证据的工作区内容.*上传原件不受影响/)
  assert.match(en['cleanup.description'], /Pre-existing folders.*workspace content without ownership evidence.*upload originals are unaffected/)
  assert.match(zh['cleanup.filesScope'], /已备份.*可勾选删除.*未备份、已变更或不安全.*只读.*不扫描工作区.*缺少交付记录/)
  assert.match(en['cleanup.filesScope'], /Backed-up.*can be selected.*unbacked, changed, or unsafe.*read-only.*not scanned.*without delivery records/)
  for (const locale of [zh, en]) for (const status of ['backed-up', 'backup-only', 'changed', 'external']) {
    assert.ok(locale[`cleanup.fileStatus.${status}`])
  }
  assert.match(zh['cleanup.fileStatus.external'], /未备份.*只读查看.*不自动删除/)
  assert.match(en['cleanup.fileStatus.external'], /Unbacked.*read-only.*never automatically deleted/)
  assert.doesNotMatch(zh['cleanup.deliveredHint'], /备份/, 'The shared read-only hint must also fit unbacked files and uploaded copies')
  assert.doesNotMatch(en['cleanup.deliveredHint'], /backup/i, 'The shared read-only hint must not imply that every protected row has a backup')
  assert.doesNotMatch(zh['cleanup.removePreviewScopeAll'], /不含交付原件/)
  assert.doesNotMatch(en['cleanup.removePreviewScopeAll'], /excluding delivered originals/)
  assert.doesNotMatch(zh['cleanup.removeAcknowledge'], /不可恢复/)
  assert.doesNotMatch(en['cleanup.removeAcknowledge'], /irreversible/)
})

test('status and error components render raw warnings and translated progress details', () => {
  const f = fixture(async () => ({}))
  const details = ['cleanup marker warning', {
    key: 'status.batchDeleteProgress', params: { deleted: 2, active: 1, pending: 1, files: 3 },
  }]
  f.set({
    status: { key: 'status.deletedCleanupPending', details },
    error: { key: 'error.deleteFailed', params: { message: 'backup failed' }, details },
  })
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  const error = f.render('ErrorDialog')({ open: true, t: translate })
  for (const rendered of [textOf(footer), textOf(error.props.children)]) {
    assert.match(rendered, /cleanup marker warning/)
    assert.match(rendered, /status.batchDeleteProgress/)
    assert.match(rendered, /"deleted":2/)
    assert.match(rendered, /"active":1/)
    assert.match(rendered, /"pending":1/)
  }
})

test('unsafe historical backups show the actual warning and disable restore', () => {
  const f = fixture(async () => ({}))
  const warning = 'Backup directory is a symbolic link'
  const row = f.render('BackupRow')({
    backup: { path: 'session-a/old', title: 'Old backup', warning, consistent: false, restorable: false },
    pending: false, t: key => key, actions: f.actions,
  })
  assert.match(textOf(row), /Backup directory is a symbolic link/)
  assert.doesNotMatch(textOf(row), /dialog.backups.inconsistent/)
  const metadata = nodes(row).find(node => node.props.className === 'dshsb-backup-metadata')
  const warningNotice = nodes(row).find(node => node.props.className === 'dshsb-itemWarn')
  const notRestorableNotice = nodes(row).find(node => textOf(node) === 'dialog.backups.notRestorable')
  assert.ok(metadata)
  assert.ok(warningNotice)
  assert.ok(notRestorableNotice)
  assert.equal(nodes(metadata).includes(warningNotice), false, 'warnings remain visible without opening backup details')
  assert.equal(nodes(metadata).includes(notRestorableNotice), false, 'the restore restriction remains visible without opening backup details')
  const restore = nodes(row).find(node => node.props.key === 'restore')
  assert.equal(restore.props.disabled, true)
  assert.equal(restore.props.title, warning)
})

test('backup delete opens an explained two-checkbox confirmation and cancellation requests no deletion', async () => {
  const f = fixture(async action => {
    if (action === 'contents') return { contents: sampleBackupContents }
    assert.fail('cancelled confirmation must never request a removal')
  })
  const backup = { path: 'session-a/backup', title: 'Selected backup' }
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
  const button = key => nodes(row()).find(node => node.props.key === key)
  assert.equal(button('removeConfirm'), undefined)
  button('remove').props.onClick()
  assert.deepEqual(f.requests.map(request => request.action), ['contents'], 'expanding the confirmation reads only the backup manifest')
  assert.equal(f.state().removeScope, 'session')
  assert.equal(button('remove').props['aria-expanded'], true)
  assert.equal(button('removeConfirm').props.disabled, true, 'wait for contents before allowing deletion')
  await flush()
  const expanded = row()
  assert.match(textOf(expanded), /dialog.backups.removeTitle.*Selected backup.*dialog.backups.removeDescription/)
  const options = nodes(expanded).find(node => node.props.localePrefix === 'backupDeleteScope')
  const scopeTree = options.type(options.props)
  assert.equal(scopeTree.type, 'fieldset')
  assert.equal(scopeTree.children[0].type, 'legend')
  assert.match(textOf(scopeTree), /backupDeleteScope.legend/)
  const checkboxes = nodes(scopeTree).filter(node => node.props.type === 'checkbox')
  assert.deepEqual(checkboxes.map(node => node.props.value), ['attachments', 'generated'])
  assert.deepEqual(checkboxes.map(node => node.props.checked), [false, false])
  assert.equal(new Set(checkboxes.map(node => node.props.name)).size, 2)
  assert.ok(scopeTree.children.filter(node => node?.type === 'label').every(node => nodes(node).some(child => child.type === 'small')))
  checkboxes[0].props.onChange({ target: { checked: true } })
  const currentOptions = nodes(row()).find(node => node.props.localePrefix === 'backupDeleteScope')
  nodes(currentOptions.type(currentOptions.props)).find(node => node.props.value === 'generated').props.onChange({ target: { checked: true } })
  assert.equal(f.state().removeScope, 'all')
  const staleConfirm = button('removeConfirm')
  button('removeCancel').props.onClick()
  assert.equal(f.state().removePending, null)
  assert.equal(button('removeConfirm'), undefined)
  staleConfirm.props.onClick()
  assert.deepEqual(f.requests.map(request => request.action), ['contents'], 'reopening reuses the in-flight read and stale confirmation remains read-only')
  button('remove').props.onClick()
  assert.equal(f.state().removeScope, 'session', 'reopening uses the narrow default')
  await flush()
})

test('backup confirmation sends the selected scope for all four checkbox combinations', async () => {
  for (const deletionScope of ['session', 'generated', 'attachments', 'all']) {
    const backup = { path: `session-${deletionScope}/backup`, title: 'Backup' }
    const f = fixture(async action => action === 'contents' ? { contents: sampleBackupContents }
      : action === 'remove' ? { removed: { deletionScope } } : { backups: [] })
    f.set({ backups: [backup] })
    const render = f.render('BackupRow')
    const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
    nodes(row()).find(node => node.props.key === 'remove').props.onClick()
    await flush()
    const contentNode = () => nodes(row()).find(node => node.type?.name === 'BackupContents')
    assert.equal(contentNode()?.props.scope, 'session')
    for (const kind of ['attachments', 'generated']) {
      const options = nodes(row()).find(node => node.props.localePrefix === 'backupDeleteScope')
      const input = nodes(options.type(options.props)).find(node => node.props.value === kind)
      const checked = deletionScope === 'all' || deletionScope === kind
      if (input.props.checked !== checked) input.props.onChange({ target: { checked } })
    }
    assert.equal(contentNode()?.props.scope, deletionScope, 'the displayed file effect follows the selected checkbox scope immediately')
    const confirm = nodes(row()).find(node => node.props.key === 'removeConfirm')
    assert.equal(confirm.props.children, `backupDeleteScope.action.${deletionScope} {}`)
    assert.deepEqual(f.requests.map(request => request.action), ['contents'], 'selection alone does not remove the backup')
    confirm.props.onClick()
    await flush()
    assert.deepEqual(f.requests, [
      { action: 'contents', body: { path: backup.path } },
      { action: 'remove', body: { path: backup.path, deletionScope } }, { action: 'list', body: undefined },
    ])
    assert.equal(f.state().removePending, null)
    assert.equal(f.state().removeBusy, false)
  }
})

test('backup file rows change cleanup and retention labels for each selected scope', () => {
  const f = fixture(async () => ({}))
  const render = f.render('BackupContents')
  const data = { loading: false, error: null, data: sampleBackupContents }
  const expected = {
    session: ['backupFiles.retain', 'backupFiles.retain', 'backupFiles.retain'],
    generated: ['backupFiles.tryClean', 'backupFiles.tryClean', 'backupFiles.retain'],
    attachments: ['backupFiles.retain', 'backupFiles.retain', 'backupFiles.tryClean'],
    all: ['backupFiles.tryClean', 'backupFiles.tryClean', 'backupFiles.tryClean'],
  }
  for (const [scope, labels] of Object.entries(expected)) {
    const tree = render({ contents: data, backup: { path: 'session-a/backup' }, scope, t: translate, actions: f.actions })
    const rows = nodes(tree).filter(node => node.props.className === 'dshsb-backup-file')
    assert.deepEqual(rows.map(row => textOf(row.children[1])), labels.map(key => `${key} {}`), scope)
   }
  const skipped = { ...sampleBackupContents, items: [
    ...sampleBackupContents.items,
    { id: 'generated:skipped', category: 'generated', kind: 'file', names: ['unsafe.dat'], bytes: 0, included: false },
  ] }
  const skippedTree = render({ contents: { loading: false, error: null, data: skipped }, backup: { path: 'session-a/backup' }, scope: 'all', t: translate, actions: f.actions })
  const skippedRow = nodes(skippedTree).find(node => node.props.className === 'dshsb-backup-file' && textOf(node).includes('unsafe.dat'))
  assert.equal(skippedRow.props['data-cleanup'], 'retain')
  assert.match(textOf(skippedRow), /backupFiles.notIncluded/)
  const partial = { ...sampleBackupContents, declared: { ...sampleBackupContents.declared, attachments: false } }
  const partialTree = render({ contents: { loading: false, error: null, data: partial }, backup: { path: 'session-a/backup' }, scope: 'all', t: translate, actions: f.actions })
  assert.match(textOf(partialTree), /backupFiles.partial.*backupFiles.unknown/)
  const oldTree = render({ contents: { loading: false, error: null, data: { ...sampleBackupContents, available: false } }, backup: { path: 'session-a/old' }, scope: 'all', t: translate, actions: f.actions })
  assert.match(textOf(oldTree), /backupFiles.unavailable/)
  assert.doesNotMatch(textOf(oldTree), /backupFiles.empty/)
})

test('backup deletion waits for read-only file contents and blocks removal on list errors', async () => {
  let reads = 0
  const backup = { path: 'session-a/backup', title: 'Backup' }
  const f = fixture(async action => {
    if (action === 'contents' && ++reads === 1) throw new Error('manifest unavailable')
    if (action === 'contents') return { contents: sampleBackupContents }
    if (action === 'remove') return { removed: { deletionScope: 'session' } }
    return { backups: [] }
  })
  f.set({ backups: [backup] })
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
  nodes(row()).find(node => node.props.key === 'remove').props.onClick()
  assert.equal(nodes(row()).find(node => node.props.key === 'removeConfirm').props.disabled, true)
  await flush()
  const showContents = () => f.render('BackupContents')({
    contents: f.state().backupContents[backup.path], backup, scope: f.state().removeScope, t: translate, actions: f.actions,
  })
  assert.match(textOf(showContents()), /backupFiles.loadFailed.*manifest unavailable/)
  const failed = row()
  assert.equal(nodes(failed).find(node => node.props.key === 'removeConfirm').props.disabled, true)
  nodes(showContents()).find(node => node.props.key === 'retry').props.onClick()
  await flush()
  assert.equal(nodes(row()).find(node => node.props.key === 'removeConfirm').props.disabled, false)
  nodes(row()).find(node => node.props.key === 'removeConfirm').props.onClick()
  await flush()
  assert.deepEqual(f.requests.map(request => request.action), ['contents', 'contents', 'remove', 'list'])
})

test('failed backup confirmation keeps the backup and its scope for a deliberate narrower retry', async () => {
  const backup = { path: 'session-a/backup', title: 'Backup' }
  const f = fixture(async () => { throw new Error('backup in use') })
  f.set({ backups: [backup], backupContents: { [backup.path]: { loading: false, data: sampleBackupContents, error: null } } })
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
  nodes(row()).find(node => node.props.key === 'removeConfirm').props.onClick()
  await flush()
  assert.deepEqual(f.state().backups, [backup])
  assert.equal(f.state().removePending, backup.path)
  assert.equal(f.state().removeScope, 'all')
  assert.equal(f.state().removeBusy, false)
  assert.match(f.state().error.params.message, /backup in use/)
  const options = nodes(row()).find(node => node.props.localePrefix === 'backupDeleteScope')
  const checkboxes = nodes(options.type(options.props)).filter(node => node.props.type === 'checkbox')
  assert.deepEqual(checkboxes.map(node => node.props.value), ['attachments', 'generated'])
  assert.deepEqual(checkboxes.map(node => node.props.checked), [true, true])
  assert.ok(checkboxes.every(node => node.props.disabled === false))
  checkboxes.find(node => node.props.value === 'generated').props.onChange({ target: { checked: false } })
  nodes(row()).find(node => node.props.key === 'removeConfirm').props.onClick()
  await flush()
  assert.deepEqual(f.requests, [
    { action: 'remove', body: { path: backup.path, deletionScope: 'all' } },
    { action: 'remove', body: { path: backup.path, deletionScope: 'attachments' } },
  ])
  assert.equal(f.state().removeScope, 'attachments')
})

test('busy backup confirmation disables all related controls and prevents repeated or stale clicks', async () => {
  const backup = { path: 'session-a/backup', title: 'Backup' }
  let resolveRemoval
  const pending = new Promise(resolve => { resolveRemoval = resolve })
  const f = fixture(async action => action === 'remove' ? pending : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups: [backup], backupContents: { [backup.path]: { loading: false, data: sampleBackupContents, error: null } } })
  f.store.setRemovePending(backup.path)
  f.store.setRemoveScope('all')
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: f.state().removePending === backup.path, t: translate, actions: f.actions })
  const staleConfirm = nodes(row()).find(node => node.props.key === 'removeConfirm')
  staleConfirm.props.onClick()
  staleConfirm.props.onClick()
  await flush()
  const busy = row()
  assert.equal(busy.props['aria-busy'], true)
  assert.match(textOf(busy), /dialog.backups.removing/)
  assert.ok(nodes(busy).filter(node => node.type === 'Button').every(node => node.props.disabled))
  const options = nodes(busy).find(node => node.props.localePrefix === 'backupDeleteScope')
  const fieldset = options.type(options.props)
  assert.equal(fieldset.props.disabled, true)
  assert.ok(nodes(fieldset).filter(node => node.props.type === 'checkbox').every(node => node.props.disabled))
  nodes(fieldset).find(node => node.props.value === 'generated').props.onChange({ target: { checked: false } })
  nodes(busy).find(node => node.props.key === 'removeCancel').props.onClick()
  const other = render({ backup: { path: 'session-b/backup' }, pending: false, t: translate, actions: f.actions })
  assert.ok(nodes(other).filter(node => node.type === 'Button').every(node => node.props.disabled))
  const manager = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  assert.equal(manager.props.footer.props.disabled, true)
  const viewButtons = nodes(manager.props.children).filter(node => node.props.className === 'dshsb-cleanup-view')
  assert.equal(viewButtons.length, 3)
  assert.ok(viewButtons.every(button => button.props.disabled))
  viewButtons.find(button => button.props.key === 'files').props.onClick()
  manager.props.onClose()
  manager.props.footer.props.onClick()
  assert.equal(f.state().dialog, 'backups')
  assert.equal(f.state().removePending, backup.path)
  assert.equal(f.state().removeScope, 'all')
  assert.deepEqual(f.requests, [{ action: 'remove', body: { path: backup.path, deletionScope: 'all' } }])
  resolveRemoval({ removed: { deletionScope: 'all' } })
  await flush()
  assert.equal(f.state().removeBusy, false)
  assert.equal(f.state().removePending, null)
  staleConfirm.props.onClick()
  assert.deepEqual(f.requests.map(request => request.action), ['remove', 'list'])
})

test('single-delete errors reset after close and when opening a different session', async () => {
  const f = fixture(async () => { throw new Error('first request failed') })
  const render = f.render('DeleteOneDialog', true)
  f.store.openDeleteOne('session-a', 'A')
  confirmButton(render({ open: true, t: translate, actions: f.actions })).props.onClick()
  await flush()
  const failed = render({ open: true, t: translate, actions: f.actions })
  assert.match(textOf(failed.props.children), /first request failed/)
  failed.props.onClose()
  assert.equal(f.state().deleteReq, null)
  assert.equal(render({ open: false, t: translate, actions: f.actions }), null)
  f.store.openDeleteOne('session-a', 'A')
  assert.doesNotMatch(textOf(render({ open: true, t: translate, actions: f.actions })), /first request failed/)
  confirmButton(render({ open: true, t: translate, actions: f.actions })).props.onClick()
  await flush()
  f.store.openDeleteOne('session-b', 'B')
  assert.doesNotMatch(textOf(render({ open: true, t: translate, actions: f.actions })), /first request failed/)
})

for (const code of ['gateway/internal', 'workspace/session-active']) {
  test(`an old single-delete ${code} response cannot alter a new session dialog`, async () => {
    let reject
    const pending = new Promise((_resolve, rejectRequest) => { reject = rejectRequest })
    const f = fixture(() => pending)
    const render = f.render('DeleteOneDialog', true)
    f.store.openDeleteOne('session-a', 'A')
    confirmButton(render({ open: true, t: translate, actions: f.actions })).props.onClick()
    f.store.openDeleteOne('session-b', 'B')
    render({ open: true, t: translate, actions: f.actions })
    reject(Object.assign(new Error('old failure'), {
      code, details: { activity: [{ kind: 'agent', items: [{ id: 'run-a' }] }] },
    }))
    await flush()
    const current = render({ open: true, t: translate, actions: f.actions })
    assert.equal(f.state().deleteReq.sessionId, 'session-b')
    assert.deepEqual(plain(f.state().deleteReq.activity), [])
    assert.doesNotMatch(textOf(current), /old failure/)
    assert.match(current.props.title, /deleteOne.title/)
  })
}

test('single-delete dialog waits for impact preview, scopes candidates, and preserves the token on stop-first retry', async () => {
  const activity = [{ kind: 'agent', items: [{ id: 'fixture-run', label: 'Fixture run' }] }]
  const sessionId = 'session-a'
  const previewGroup = id => ({
    sessionId: id, title: 'A',
    files: [
      { source: 'attachments', id: 'upload-1', name: 'upload.txt', disposition: 'candidate', paths: ['/fixture/upload.txt'] },
      { source: 'generated', id: 'generated-1', name: 'generated.txt', disposition: 'unknown', paths: ['/fixture/generated.txt'] },
    ],
    errors: [{ source: 'generated', reason: 'generated inventory unreadable' }],
    backups: [], token: `preview-${id}`, expiresAt: Date.now() + 60_000,
  })
  let deletes = 0
  const f = fixture(async (action, body) => {
    if (action === 'delete-preview') return { preview: { groups: body.sessionIds.map(previewGroup), errors: [] } }
    assert.equal(action, 'delete')
    if (++deletes === 1) throw Object.assign(new Error('Session has active work'), {
      code: 'workspace/session-active', details: { activity },
    })
    return { deleted: { deleted: true, deletionScope: 'attachments', attachments: { removed: 0, retained: 1, failed: [] } } }
  })
  const render = f.render('DeleteOneDialog', true)
  const renderImpact = f.render('DeletionImpact', true)
  const props = { open: true, t: translate, actions: f.actions }
  const dialog = () => render(props)
  const impact = tree => {
    const child = nodes(tree.props.children).find(node => node.type?.name === 'DeletionImpact')
    assert.ok(child, 'single-delete confirmation includes its real impact component')
    return renderImpact(child.props)
  }
  const scopeInputs = tree => {
    const scope = nodes(tree.props.children).find(node => node.props.name === 'single-deletionScope')
    assert.ok(scope)
    return nodes(scope.type(scope.props)).filter(node => node.props.type === 'checkbox')
  }

  f.store.openDeleteOne(sessionId, 'A')
  let current = dialog()
  impact(current) // The real component starts the preview request.
  assert.equal(f.state().deletionPreviews[sessionId].loading, true)
  assert.equal(confirmButton(dialog()).props.disabled, false, 'session-only deletion remains available during loading')
  f.store.setDeleteScope('generated')
  assert.equal(confirmButton(dialog()).props.disabled, true, 'broad cleanup stays blocked before the preview is ready')
  await flush()
  assert.deepEqual(f.requests[0], { action: 'delete-preview', body: { sessionIds: [sessionId] } })

  current = dialog()
  impact(current)
  assert.equal(f.state().deletionPreviews[sessionId].data.token, `preview-${sessionId}`)
  assert.equal(confirmButton(current).props.disabled, true, 'selected generated unknown/error inventory blocks cleanup')
  const inputs = scopeInputs(current)
  inputs.find(input => input.props.value === 'generated').props.onChange({ target: { checked: false } })
  const attachments = scopeInputs(dialog())
  attachments.find(input => input.props.value === 'attachments').props.onChange({ target: { checked: true } })
  current = dialog()
  assert.equal(f.state().deleteReq.deletionScope, 'attachments')
  assert.equal(confirmButton(current).props.disabled, false, 'unknown/error generated content does not block attachments-only cleanup')
  assert.equal(confirmButton(current).props.children, 'deleteScope.action.files {"count":1}')
  confirmButton(current).props.onClick()
  await flush()
  assert.deepEqual(f.state().deleteReq.activity, activity)
  const retry = dialog()
  assert.match(retry.props.title, /deleteOne.stopTitle/)
  assert.equal(confirmButton(retry).props.children, 'deleteScope.stopPrefix {}deleteScope.action.files {"count":1}')
  confirmButton(retry).props.onClick()
  await flush()
  assert.deepEqual(f.requests, [
    { action: 'delete-preview', body: { sessionIds: [sessionId] } },
    { action: 'delete', body: { sessionId, deletionScope: 'attachments', previewToken: `preview-${sessionId}` } },
    { action: 'delete', body: { sessionId, deletionScope: 'attachments', previewToken: `preview-${sessionId}`, stopActivity: true } },
  ])
  assert.equal(f.state().deleteReq, null)
  assert.equal(f.state().error, null)
})

test('batch-delete dialog previews selected sessions, uses checkbox scope, and forwards each token', async () => {
  const ids = ['session-a', 'session-b']
  const previewGroup = id => ({
    sessionId: id, title: id,
    files: [
      { source: 'attachments', id: `upload-${id}`, name: 'upload.txt', disposition: 'candidate' },
      { source: 'artifacts', id: `artifact-${id}`, name: 'artifact.txt', disposition: 'unknown' },
    ],
    errors: [{ source: 'artifacts', reason: 'artifact inventory unreadable' }],
    backups: [], token: `token-${id}`, expiresAt: Date.now() + 60_000,
  })
  const f = fixture(async action => {
    if (action === 'delete-preview') return { preview: { groups: ids.map(previewGroup), errors: [] } }
    assert.equal(action, 'delete')
    return { deleted: { deleted: true, deletionScope: 'attachments' } }
  })
  f.set({ ids })
  f.store.openDialog('confirmDelete')
  const render = f.render('ConfirmDeleteDialog')
  const renderImpact = f.render('DeletionImpact', true)
  const props = { open: true, t: translate, actions: f.actions }
  const dialog = () => render(props)
  const impact = tree => {
    const child = nodes(tree.props.children).find(node => node.type?.name === 'DeletionImpact')
    assert.ok(child, 'batch confirmation includes its real impact component')
    return renderImpact(child.props)
  }
  const scopeInputs = tree => {
    const scope = nodes(tree.props.children).find(node => node.props.name === 'batch-deletionScope')
    assert.ok(scope)
    return nodes(scope.type(scope.props)).filter(node => node.props.type === 'checkbox')
  }
  let current = dialog()
  impact(current)
  assert.equal(confirmButton(dialog()).props.disabled, false, 'session-only batch action is not blocked by the still-loading preview')
  f.store.setBatchDeleteScope('generated')
  assert.equal(confirmButton(dialog()).props.disabled, true, 'selected unknown source and errors disable the broad batch action')
  await flush()
  current = dialog()
  impact(current)
  assert.equal(f.requests.length, 1)
  assert.deepEqual(f.requests[0], { action: 'delete-preview', body: { sessionIds: ids } })
  assert.equal(confirmButton(current).props.disabled, true)
  const generated = scopeInputs(current).find(input => input.props.value === 'generated')
  generated.props.onChange({ target: { checked: false } })
  scopeInputs(dialog()).find(input => input.props.value === 'attachments').props.onChange({ target: { checked: true } })
  current = dialog()
  assert.equal(f.state().batchDeleteScope, 'attachments')
  assert.equal(confirmButton(current).props.disabled, false, 'unselected unknown and error categories do not block')
  assert.equal(confirmButton(current).props.children, 'deleteScope.batchFilesAction {"count":2,"files":2}')
  confirmButton(current).props.onClick()
  await flush()
  assert.deepEqual(f.requests, [
    { action: 'delete-preview', body: { sessionIds: ids } },
    { action: 'delete', body: { sessionId: ids[0], deletionScope: 'attachments', previewToken: `token-${ids[0]}` } },
    { action: 'delete', body: { sessionId: ids[1], deletionScope: 'attachments', previewToken: `token-${ids[1]}` } },
  ])
  assert.deepEqual(f.state().ids, [])
  assert.equal(f.state().error, null)
})

test('healthy empty deletion previews omit file controls and impact prose', () => {
  const f = fixture(async () => ({}))
  f.store.openDeleteOne('empty', 'Empty session')
  f.set({ deletionPreviews: { empty: { loading: false, error: null, data: {
    sessionId: 'empty', files: [], errors: [], backups: [], token: 'empty-token', expiresAt: Date.now() + 60_000,
  } } } })
  const dialog = f.render('DeleteOneDialog')({ open: true, t: translate, actions: f.actions })
  const options = nodes(dialog.props.children).find(node => node.props.name === 'single-deletionScope')
  assert.equal(options.type(options.props), null)
  const impact = nodes(dialog.props.children).find(node => node.type?.name === 'DeletionImpact')
  assert.equal(f.render('DeletionImpact')(impact.props), null)
  assert.equal(confirmButton(dialog).props.disabled, false)
  assert.equal(confirmButton(dialog).props.children, 'deleteScope.action.session {}')
})

test('unknown file dispositions remain visible and retryable despite stale missing or backup-only statuses', () => {
  const f = fixture(async () => ({}))
  const files = ['missing', 'backup-only'].map(status => ({ source: 'artifacts', id: status, name: `${status}.txt`, status, disposition: 'unknown' }))
  f.set({ deletionPreviews: { uncertain: { loading: false, error: null, data: {
    sessionId: 'uncertain', files, errors: [], backups: [], token: 'token', expiresAt: Date.now() + 60_000,
  } } } })
  const tree = f.render('DeletionImpact')({ sessionIds: ['uncertain'], scope: 'generated', t: translate, actions: f.actions })
  assert.equal(nodes(tree).filter(node => node.type === 'li').length, 2)
  assert.ok(nodes(tree).filter(node => node.type === 'li').every(node => node.props['data-decision'] === 'unknown'))
  assert.match(textOf(tree), /deleteImpact\.partial/)
  assert.ok(nodes(tree).some(node => node.props.children === 'deleteImpact.retry {}'))
})

test('single and batch confirmation re-read the latest scope when a selected file category disappears', async () => {
  for (const batch of [false, true]) {
    const ids = batch ? ['first', 'second'] : ['first']
    const f = fixture(async action => { assert.equal(action, 'delete'); return { deleted: { deleted: true } } })
    const group = id => ({ loading: false, error: null, data: { sessionId: id,
      files: [{ source: 'attachments', id: 'upload', disposition: 'candidate' }, { source: 'generated', id: 'created', disposition: 'candidate' }],
      errors: [], backups: [], token: `token-${id}`, expiresAt: Date.now() + 60_000,
    } })
    if (batch) { f.set({ ids }); f.store.openDialog('confirmDelete'); f.store.setBatchDeleteScope('all') }
    else { f.store.openDeleteOne(ids[0], 'First'); f.store.setDeleteScope('all') }
    f.set({ deletionPreviews: Object.fromEntries(ids.map(id => [id, group(id)])) })
    const render = f.render(batch ? 'ConfirmDeleteDialog' : 'DeleteOneDialog')
    const props = { open: true, t: translate, actions: f.actions }
    const staleConfirm = confirmButton(render(props))
    f.set({ deletionPreviews: Object.fromEntries(ids.map(id => {
      const entry = group(id); entry.data.files = entry.data.files.filter(file => file.source === 'attachments'); return [id, entry]
    })) })
    const options = nodes(render(props).props.children).find(node => node.props.name === (batch ? 'batch-deletionScope' : 'single-deletionScope'))
    assert.deepEqual(nodes(options.type(options.props)).filter(node => node.props.type === 'checkbox').map(node => node.props.value), ['attachments'])
    staleConfirm.props.onClick()
    await flush()
    assert.deepEqual(f.requests, ids.map(id => ({ action: 'delete', body: { sessionId: id, deletionScope: 'attachments', previewToken: `token-${id}` } })))
  }
})

test('deletion impact shows a concise incomplete warning and keeps technical reasons collapsed', () => {
  const sessionId = 'session-partial-impact'
  const technicalReason = 'technical backup-reference trace'
  const f = fixture(async () => ({}))
  f.set({ deletionPreviews: { [sessionId]: { loading: false, error: null, data: {
    sessionId, title: 'Partial session',
    files: [{
      source: 'attachments', id: 'upload', name: 'upload.txt', disposition: 'retained',
      reasonCode: 'final-backup-reference', reason: technicalReason,
    }],
    errors: [{ source: 'delivered', reason: 'delivery inventory unreadable' }],
    backups: null, token: 'partial-token', expiresAt: Date.now() + 60_000,
  } } } })
  const tree = f.render('DeletionImpact')({
    sessionIds: [sessionId], scope: 'attachments', t: key => key, actions: f.actions,
  })
  assert.match(textOf(tree), /deleteImpact\.partial/)
  assert.doesNotMatch(textOf(tree), /deleteImpact\.(?:summary|partialSummary|backupPolicy|backupCount|candidateNote)/)
  const issueDetails = nodes(tree).find(node => node.type === 'details' && textOf(node).includes('delivery inventory unreadable'))
  assert.ok(issueDetails, 'technical inventory errors remain available in a disclosure')
  assert.equal(Object.hasOwn(issueDetails.props, 'open'), false)
  const item = nodes(tree).find(node => node.type === 'li')
  assert.equal(item.children.find(node => node?.type === 'p' && node.props.className === 'dshsb-impact-decision').children[0], 'deleteImpact.decision.retained')
  assert.equal(item.children.find(node => node?.type === 'p' && node.children[0] === 'deleteImpact.reason.final-backup-reference').children[0], 'deleteImpact.reason.final-backup-reference')
  const diagnostics = item.children.find(node => node?.type === 'details' && node.props.className === 'dshsb-impact-diagnostics')
  assert.ok(diagnostics, 'original technical reason is available in a disclosure')
  assert.match(textOf(diagnostics), /technical backup-reference trace/)
  assert.ok(!item.children.some(node => node?.type === 'p' && node.children.includes(technicalReason)), 'technical detail is not shown as the normal reason')
})

test('an expired preview at click time forces a read and requires a second explicit confirmation', async () => {
  const sessionId = 'session-preview-expires-between-render-and-confirm'
  const freshGroup = token => ({ sessionId, title: 'A', files: [{ source: 'attachments', id: 'upload', disposition: 'candidate' }], errors: [], backups: [], token, expiresAt: Date.now() + 60_000 })
  const f = fixture(async action => {
    if (action === 'delete-preview') return { preview: { groups: [freshGroup('fresh-token')], errors: [] } }
    assert.equal(action, 'delete')
    return { deleted: { deleted: true } }
  })
  f.store.openDeleteOne(sessionId, 'A')
  f.store.setDeleteScope('attachments')
  f.set({ deletionPreviews: { [sessionId]: { loading: false, error: null, data: freshGroup('rendered-token') } } })
  const render = f.render('DeleteOneDialog')
  const props = { open: true, t: translate, actions: f.actions }
  const staleRenderConfirm = confirmButton(render(props))
  f.set({ deletionPreviews: { [sessionId]: { loading: false, error: null, data: {
    ...freshGroup('rendered-token'), expiresAt: Date.now() - 1,
  } } } })
  staleRenderConfirm.props.onClick()
  await flush()
  assert.deepEqual(f.requests, [{ action: 'delete-preview', body: { sessionIds: [sessionId] } }])
  assert.equal(f.store.getSnapshot().deletionPreviews[sessionId].data.token, 'fresh-token')
  assert.ok(f.state().deleteReq, 'a fresh preview alone cannot trigger deletion')
  assert.equal(confirmButton(render(props)).props.disabled, false)
  confirmButton(render(props)).props.onClick()
  await flush()
  assert.deepEqual(f.requests, [
    { action: 'delete-preview', body: { sessionIds: [sessionId] } },
    { action: 'delete', body: { sessionId, deletionScope: 'attachments', previewToken: 'fresh-token' } },
  ])
  assert.equal(f.state().deleteReq, null)
})

test('server preview-stale refusal invalidates the single preview until the user retries it', async () => {
  const sessionId = 'session-server-preview-stale'
  const group = token => ({ sessionId, title: 'A', files: [{ source: 'attachments', id: 'upload', disposition: 'candidate' }], errors: [], backups: [], token, expiresAt: Date.now() + 60_000 })
  let deletes = 0
  const f = fixture(async action => {
    if (action === 'delete-preview') return { preview: { groups: [group('refreshed-token')], errors: [] } }
    assert.equal(action, 'delete')
    if (++deletes === 1) throw Object.assign(new Error('preview invalidated'), { code: 'session-backup/preview-stale' })
    return { deleted: { deleted: true } }
  })
  f.store.openDeleteOne(sessionId, 'A')
  f.store.setDeleteScope('attachments')
  f.set({ deletionPreviews: { [sessionId]: { loading: false, error: null, data: group('old-token') } } })
  const render = f.render('DeleteOneDialog')
  const impactRender = f.render('DeletionImpact')
  const props = { open: true, t: translate, actions: f.actions }
  confirmButton(render(props)).props.onClick()
  await flush()
  assert.equal(f.state().deletionPreviews[sessionId].data, null)
  assert.equal(f.state().deletionPreviews[sessionId].error, 'deleteImpact.changed {}')
  let current = render(props)
  assert.equal(confirmButton(current).props.disabled, true)
  assert.match(textOf(current.props.children), /deleteImpact.changed/)
  const impactNode = nodes(current.props.children).find(node => node.type?.name === 'DeletionImpact')
  const impact = impactRender(impactNode.props)
  assert.ok(nodes(impact).some(node => node.props.children === 'deleteImpact.retry {}'))
  nodes(impact).find(node => node.props.children === 'deleteImpact.retry {}').props.onClick()
  await flush()
  assert.equal(f.state().deletionPreviews[sessionId].data.token, 'refreshed-token')
  assert.equal(deletes, 1, 'retrying the preview itself does not repeat deletion')
  confirmButton(render(props)).props.onClick()
  await flush()
  assert.equal(deletes, 2)
  assert.deepEqual(f.requests, [
    { action: 'delete', body: { sessionId, deletionScope: 'attachments', previewToken: 'old-token' } },
    { action: 'delete-preview', body: { sessionIds: [sessionId] } },
    { action: 'delete', body: { sessionId, deletionScope: 'attachments', previewToken: 'refreshed-token' } },
  ])
})

test('single-delete success includes cache and temporary-file cleanup warnings', async () => {
  const f = fixture(async () => ({ deleted: {
    cleanup: { removed: 1, failed: [{ reason: 'file changed' }] }, warnings: ['cache unavailable'],
  } }))
  f.store.openDeleteOne('session-a', 'A')
  const dialog = f.render('DeleteOneDialog', true)({ open: true, t: translate, actions: f.actions })
  confirmButton(dialog).props.onClick()
  await flush()
  assert.equal(f.state().deleteReq, null)
  assert.deepEqual(plain(f.state().status), {
    key: 'status.deletedCleanupPending', params: { title: 'A', count: 1 },
    details: [
      { key: 'status.deleteWarning', params: { message: 'cache unavailable' } },
      { key: 'status.artifactsCleaned', params: { count: 1, bytes: '0 B' } },
      { key: 'status.artifactsFailed', params: { count: 1, message: 'file changed' } },
    ],
  })
  assert.deepEqual(f.refreshes, ['refreshList', 'session-a'])
})

test('single delete totals uploaded copies and explains retention without a cleanup error', async () => {
  const f = fixture(async () => ({ deleted: {
    cleanup: { removed: 1, failed: [] },
    attachments: { removed: 2, bytes: 2048, retained: 3, deferred: 1, failed: [] },
  } }))
  f.store.openDeleteOne('session-a', 'A')
  confirmButton(f.render('DeleteOneDialog', true)({ open: true, t: translate, actions: f.actions })).props.onClick()
  await flush()
  assert.deepEqual(f.state().status, {
    key: 'status.deletedOneCleaned', params: { title: 'A', count: 3 }, details: [
      { key: 'status.artifactsCleaned', params: { count: 1, bytes: '0 B' } },
      { key: 'status.attachmentsCleaned', params: { count: 2, bytes: '2.0 KB' } },
      { key: 'status.attachmentsRetained', params: { count: 3 } },
      { key: 'status.attachmentsDeferred', params: { count: 1 } },
    ],
  })
  assert.equal(f.state().error, null)
  assert.equal(f.state().deleteReq, null)
})

test('single delete explicitly warns about attachment failures after the session is deleted', async () => {
  const f = fixture(async () => ({ deleted: { attachments: {
    removed: 0, bytes: 0, retained: 1, deferred: 0, failed: [{ id: 'upload', reason: 'candidate changed' }],
  } } }))
  f.store.openDeleteOne('session-a', 'A')
  confirmButton(f.render('DeleteOneDialog', true)({ open: true, t: translate, actions: f.actions })).props.onClick()
  await flush()
  assert.equal(f.state().status.key, 'status.deletedCleanupPending')
  assert.deepEqual(f.state().status.details.at(-1), {
    key: 'status.attachmentsFailed', params: { count: 1, message: 'candidate changed' },
  })
  assert.equal(f.state().deleteReq, null)
  const warning = nodes(f.render('FooterActions')({ t: translate, actions: f.actions }))
    .find(node => node.props.role === 'alert')
  assert.equal(warning.props.className, 'dshsb-error')
  assert.match(textOf(warning), /candidate changed/)
  assert.deepEqual(f.refreshes, ['refreshList', 'session-a'])
})

test('session file details stay lazy, reuse unchanged cached rows, and nested path toggles do not reload the session', async () => {
  let fingerprint = 'inventory-v1'
  const f = fixture(async (action, body) => {
    assert.equal(action, 'cleanup-files')
    assert.equal(body.sessionId, 'session-a')
    return { files: [{ source: 'artifacts', id: 'file-id', name: 'report.txt', kind: 'artifact', bytes: 20, status: 'registered', available: true, paths: ['/fixture/report.txt'] }], errors: [], fingerprint }
  })
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session title', count: 1, bytes: 20, fingerprint }, desktop: { available: true }, t: translate, actions: f.actions }
  let tree = render(props)
  assert.equal(f.requests.length, 0)
  assert.match(textOf(tree), /Session title/)
  const expand = nodes(tree).find(node => node.props.className === 'dshsb-session-toggle')
  assert.equal(expand.props['aria-expanded'], false)
  expand.props.onClick()
  render(props)
  await flush()
  tree = render(props)
  assert.match(textOf(tree), /report.txt/)
  assert.equal(f.requests.length, 1)
  assert.equal(nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props['aria-expanded'], true)
  assert.equal(tree.props.onToggle, undefined, 'Nested diagnostics or path choices cannot trigger a session reload')
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props)
  await flush()
  tree = render(props)
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  tree = render(props)
  assert.match(textOf(tree), /report.txt/, 'cached rows remain visible as the same session is reopened')
  await flush()
  assert.equal(f.requests.length, 1, 'reopening without an inventory revision reuses the previous response')
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props)
  tree = render({ ...props, revision: 1 })
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  tree = render({ ...props, revision: 1 })
  assert.match(textOf(tree), /report.txt/, 'an inventory refresh with the same summary keeps cached details')
  await flush()
  assert.equal(f.requests.length, 1, 'unchanged inventory summary does not trigger another detail request')
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render({ ...props, revision: 1 })
  fingerprint = 'inventory-v2'
  const changedProps = { ...props, revision: 2, group: { ...props.group, fingerprint } }
  tree = render(changedProps)
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(changedProps)
  await flush()
  assert.equal(f.requests.length, 2, 'a changed server fingerprint refetches details even when counts and bytes match')
  render({ ...changedProps, detailRevision: 1 })
  await flush()
  assert.equal(f.requests.length, 3, 'a cleanup result advances the detail revision and forces revalidation')
})

test('a failed file-details refresh keeps the last successful rows visible', async () => {
  let calls = 0
  const f = fixture(async () => {
    calls += 1
    if (calls > 1) throw new Error('refresh unavailable')
    return { files: [{ source: 'artifacts', id: 'file-id', name: 'known-report.txt', kind: 'artifact', bytes: 20, status: 'registered', available: true, paths: ['/fixture/report.txt'] }], errors: [], fingerprint: 'v1' }
  })
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session', count: 1, bytes: 20, fingerprint: 'v1' }, revision: 0, desktop: {}, t: translate, actions: f.actions }
  let tree = render(props)
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props); await flush(); tree = render(props)
  assert.match(textOf(tree), /known-report.txt/)
  const changedProps = { ...props, group: { ...props.group, fingerprint: 'v2' }, revision: 1 }
  render(changedProps); await flush(); tree = render(changedProps)
  assert.match(textOf(tree), /known-report.txt/, 'the previous successful response is retained after a failed refresh')
  assert.match(textOf(tree), /refresh unavailable/)
  assert.equal(calls, 2)
})

test('path choices keep default open, reveal and copy without listing applications', async () => {
  const f = fixture(async () => ({ opened: true }))
  const render = f.render('CleanupFilePath', true)
  const props = { file: { source: 'artifacts', id: 'file-id', available: true }, path: '/fixture/report.txt', sessionId: 'session-a', desktop: { available: true, fileManager: 'finder' }, t: translate, actions: f.actions }
  let tree = render(props)
  assert.equal(f.requests.length, 0)
  nodes(tree).find(node => node.props.className === 'dshsb-path-trigger').props.onClick()
  tree = render(props)
  await flush()
  tree = render(props)
  assert.deepEqual(f.requests, [], 'Expanding path actions does not request an application list')
  assert.equal(nodes(tree).some(node => node.type === 'select'), false)
  assert.equal(nodes(tree).some(node => node.props.key === 'selected-application'), false)
  for (const [key, action] of [['default', 'open'], ['reveal', 'reveal']]) {
    nodes(tree).find(node => node.props.key === key).props.onClick()
    await flush()
    assert.equal(f.requests.at(-1).body.action, action)
    tree = render(props)
  }
  nodes(tree).find(node => node.props.key === 'copy').props.onClick()
  await flush()
  assert.deepEqual(f.clipboard, ['/fixture/report.txt'])
  assert.equal(f.requests.length, 2)
})

test('unavailable files or Host desktop keep copying available and hide native actions', async () => {
  for (const [available, desktop] of [[false, true], [true, false]]) {
    const f = fixture(async () => { throw new Error('Native request must not run') })
    const props = { file: { source: 'artifacts', id: 'missing', available }, path: '/fixture/missing.txt', sessionId: 'session-a', desktop: { available: desktop }, t: translate, actions: f.actions }
    const render = f.render('CleanupFilePath', true)
    let tree = render(props)
    nodes(tree).find(node => node.props.className === 'dshsb-path-trigger').props.onClick()
    tree = render(props)
    await flush()
    assert.equal(f.requests.length, 0)
    assert.equal(nodes(tree).some(node => node.props.key === 'default'), false)
    nodes(tree).find(node => node.props.key === 'copy').props.onClick()
    await flush()
    assert.deepEqual(f.clipboard, ['/fixture/missing.txt'])
  }
})

test('a failed native gesture shows an inline error instead of reporting success', async () => {
  const f = fixture(async () => { throw new Error('Registered file changed; refresh') })
  const render = f.render('CleanupFilePath', true)
  const props = { file: { source: 'artifacts', id: 'id', available: true }, path: '/fixture/file.txt', sessionId: 'session-a', desktop: { available: true }, t: translate, actions: f.actions }
  let tree = render(props)
  nodes(tree).find(node => node.props.className === 'dshsb-path-trigger').props.onClick()
  tree = render(props)
  nodes(tree).find(node => node.props.key === 'reveal').props.onClick()
  await flush()
  const result = render(props)
  assert.match(textOf(result), /Registered file changed/)
  assert.doesNotMatch(textOf(result), /cleanup.revealed/)
  assert.ok(nodes(result).some(node => node.props.role === 'alert'))
})

test('unreadable inventories never claim that no registered files exist', async () => {
  const f = fixture(async action => action === 'cleanup-inventory'
    ? { groups: [], errors: [{ source: 'artifacts', reason: 'ledger unreadable' }], desktop: { available: false } }
    : { files: [], errors: [{ source: 'artifacts', reason: 'ledger unreadable' }] })
  const renderInventory = f.render('CleanupFileInventory', true)
  const props = { revision: 0, t: translate, actions: f.actions }
  renderInventory(props)
  await flush()
  const inventory = renderInventory(props)
  assert.match(textOf(inventory), /ledger unreadable/)
  assert.doesNotMatch(textOf(inventory), /cleanup.filesEmpty/)
  const renderSession = f.render('CleanupSessionFiles', true)
  const sessionProps = { group: { sessionId: 'session-a', count: 1, bytes: 1 }, t: translate, actions: f.actions }
  const session = renderSession(sessionProps)
  nodes(session).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  renderSession(sessionProps)
  await flush()
  const loaded = renderSession(sessionProps)
  assert.match(textOf(loaded), /ledger unreadable/)
  assert.doesNotMatch(textOf(loaded), /cleanup.filesGone/)
})

test('normal retained-upload reasons do not use an error style', async () => {
  const f = fixture(async () => ({ files: [{ source: 'attachments', id: 'image:hash', name: 'photo.png', kind: 'image', status: 'referenced', reason: 'Still referenced', bytes: 20, paths: [] }], errors: [] }))
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', count: 1, bytes: 20 }, t: translate, actions: f.actions }
  const tree = render(props)
  nodes(tree).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props)
  await flush()
  const result = render(props)
  const reason = nodes(result).find(node => textOf(node) === 'Still referenced')
  assert.ok(reason)
  assert.notEqual(reason.props.className, 'dshsb-error')
  assert.match(textOf(result), /cleanup.fileStatus.referenced/)
})

test('opening backups selects history and exposes only history and file-details views', () => {
  const f = fixture(async () => ({}))
  f.store.openDialog('backups')
  f.store.setBackupView('files')
  f.store.closeDialog()
  f.store.openDialog('backups')
  assert.equal(f.state().backupView, 'backups', 'each opening starts at backup history')
  const render = f.render('BackupsDialog')
  const props = { open: true, t: translate, actions: f.actions }
  const panel = (tree, id) => nodes(tree.props.children).find(node => node.props.id === id)
  const buttons = tree => nodes(tree.props.children).filter(node => node.props.className === 'dshsb-cleanup-view')
  let dialog = render(props)
  assert.equal(dialog.props.className, 'dshsb-cleanup-dialog')
  assert.equal(dialog.props.contentClassName, 'dshsb-cleanup')
  assert.deepEqual(buttons(dialog).map(button => button.props.key), ['backups', 'files', 'operations'])
  assert.deepEqual(buttons(dialog).map(button => button.props['aria-controls']), ['dshsb-backups-backups', 'dshsb-backups-files', 'dshsb-backups-operations'])
  assert.deepEqual(buttons(dialog).map(button => button.props['aria-pressed']), [true, false, false])
  assert.equal(panel(dialog, 'dshsb-backups-backups').props.hidden, false)
  assert.equal(panel(dialog, 'dshsb-backups-files').props.hidden, true)
  assert.equal(panel(dialog, 'dshsb-backups-settings'), undefined)
  buttons(dialog).find(button => button.props.key === 'files').props.onClick()
  dialog = render(props)
  assert.equal(f.state().backupView, 'files')
  assert.deepEqual(buttons(dialog).map(button => button.props['aria-pressed']), [false, true, false])
  assert.equal(panel(dialog, 'dshsb-backups-backups').props.hidden, true)
  assert.equal(panel(dialog, 'dshsb-backups-files').props.hidden, false)
  f.store.setBackupView('settings')
  assert.equal(f.state().backupView, 'files', 'settings remain outside the backup manager')
  assert.deepEqual(f.requests, [])
})

test('backup library scan announces concise progress and completion outside the static detail panel', () => {
  const f = fixture(async () => ({}))
  f.set({ backups: [], backupsLoading: false, backupHealthLoading: true, backupHealthScan: null })
  const render = f.render('BackupsDialog')
  const dialog = () => render({ open: true, t: translate, actions: f.actions }).props.children
  const healthPanel = tree => {
    const element = nodes(tree).find(node => node.type === f.context.BackupHealthPanel)
    assert.ok(element, 'the health panel is part of the backup view')
    return element.type(element.props)
  }
  let tree = dialog()
  let live = nodes(tree).find(node => node.props.className === 'dshsb-visually-hidden' && node.props.role === 'status')
  assert.match(textOf(live), /healthScanning/)
  assert.equal(live.props['aria-live'], 'polite')
  assert.equal(live.props['aria-atomic'], true)
  assert.equal(healthPanel(tree), null, 'clearing old results avoids mistaking them for the running scan')
  let scanButton = nodes(tree).find(node => node.props.key === 'health-scan')
  assert.equal(scanButton.props.disabled, true)

  const scan = { status: 'limited', rootStatus: 'present', scannedAt: '2026-12-01T00:00:00Z',
    summary: { discovered: 3, healthy: 1, limited: 1, invalid: 1, unreadable: 0, pending: 0, issues: 0 },
    backups: [{ path: '/root/one', status: 'limited', errors: [] }], issues: [] }
  f.set({ backupHealthLoading: false, backupHealthScan: scan })
  tree = dialog()
  live = nodes(tree).find(node => node.props.className === 'dshsb-visually-hidden' && node.props.role === 'status')
  assert.match(textOf(live), /healthAnnounced/)
  assert.match(textOf(live), /3/)
  const staticPanel = healthPanel(tree)
  assert.equal(staticPanel.props.role, undefined, 'the detailed statistics and issue list are not live-broadcast')
  assert.equal(nodes(staticPanel).some(node => node.props.role === 'status'), false)
  const healthDetails = nodes(staticPanel).find(node => node.props.className === 'dshsb-backup-health-details')
  assert.ok(healthDetails)
  assert.equal(Object.hasOwn(healthDetails.props, 'open'), false)
  scanButton = nodes(tree).find(node => node.props.key === 'health-scan')
  assert.equal(scanButton.props.disabled, false)

  f.set({ backupHealthScan: { error: 'scan unavailable' } })
  tree = dialog()
  assert.equal(nodes(healthPanel(tree)).some(node => node.props.role === 'alert'), true)
})

test('backup disclosure summaries and restore retention control have 44px touch targets', () => {
  assert.match(stylesheet, /\.dshsb-backup-metadata > summary, \.dshsb-verification-details > summary \{[^}]*min-height: 44px;/)
  assert.match(stylesheet, /\.dshsb-backup-health-details > summary \{[^}]*min-height: 44px;/)
  assert.match(stylesheet, /\.dshsb-restore-keep \{[^}]*min-height: 44px;/)
  assert.match(stylesheet, /@media \(max-width: 360px\)[^}]*first-child \{ flex-basis: 100%; \}/)
})

test('operation history lists operation metadata, checks state, and exposes only granted follow-up retries', async () => {
  const operation = { operationId: 'op-history-1', kind: 'delete', sessionId: 'session-history-fixture', stage: 'delete-log-removed',
    authorization: { deletionScope: 'all', stopActivity: true, previewToken: 'must-not-render' },
    status: 'failed', createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:01:00Z' }
  const assessment = { status: 'completed', summary: '会话日志已确认删除', canRetryCaches: true, canRetryAttachment: false, canRecoverBackup: true }
  const f = fixture(async action => action === 'operation-check' ? { operation, assessment }
    : action === 'operation-retry' ? { operation: { ...operation, stage: 'delete-caches-complete' }, assessment: { ...assessment, canRetryCaches: false, canRecoverBackup: false } }
      : { operations: [operation], errors: [] })
  f.set({ operations: [operation] })
  const component = f.render('OperationHistory')
  const dialog = () => component({ t: translate, actions: f.actions })
  let tree = dialog()
  assert.match(textOf(tree), /op-history-1/)
  assert.match(textOf(tree), /delete-log-removed|operations.stage.delete-log-removed/)
  assert.match(textOf(tree), /deleteScope.all|Delete session, uploaded attachments/)
  assert.match(textOf(tree), /operations.stopActivity/)
  assert.doesNotMatch(textOf(tree), /must-not-render/, 'do not show any token even if a legacy DTO carries one')
  const buttons = () => nodes(dialog()).filter(node => node.type === 'Button')
  assert.deepEqual(buttons().map(node => node.props.children), ['operations.refresh {}', 'operations.check {}'],
    'a retry is hidden until the Host has assessed the operation')
  buttons().find(node => String(node.props.children).startsWith('operations.check')).props.onClick()
  await flush()
  tree = dialog()
  assert.match(textOf(tree), /会话日志已确认删除/)
  assert.deepEqual(buttons().map(node => node.props.children), [
    'operations.refresh {}', 'operations.check {}', 'operations.retryCaches {}', 'operations.recoverBackup {}',
  ])
  assert.deepEqual(f.requests.map(request => request.action), ['operation-check'])
  buttons().find(node => String(node.props.children).startsWith('operations.retryCaches')).props.onClick()
  await flush()
  assert.deepEqual(f.requests.map(request => request.action), ['operation-check', 'operation-retry'])
  assert.deepEqual(f.refreshes, ['refreshList'])
})

test('unreadable operation records remain visible beside readable rows', () => {
  const operation = { operationId: 'op-good', kind: 'restore', path: 'backup/path', stage: 'restore-attached', status: 'completed' }
  const f = fixture(async () => ({}))
  f.set({ operations: [operation], operationsReadErrors: [{ operationId: 'op-bad', reason: 'invalid record' }] })
  const tree = f.render('OperationHistory')({ t: translate, actions: f.actions })
  assert.match(textOf(tree), /op-good/)
  assert.match(textOf(tree), /invalid record/)
})

test('backup rows let the user retain a backup after restore and request a content verification', async () => {
  const path = 'session-verify/backup'
  const backup = { path, title: 'Fixture', restorable: true, payloads: { generated: false, artifacts: false, attachments: false } }
  const verification = { path, sessionId: 'session-verify', verifiedAt: '2026-12-01T00:00:00Z', status: 'limited',
    checks: { logs: { status: 'healthy' }, generated: { status: 'unverified', legacy: true } }, errors: [{ part: 'generated', reason: 'legacy manifest unavailable' }] }
  const f = fixture(async action => action === 'verify' ? { verification } : { restored: { backupConsumed: false } })
  f.set({ backups: [backup] })
  const row = () => f.render('BackupRow')({ backup, pending: false, t: translate, actions: f.actions })
  let tree = row()
  const keep = nodes(tree).find(node => node.props.name === 'keepBackup')
  assert.equal(keep.props.checked, false, 'keeping a backup defaults off for compatibility')
  const metadata = nodes(tree).find(node => node.props.className === 'dshsb-backup-metadata')
  assert.ok(metadata, 'version and payload declarations are grouped into a disclosure')
  assert.equal(Object.hasOwn(metadata.props, 'open'), false, 'secondary metadata is collapsed by default')
  assert.ok(nodes(metadata).some(node => textOf(node).includes('dialog.backups.version')))
  assert.equal(nodes(metadata).includes(keep), false, 'the restore-retention control stays visible outside the disclosure')
  const initialActions = nodes(tree).filter(node => node.type === 'Button')
  assert.deepEqual(initialActions.map(node => node.props.key), ['restore', 'verify', 'remove'])
  assert.equal(initialActions[0].props.variant, 'primary')
  assert.equal(initialActions[1].props.variant, 'outline')
  assert.equal(initialActions[2].props.variant, 'outline')
  assert.equal(initialActions[2].props.className, 'dshsb-danger')
  keep.props.onChange({ target: { checked: true } })
  const verify = () => nodes(row()).find(node => node.props.key === 'verify')
  verify().props.onClick()
  await flush()
  tree = row()
  assert.match(textOf(tree), /verification.limited/)
  assert.match(textOf(tree), /legacy manifest unavailable/)
  const summary = nodes(tree).find(node => node.props.role === 'status' && textOf(node).includes('verification.limited'))
  assert.ok(summary, 'the latest verification outcome remains visible')
  const verificationDetails = nodes(tree).find(node => node.props.className === 'dshsb-verification-details')
  assert.ok(verificationDetails)
  assert.equal(nodes(verificationDetails).includes(summary), false, 'verification outcome stays visible outside detail disclosure')
  assert.equal(Object.hasOwn(verificationDetails.props, 'open'), false, 'individual checks are collapsed by default')
  assert.deepEqual(f.requests, [{ action: 'verify', body: { path } }])
  nodes(tree).find(node => node.props.key === 'restore').props.onClick()
  await flush()
  assert.equal(f.wireRequests[1].body.keepBackup, true)
  assert.match(f.wireRequests[1].body.operationId, /^op-[0-9a-f-]{36}$/i)
})

test('backup rows keep invalid verification alerts visible and fold their detailed reasons', async () => {
  const path = 'session-invalid/backup'
  const backup = { path, title: 'Invalid fixture', restorable: true }
  const verification = { path, sessionId: 'session-invalid', verifiedAt: '2026-12-01T00:00:00Z', status: 'invalid',
    checks: { logs: { status: 'invalid', reason: 'digest mismatch' } }, errors: [{ part: 'logs', reason: 'digest mismatch' }] }
  const f = fixture(async action => action === 'verify' ? { verification } : {})
  f.set({ backups: [backup] })
  const row = () => f.render('BackupRow')({ backup, pending: false, t: translate, actions: f.actions })
  nodes(row()).find(node => node.props.key === 'verify').props.onClick()
  await flush()
  const tree = row()
  const summary = nodes(tree).find(node => node.props.role === 'alert' && textOf(node).includes('verification.invalid'))
  assert.ok(summary, 'an invalid result stays visible as an alert')
  assert.doesNotMatch(textOf(summary), /digest mismatch/)
  const details = nodes(tree).find(node => node.props.className === 'dshsb-verification-details')
  assert.ok(details)
  assert.equal(Object.hasOwn(details.props, 'open'), false)
  assert.match(textOf(details), /digest mismatch/)
})

test('cleanup settings retain their own dialog, read path and save-time close guard', async () => {
  const f = fixture(async () => ({ settings: { cleanupOnDelete: false, cleanupAttachmentsOnDelete: false, editable: true } }))
  const render = f.render('CleanupDialog', true)
  render({ open: false, t: translate, actions: f.actions })
  assert.deepEqual(f.requests, [])
  f.store.openDialog('cleanup')
  let dialog = render({ open: true, t: translate, actions: f.actions })
  await flush()
  assert.match(dialog.props.title, /^cleanup.viewSettings/)
  assert.equal(dialog.props.children.type, f.context.CleanupSettings)
  assert.deepEqual(f.requests, [{ action: 'cleanup-settings', body: undefined }])
  assert.equal(f.state().cleanupSettings.cleanupOnDelete, false)
  assert.equal(f.state().cleanupSettings.cleanupAttachmentsOnDelete, false)
  f.set({ cleanupSaving: true })
  dialog = render({ open: true, t: translate, actions: f.actions })
  assert.equal(dialog.props.footer.props.disabled, true)
  dialog.props.onClose()
  assert.equal(f.state().dialog, 'cleanup')
  f.set({ cleanupSaving: false })
  dialog.props.onClose()
  assert.equal(f.state().dialog, null)
})

test('cleanup layout uses a viewport-bounded wide dialog and one shrinkable scrolling content region', () => {
  const dialog = source.match(/\.dshsb-cleanup-dialog\[role="dialog"\] \{[^}]+\}/)?.[0]
  const content = source.match(/\.dshsb-cleanup \{[^}]+\}/)?.[0]
  assert.match(dialog ?? '', /780px/)
  assert.match(dialog ?? '', /max-height: calc\(100dvh - 48px\)/)
  assert.match(content ?? '', /min-height: 0/)
  assert.match(content ?? '', /overflow-y: auto/)
  assert.doesNotMatch(content ?? '', /68vh/)
  for (const selector of ['dshsb-file-records', 'dshsb-session-content', 'dshsb-path-options']) {
    const css = source.match(new RegExp(`\\.${selector} \\{[^}]+\\}`))?.[0]
    assert.ok(css)
    assert.doesNotMatch(css, /overflow(?:-y)?:\s*(auto|scroll)/, `${selector} must not introduce another scroll trap`)
  }
})


const removalFile = (id, sessionId = 'session-a', source = 'artifacts') => ({
  id, sessionId, source, name: `${id}.txt`, bytes: 10, sha256: '0'.repeat(64), paths: [`/fixture/${id}.txt`], kind: 'artifact', status: 'registered', available: true,
})
const removalPlan = (files, scope = 'selected') => ({ token: 'fixture-plan', scope, count: files.length, bytes: files.length * 10, files, expiresAt: Date.now() + 300_000 })
function selectRemoval(f, files) {
  f.store.openDialog('backups'); f.store.setBackupView('files')
  for (const file of files) {
    const group = files.filter(row => row.sessionId === file.sessionId)
    f.store.setCleanupFiles(file.sessionId, group)
  }
  for (const file of files) f.store.toggleCleanupFile(file, file.sessionId)
}

test('file selection is keyed by session/source/id and refreshing a session prunes only its stale entries', () => {
  const f = fixture(async () => ({}))
  const a = removalFile('same'), b = removalFile('same', 'session-b'), c = removalFile('same', 'session-a', 'attachments')
  selectRemoval(f, [a, b, c])
  assert.equal(f.state().cleanupSelection.length, 3)
  f.store.toggleCleanupFile(a, a.sessionId)
  assert.equal(f.state().cleanupSelection.length, 2)
  f.store.setCleanupFiles('session-a', [])
  assert.equal(f.state().cleanupSelection.length, 1)
  assert.equal(Object.values(f.state().cleanupLoadedFiles)[0].sessionId, 'session-b')
  f.store.clearCleanupSelection()
  assert.equal(f.state().cleanupSelection.length, 0)
})

test('inventory refresh prunes invisible selections and retires only confirmed missing detail caches', async () => {
  for (const errors of [[], [{ sessionId: 'session-b', source: 'attachments', reason: 'unreadable' }], [{ source: 'artifacts', reason: 'unavailable' }]]) {
    const a = removalFile('one'), b = removalFile('two', 'session-b')
    const groups = [a, b].map(file => ({ sessionId: file.sessionId, count: 1, bytes: 10, fingerprint: file.id }))
    let summary = { groups, errors: [], desktop: {} }
    const f = fixture(async action => { assert.equal(action, 'cleanup-inventory'); return summary })
    selectRemoval(f, [a, b])
    for (const file of [a, b]) f.store.setCleanupFileDetails(file.sessionId, { files: [file], errors: [] }, file.id, 0)
    const render = f.render('CleanupFileInventory', true)
    const props = { revision: 0, t: translate, actions: f.actions }
    render(props); await flush()
    let tree = render(props)
    assert.equal(f.state().cleanupSelection.length, 2)
    summary = { ...summary, groups: [groups[0]], errors }
    nodes(tree).find(node => node.type === 'button' && textOf(node).startsWith('cleanup.filesRefresh')).props.onClick()
    render(props); await flush(); tree = render(props)
    assert.deepEqual(Object.values(f.state().cleanupLoadedFiles).map(file => file.sessionId), ['session-a'])
    assert.equal(f.state().cleanupSelection.length, 1, 'hidden sessions cannot leave phantom selected files')
    assert.deepEqual(f.state().cleanupFileDetails['session-a'].payload.files, [a], 'the unchanged session keeps its previous details')
    assert.equal(Object.hasOwn(f.state().cleanupFileDetails, 'session-b'), errors.length > 0, 'read failures must not be treated as confirmed removal')
  }
})

test('selected preview sends only stable identifiers; cancel preserves selection without any delete request', async () => {
  const files = [removalFile('one'), removalFile('two', 'session-b')]
  const f = fixture(async () => ({ plan: removalPlan(files) }))
  selectRemoval(f, files)
  await f.actions.previewCleanupRemoval('selected')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: { scope: 'selected', items: files.map(({ sessionId, source, id }) => ({ sessionId, source, id })) } }])
  const before = f.state().cleanupSelection
  f.actions.cancelCleanupRemoval()
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.deepEqual(f.state().cleanupSelection, before)
  assert.equal(f.requests.length, 1)
})

test('all-files preview never derives its scope from loaded rows or automatic-cleanup switches', async () => {
  const f = fixture(async () => ({ plan: removalPlan([removalFile('unexpanded')], 'all') }))
  f.store.openDialog('backups'); f.store.setBackupView('files')
  f.set({ cleanupSettings: { cleanupOnDelete: false, cleanupAttachmentsOnDelete: false } })
  await f.actions.previewCleanupRemoval('all')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: { scope: 'all' } }])
  assert.equal(f.state().cleanupRemovalPlan.count, 1)
  assert.deepEqual(f.state().cleanupLoadedFiles, {})
})

test('confirmation requires acknowledgement, blocks repeats, and refreshes only after the confirmed result', async () => {
  const files = [removalFile('one')]
  const f = fixture(async action => action === 'cleanup-remove'
    ? { result: { removed: 1, bytes: 10, retained: 0, failed: [] } }
    : { settings: { cleanupOnDelete: false, cleanupAttachmentsOnDelete: false, pending: [], attachmentPending: [] } })
  selectRemoval(f, files)
  f.set({ cleanupRemovalPlan: removalPlan(files) })
  assert.equal(await f.actions.confirmCleanupRemoval(), null)
  assert.equal(f.requests.length, 0)
  const render = f.render('CleanupRemovalDialog', true)
  const props = { open: true, t: key => key, actions: f.actions }
  let dialog = render(props)
  let confirm = nodes(dialog.props.footer).find(node => node.props.children === 'cleanup.removeConfirm')
  assert.equal(confirm.props.disabled, true)
  confirm.props.onClick()
  assert.equal(f.requests.length, 0)
  nodes(dialog.props.children).find(node => node.type === 'input').props.onChange({ target: { checked: true } })
  dialog = render(props)
  confirm = nodes(dialog.props.footer).find(node => node.props.children === 'cleanup.removeConfirm')
  assert.equal(confirm.props.disabled, false)
  confirm.props.onClick()
  assert.equal(f.state().cleanupRemovalBusy, true)
  await f.actions.confirmCleanupRemoval(true)
  await flush()
  assert.deepEqual(f.requests, [
    { action: 'cleanup-remove', body: { token: 'fixture-plan', confirmed: true } },
    { action: 'cleanup-settings', body: undefined },
  ])
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.deepEqual(f.state().cleanupSelection, [])
  assert.equal(f.state().cleanupFileRevision, 1)
  assert.equal(f.state().cleanupRemovalResult.removed, 1)
})

test('view switches invalidate removal previews and file deletion is available only in the files view', async () => {
  const files = [removalFile('one')]
  const f = fixture(async action => action === 'cleanup-remove' ? { result: { removed: 1 } } : { plan: removalPlan(files) })
  selectRemoval(f, files)
  f.set({ cleanupRemovalPlan: removalPlan(files), cleanupRemovalError: 'old preview failure', removePending: 'backup-a', removeScope: 'all' })
  const revision = f.state().cleanupDialogRevision
  const oldDialog = f.render('CleanupRemovalDialog')({ open: f.context.cleanupFileViewActive(f.state()), t: translate, actions: f.actions })
  assert.equal(oldDialog?.props?.open, true)
  f.store.setBackupView('backups')
  assert.equal(f.state().backupView, 'backups')
  assert.equal(f.state().cleanupDialogRevision, revision + 1)
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.equal(f.state().cleanupRemovalError, null)
  assert.equal(f.state().removePending, null)
  assert.equal(f.state().removeScope, 'session')
  assert.equal(f.render('CleanupRemovalDialog')({ open: f.context.cleanupFileViewActive(f.state()), t: translate, actions: f.actions }), null)
  assert.equal(await f.actions.confirmCleanupRemoval(true), null, 'a stale confirmation cannot delete after leaving files')
  await f.actions.previewCleanupRemoval('selected')
  assert.deepEqual(f.requests, [], 'preview and confirmation are both gated outside the files view')

  f.set({ cleanupRemovalPlan: removalPlan(files) })
  assert.equal(await f.actions.confirmCleanupRemoval(true), null, 'even a stale/forged plan cannot confirm outside files')
  assert.deepEqual(f.requests, [])
  f.store.setBackupView('files')
  await f.actions.previewCleanupRemoval('selected')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: { scope: 'selected', items: files.map(({ sessionId, source, id }) => ({ sessionId, source, id })) } }])
})

test('busy file preview cannot be closed or switched, is not repeated, and later view changes clear its plan', async () => {
  let resolvePreview
  const f = fixture(() => new Promise(resolve => { resolvePreview = resolve }))
  f.store.openDialog('backups'); f.store.setBackupView('files')
  const revision = f.state().cleanupDialogRevision
  const pending = f.actions.previewCleanupRemoval('all')
  await f.actions.previewCleanupRemoval('all')
  assert.equal(f.requests.length, 1)
  assert.equal(f.state().cleanupRemovalBusy, true)
  f.store.setBackupView('backups')
  f.store.closeDialog()
  assert.equal(f.state().dialog, 'backups')
  assert.equal(f.state().backupView, 'files')
  assert.equal(f.state().cleanupDialogRevision, revision)
  resolvePreview({ plan: removalPlan([removalFile('late')], 'all') })
  await pending
  assert.equal(f.state().cleanupRemovalPlan.count, 1)
  assert.equal(f.state().cleanupRemovalBusy, false)
  f.store.setBackupView('backups')
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.equal(f.state().cleanupDialogRevision, revision + 1)
})

test('every backup-manager busy operation disables view switching and closing', () => {
  for (const flag of ['removeBusy', 'restoreBusy', 'cleanupSaving', 'cleanupRemovalBusy']) {
    const f = fixture(async () => ({}))
    f.store.openDialog('backups')
    f.store.setBackupView('files')
    f.set({ [flag]: true })
    const before = f.state()
    const dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
    const buttons = nodes(dialog.props.children).filter(node => node.props.className === 'dshsb-cleanup-view')
    assert.equal(buttons.length, 3)
    assert.ok(buttons.every(button => button.props.disabled), flag)
    assert.equal(dialog.props.footer.props.disabled, true, flag)
    buttons.find(button => button.props.key === 'backups').props.onClick()
    dialog.props.onClose()
    f.store.openDialog('confirmDelete')
    assert.equal(f.state().dialog, 'backups', flag)
    assert.equal(f.state().backupView, 'files', flag)
    assert.equal(f.state().cleanupDialogRevision, before.cleanupDialogRevision, flag)
    assert.deepEqual(f.requests, [])
  }
})

test('late file previews cannot repopulate a parent replaced by an external lifecycle change', async () => {
  for (const dialog of [null, 'confirmDelete']) {
    let resolvePreview
    const f = fixture(() => new Promise(resolve => { resolvePreview = resolve }))
    f.store.openDialog('backups')
    f.store.setBackupView('files')
    const pending = f.actions.previewCleanupRemoval('all')
    // Simulate external teardown; ordinary user close/switch is covered by the busy guards.
    f.set({ dialog, cleanupDialogRevision: f.state().cleanupDialogRevision + 1, cleanupRemovalBusy: false, cleanupRemovalPlan: null })
    resolvePreview({ plan: removalPlan([removalFile('late')], 'all') })
    assert.equal(await pending, null)
    assert.equal(f.state().dialog, dialog)
    assert.equal(f.state().cleanupRemovalPlan, null)
    assert.equal(f.state().cleanupRemovalBusy, false)
    assert.equal(f.state().cleanupRemovalError, null)
    assert.equal(f.requests.length, 1)
  }
})

test('expired or uncertain confirmations retain the selection and show failure without claiming success', async () => {
  const files = [removalFile('one')]
  const f = fixture(async () => { throw new Error('confirmation expired') })
  selectRemoval(f, files)
  f.set({ cleanupRemovalPlan: removalPlan(files) })
  await f.actions.confirmCleanupRemoval(true)
  assert.equal(f.state().cleanupSelection.length, 1)
  assert.equal(f.state().cleanupRemovalResult, null)
  assert.equal(f.state().cleanupRemovalPlan, null)
  assert.match(f.state().cleanupRemovalError, /expired/)
  assert.equal(f.state().cleanupFileRevision, 0)
})

test('invalid previews or results cannot become an acknowledged deletion or a successful empty result', async () => {
  const files = [removalFile('one')]
  for (const response of [{}, { plan: { token: 'bad', files: [] } }]) {
    const f = fixture(async () => response)
    selectRemoval(f, files)
    await f.actions.previewCleanupRemoval('selected')
    assert.equal(f.state().cleanupRemovalPlan, null)
    assert.match(f.state().cleanupRemovalError, /Invalid/)
    assert.equal(f.state().cleanupSelection.length, 1)
  }
  const f = fixture(async () => ({ result: {} }))
  selectRemoval(f, files); f.set({ cleanupRemovalPlan: removalPlan(files) })
  await f.actions.confirmCleanupRemoval(true)
  assert.match(f.state().cleanupRemovalError, /Invalid/)
  assert.equal(f.state().cleanupSelection.length, 1)
  assert.equal(f.state().cleanupRemovalResult, null)
})

test('per-session select-all includes rows beyond the fifty rendered records and changed revisions reload expanded content', async () => {
  let files = Array.from({ length: 61 }, (_, i) => removalFile(`file-${i}`))
  const f = fixture(async () => ({ files, errors: [] }))
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session', count: 61, bytes: 610 }, revision: 0, desktop: {}, t: translate, actions: f.actions }
  let tree = render(props)
  nodes(tree).find(node => node.props['aria-expanded'] === false).props.onClick()
  render(props); await flush(); tree = render(props)
  assert.equal(nodes(tree).filter(node => node.type === 'input').length, 51)
  nodes(tree).find(node => node.props.className === 'dshsb-file-select-session').props.onChange()
  assert.equal(f.state().cleanupSelection.length, 61)
  files = [removalFile('replacement')]
  const changedProps = { ...props, group: { ...props.group, count: 1, bytes: 10 }, revision: 1 }
  render(changedProps); await flush(); render(changedProps)
  assert.equal(f.requests.filter(request => request.action === 'cleanup-files').length, 2)
  assert.equal(f.state().cleanupSelection.length, 0)
  assert.equal(Object.keys(f.state().cleanupLoadedFiles).length, 1)
})

test('confirmation list has bounded rendering, exposes remaining items and resets acknowledgement for a new plan', () => {
  const files = Array.from({ length: 61 }, (_, i) => removalFile(`file-${i}`))
  const f = fixture(async () => ({}))
  f.store.openDialog('backups')
  f.store.setBackupView('files')
  f.set({ cleanupRemovalPlan: removalPlan(files) })
  const render = f.render('CleanupRemovalDialog', true)
  const props = { open: f.context.cleanupFileViewActive(f.state()), t: key => key, actions: f.actions }
  let dialog = render(props)
  assert.equal(dialog.props.className, 'dshsb-cleanup-dialog')
  assert.equal(nodes(dialog.props.children).filter(node => node.type === 'li').length, 50)
  nodes(dialog.props.children).find(node => node.type === 'button').props.onClick()
  dialog = render(props)
  assert.equal(nodes(dialog.props.children).filter(node => node.type === 'li').length, 61)
  nodes(dialog.props.children).find(node => node.type === 'input').props.onChange({ target: { checked: true } })
  f.set({ cleanupRemovalPlan: { ...removalPlan(files), token: 'different-plan' } })
  render(props); dialog = render(props)
  assert.equal(nodes(dialog.props.footer).find(node => node.props.children === 'cleanup.removeConfirm').props.disabled, true)
  f.set({ cleanupRemovalBusy: true })
  dialog = render(props)
  assert.ok(nodes(dialog.props.footer).filter(node => node.type === 'Button').every(node => node.props.disabled))
})

test('readOnly governs all sources and blocks forged rows while backed-up delivered sources remain selectable', () => {
  const f = fixture(async () => ({}))
  const copy = removalFile('copy')
  const backedUp = { ...removalFile('backed-up', 'session-a', 'delivered'), kind: 'delivered', status: 'backed-up', readOnly: false }
  const deliveredWithoutFlag = { ...removalFile('without-flag', 'session-a', 'delivered'), kind: 'delivered' }
  const readOnlyFiles = [
    { ...removalFile('external', 'session-a', 'delivered'), kind: 'delivered', status: 'external', readOnly: true },
    { ...removalFile('backup-only'), status: 'backup-only', readOnly: true },
    { ...removalFile('changed', 'session-a', 'delivered'), kind: 'delivered', status: 'changed', readOnly: true },
    { ...removalFile('protected-upload', 'session-a', 'attachments'), readOnly: true },
  ]
  const files = [copy, backedUp, deliveredWithoutFlag, ...readOnlyFiles]
  f.store.setCleanupFiles('session-a', files)
  for (const file of readOnlyFiles) {
    f.store.toggleCleanupFile(file, 'session-a')
    f.store.toggleCleanupFile({ ...file, readOnly: false }, 'session-a')
  }
  assert.deepEqual(f.state().cleanupSelection, [])
  f.store.toggleCleanupSession('session-a', files)
  assert.deepEqual(f.state().cleanupSelection.map(key => f.state().cleanupLoadedFiles[key].id), ['copy', 'backed-up', 'without-flag'])
  f.store.toggleCleanupSession('session-a', files)
  assert.deepEqual(f.state().cleanupSelection, [])
  f.store.toggleCleanupFile(backedUp, 'session-a')
  assert.equal(f.state().cleanupSelection.length, 1)
  f.store.setCleanupFiles('session-a', [{ ...backedUp, status: 'backup-only', readOnly: true }, ...readOnlyFiles])
  assert.deepEqual(f.state().cleanupSelection, [], 'Refreshing a newly read-only row must prune its previous selection')
})

test('file rows show new backup states, allow backed-up delivered selection, and keep read-only paths accessible', async () => {
  const copy = removalFile('copy')
  const backedUp = { ...removalFile('backed-up', 'session-a', 'delivered'), kind: 'delivered', readOnly: false, status: 'backed-up', paths: ['/fixture/backed-up.txt', '/fixture/backup/backed-up.txt'] }
  const readOnlyFiles = ['backup-only', 'changed', 'external'].map(status => ({
    ...removalFile(status, 'session-a', 'delivered'), kind: 'delivered', readOnly: true, status,
    paths: [status === 'backup-only' ? '/fixture/backup/backup-only.txt' : `/fixture/${status}.txt`],
  }))
  let files = [copy, backedUp, ...readOnlyFiles]
  const f = fixture(async () => ({ files, errors: [] }))
  const render = f.render('CleanupSessionFiles', true)
  const props = { group: { sessionId: 'session-a', title: 'Session', count: files.length, bytes: 50 }, revision: 0, desktop: {}, t: translate, actions: f.actions }
  nodes(render(props)).find(node => node.props.className === 'dshsb-session-toggle').props.onClick()
  render(props); await flush()
  let tree = render(props)
  const checkbox = id => nodes(tree).find(node => node.type === 'input' && node.props['aria-label']?.endsWith(`：${id}.txt`))
  assert.equal(checkbox(backedUp.id).props.disabled, false)
  assert.equal(checkbox(backedUp.id).props.title, undefined)
  checkbox(backedUp.id).props.onChange()
  tree = render(props)
  assert.equal(checkbox(backedUp.id).props.checked, true)
  for (const file of readOnlyFiles) {
    assert.equal(checkbox(file.id).props.disabled, true)
    assert.equal(checkbox(file.id).props.checked, false)
    assert.match(checkbox(file.id).props.title, /cleanup.deliveredHint/)
    checkbox(file.id).props.onChange()
    assert.match(textOf(tree), new RegExp(`cleanup.fileStatus.${file.status}`))
    assert.ok(nodes(tree).some(node => node.type === 'CleanupFilePath' && node.props.file.id === file.id && node.props.path === file.paths[0]))
  }
  assert.equal(f.state().cleanupSelection.length, 1)
  assert.match(textOf(tree), /cleanup.fileKind.delivered.*cleanup.fileStatus.backed-up/)
  assert.doesNotMatch(textOf(tree), /cleanup.fileStatus.unknown/)
  assert.equal(nodes(tree).filter(node => node.type === 'CleanupFilePath' && node.props.file.id === backedUp.id).length, 2)
  nodes(tree).find(node => node.props.className === 'dshsb-file-select-session').props.onChange()
  tree = render(props)
  assert.equal(nodes(tree).find(node => node.props.className === 'dshsb-file-select-session').props.checked, true)
  assert.equal(f.state().cleanupSelection.length, 2)
  files = readOnlyFiles
  const changedProps = { ...props, group: { ...props.group, count: 2, bytes: 21 }, revision: 1 }
  render(changedProps); await flush(); tree = render(changedProps)
  const sessionCheckbox = nodes(tree).find(node => node.props.className === 'dshsb-file-select-session')
  assert.equal(sessionCheckbox.props.disabled, true)
  assert.equal(sessionCheckbox.props.checked, false)
  assert.deepEqual(f.state().cleanupSelection, [])
})

test('selected preview includes backed-up delivered sources but filters injected read-only selections', async () => {
  const copy = removalFile('copy')
  const backedUp = { ...removalFile('backed-up', 'session-a', 'delivered'), kind: 'delivered', readOnly: false, status: 'backed-up', paths: ['/fixture/backed-up.txt', '/fixture/backup/backed-up.txt'] }
  const selectable = [copy, backedUp]
  const readOnlyFiles = ['backup-only', 'changed', 'external'].map(status => ({
    ...removalFile(status, 'session-a', 'delivered'), kind: 'delivered', readOnly: true, status,
  }))
  const readOnlyCopy = { ...removalFile('protected'), readOnly: true }
  const f = fixture(async () => ({ plan: removalPlan(selectable) }))
  f.store.openDialog('backups'); f.store.setBackupView('files')
  f.store.setCleanupFiles('session-a', [...selectable, ...readOnlyFiles, readOnlyCopy])
  f.set({ cleanupSelection: Object.keys(f.state().cleanupLoadedFiles) })
  const plan = await f.actions.previewCleanupRemoval('selected')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: {
    scope: 'selected', items: selectable.map(({ sessionId, source, id }) => ({ sessionId, source, id })),
  } }])
  assert.equal(plan.count, 2)
  assert.equal(f.state().cleanupRemovalPlan.files[1].source, 'delivered')
  assert.deepEqual(f.state().cleanupRemovalPlan.files[1].paths, backedUp.paths)
  f.actions.cancelCleanupRemoval()
  f.set({ cleanupSelection: Object.entries(f.state().cleanupLoadedFiles).filter(([, file]) => file.readOnly === true).map(([key]) => key) })
  assert.equal(await f.actions.previewCleanupRemoval('selected'), null)
  assert.equal(f.requests.length, 1)
  assert.match(f.state().cleanupRemovalError, /No files are selected/)
})

test('all-files preview accepts backed-up delivered source rows without requiring loaded file details', async () => {
  const backedUp = { ...removalFile('backed-up', 'session-a', 'delivered'), kind: 'delivered', readOnly: false, status: 'backed-up' }
  const f = fixture(async () => ({ plan: removalPlan([backedUp], 'all') }))
  f.store.openDialog('backups'); f.store.setBackupView('files')
  await f.actions.previewCleanupRemoval('all')
  assert.deepEqual(f.requests, [{ action: 'cleanup-remove-preview', body: { scope: 'all' } }])
  assert.equal(f.state().cleanupRemovalPlan.files[0].source, 'delivered')
  assert.equal(f.state().cleanupRemovalPlan.files[0].status, 'backed-up')
  assert.deepEqual(f.state().cleanupLoadedFiles, {})
})

test('a Host preview containing a read-only backup-only, changed, or external row cannot become a deletion plan', async () => {
  for (const scope of ['selected', 'all']) for (const status of ['backup-only', 'changed', 'external']) {
    const readOnly = { ...removalFile(status, 'session-a', 'delivered'), readOnly: true, status }
    const f = fixture(async () => ({ plan: removalPlan([readOnly], scope) }))
    selectRemoval(f, [removalFile('copy')])
    assert.equal(await f.actions.previewCleanupRemoval(scope), null)
    assert.equal(f.state().cleanupRemovalPlan, null)
    assert.match(f.state().cleanupRemovalError, /Invalid cleanup removal preview/)
    await f.actions.confirmCleanupRemoval(true)
    assert.equal(f.requests.length, 1)
  }
})

test('read-only delivered originals and backup copies retain explicit open and reveal actions', async () => {
  for (const [status, path] of [['external', '/fixture/original.txt'], ['backup-only', '/fixture/backup/original.txt']]) {
    const f = fixture(async () => ({ opened: true }))
    const render = f.render('CleanupFilePath', true)
    const props = { file: { source: 'delivered', id: 'original', status, readOnly: true, available: true }, path, sessionId: 'session-a', desktop: { available: true }, t: translate, actions: f.actions }
    nodes(render(props)).find(node => node.props.className === 'dshsb-path-trigger').props.onClick()
    let tree = render(props)
    nodes(tree).find(node => node.props.key === 'default').props.onClick(); await flush()
    tree = render(props)
    nodes(tree).find(node => node.props.key === 'reveal').props.onClick(); await flush()
    assert.deepEqual(f.requests.map(request => request.body.action), ['open', 'reveal'])
    assert.ok(f.requests.every(request => request.body.source === 'delivered' && request.body.path === path))
    assert.deepEqual(f.state().cleanupSelection, [])
  }
})

test('delete-all counts only removable sources with legacy source-count fallback and preserves inventory error protection', async () => {
  const cases = [
    { group: { count: 3, artifacts: 0, attachments: 0, delivered: 3, removable: 1 }, disabled: false },
    { group: { count: 3, artifacts: 1, attachments: 1, delivered: 1, removable: 0 }, disabled: true },
    { group: { count: 3, artifacts: 0, attachments: 0, delivered: 3 }, disabled: true },
    { group: { count: 4, artifacts: 1, attachments: 0, delivered: 3 }, disabled: false },
    { group: { count: 4, attachments: 1, delivered: 3 }, disabled: false },
    { group: { count: 1 }, disabled: true },
    { group: { count: 0 }, disabled: true },
    { groups: [{ count: 3, artifacts: 3, attachments: 0, removable: 0 }, { count: 2, delivered: 2, removable: 1 }], disabled: false },
    { groups: [{ count: 3, artifacts: 3, attachments: 0, removable: 0 }, { count: 2, delivered: 2, removable: 0 }], disabled: true },
    ...['delivered', 'deliveries', 'artifacts', 'attachments'].map(source => ({
      group: { count: 2, artifacts: 0, attachments: 1, delivered: 1, removable: 1 },
      errors: [{ source, sessionId: 'session-a', reason: `${source} unavailable` }], disabled: ['artifacts', 'attachments'].includes(source),
    })),
  ]
  for (const item of cases) {
    const groups = (item.groups ?? [item.group]).map((group, index) => ({ sessionId: `session-${index}`, bytes: 30, ...group }))
    const f = fixture(async () => ({ groups, errors: item.errors ?? [] }))
    const render = f.render('CleanupFileInventory', true)
    const props = { revision: 0, t: translate, actions: f.actions }
    render(props); await flush()
    const tree = render(props)
    const removeAll = nodes(tree).find(node => node.type === 'button' && textOf(node).startsWith('cleanup.removeAll '))
    assert.equal(removeAll.props.disabled, item.disabled, JSON.stringify(item))
    if (item.errors?.[0].source.startsWith('deliver')) {
      assert.match(textOf(tree), /cleanup.deliveredErrors/)
      assert.match(textOf(tree), new RegExp(item.errors[0].reason))
    }
  }
  for (const field of ['pendingErrors', 'attachmentPendingErrors']) {
    const f = fixture(async () => ({ groups: [{ sessionId: 'session-a', count: 1, artifacts: 1, attachments: 0 }], errors: [] }))
    f.set({ cleanupSettings: { [field]: [{ sessionId: 'session-a', reason: 'registered inventory unavailable' }] } })
    const render = f.render('CleanupFileInventory', true)
    const props = { revision: 0, t: key => key, actions: f.actions }
    render(props); await flush()
    assert.equal(nodes(render(props)).find(node => node.type === 'button' && textOf(node) === 'cleanup.removeAll').props.disabled, true)
  }
})

test('backup removal reports artifact reclamation, normal retention, attachment results, and warnings in the existing result flow', async () => {
  const backup = { path: 'session-a/backup', title: 'Backup' }
  const f = fixture(async action => action === 'remove' ? { removed: {
    cleanup: { removed: 2, bytes: 1024, retained: 1, failed: [{ id: 'artifact-bad', reason: 'artifact changed' }] },
    attachments: { removed: 1, bytes: 20, retained: 2, deferred: 0, failed: [] },
    warnings: ['cache unavailable', 'cache unavailable', ''],
  } } : { backups: [] })
  seedBackupContents(f, [backup])
  f.set({ backups: [backup, { path: 'session-b/backup' }], removePending: backup.path })
  await f.actions.removeOne(backup)
  assert.deepEqual(f.requests, [
    { action: 'remove', body: { path: backup.path, deletionScope: 'session' } }, { action: 'list', body: undefined },
  ])
  assert.equal(f.state().removePending, null)
  assert.equal(f.state().error, null)
  assert.deepEqual(withoutOperationId(f.state().status), { key: 'status.backupRemoved', params: {}, details: [
    { key: 'status.artifactsCleaned', params: { count: 2, bytes: '1.0 KB' } },
    { key: 'status.artifactsRetained', params: { count: 1 } },
    { key: 'status.artifactsFailed', params: { count: 1, message: 'artifact changed' } },
    { key: 'status.attachmentsCleaned', params: { count: 1, bytes: '20 B' } },
    { key: 'status.attachmentsRetained', params: { count: 2 } },
    { key: 'status.backupCleanupWarning', params: { message: 'cache unavailable' } },
  ] })
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.match(textOf(footer), /status.artifactsCleaned.*status.artifactsRetained.*artifact changed.*cache unavailable/)
  assert.equal(nodes(footer).filter(node => node.props.role === 'alert').length, 2)
  f.set({ cleanupSettings: { cleanupOnDelete: true, editable: true } })
  const settings = f.render('CleanupSettings')({ open: true, t: translate, actions: f.actions })
  assert.doesNotMatch(textOf(settings), /status.artifactsCleaned|status.artifactsRetained|artifact changed|cache unavailable/)
})

test('backup cleanup protection shows its exact source as a normal notice without claiming empty files were retained', async () => {
  const cases = [
    ...['persistence', 'memory', 'directory'].map(source => ({ skipped: { code: 'session-exists', source }, key: `status.backupCleanupSkipped.${source}` })),
    { skipped: { code: 'retained-backup' }, key: 'status.backupCleanupSkipped.backup' },
  ]
  for (const { skipped, key } of cases) {
    const f = fixture(async action => action === 'remove' ? { removed: {
      cleanupSkipped: skipped,
      cleanup: { removed: 0, retained: 0, failed: [] },
      attachments: { removed: 0, retained: 0, deferred: 0, failed: [] },
    } } : { backups: [] })
    seedBackupContents(f, [{ path: 'session-empty/backup' }])
    await f.actions.removeOne({ path: 'session-empty/backup' }, 'all')
    assert.deepEqual(withoutOperationId(f.state().status), { key: 'status.backupRemoved', params: {}, details: [{ key, params: {} }] })
    const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
    assert.equal(nodes(footer).some(node => node.props.role === 'alert' || node.props.className === 'dshsb-error'), false)
    assert.doesNotMatch(textOf(footer), /artifactsRetained|attachmentsRetained|Failed|backupCleanupWarning/)
  }
})

test('backup results distinguish confirmed missing objects from unverified objects without claiming either was retained', async () => {
  for (const failed of [[], [{ id: 'unverified-object', reason: 'Registered file was modified or replaced' }]]) {
    const f = fixture(async action => action === 'remove' ? { removed: {
      cleanupSkipped: { code: 'session-exists', source: 'persistence' },
      cleanup: { removed: 0, retained: failed.length > 0 ? null : 0, missing: failed.length > 0 ? 0 : 1, failed },
    } } : { backups: [] })
    f.store.openDialog('backups')
    seedBackupContents(f, [{ path: 'session-a/backup' }])
    await f.actions.removeOne({ path: 'session-a/backup' }, 'generated')
    const dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
    const body = textOf(dialog.props.children)
    assert.match(body, /status.backupRemoved.*status.backupCleanupSkipped.persistence/)
    assert.doesNotMatch(body, /artifactsRetained|artifactsCleaned/)
    assert.equal(nodes(dialog.props.children).filter(node => node.props.className === 'dshsb-error').length, failed.length)
    if (failed.length > 0) assert.match(body, /status.artifactsFailed.*Registered file was modified or replaced/)
  }
})

test('backup refresh failures preserve artifact retention and cleanup warnings, and older Hosts still report removal', async () => {
  const backup = { path: 'session-a/backup' }
  const f = fixture(async action => {
    if (action === 'list') throw new Error('list unavailable')
    return { removed: { cleanup: { removed: 0, retained: 3, failed: [] }, warnings: ['cleanup setting is off'] } }
  })
  seedBackupContents(f, [backup])
  f.set({ backups: [backup] })
  await f.actions.removeOne(backup)
  assert.deepEqual(f.state().backups, [])
  assert.equal(f.state().status.key, 'status.backupRemoved')
  assert.deepEqual(f.state().status.details, [
    { key: 'status.artifactsRetained', params: { count: 3 } },
    { key: 'status.backupCleanupWarning', params: { message: 'cleanup setting is off' } },
    { key: 'status.backupRemoveRefreshFailed', params: { message: 'list unavailable' } },
  ])
  const legacy = fixture(async action => action === 'remove' ? { removed: { removed: true } } : { backups: [] })
  seedBackupContents(legacy, [backup])
  await legacy.actions.removeOne(backup)
  assert.deepEqual(withoutOperationId(legacy.state().status), { key: 'status.backupRemoved', params: {} })
})

test('restore busy state disables every backup row and closing, labels progress, and ignores a stale completed row click', async () => {
  const backup = { path: 'session-a/backup', title: 'Backup' }
  let resolveRestore
  const f = fixture(async action => action === 'restore'
    ? new Promise(resolve => { resolveRestore = resolve }) : { backups: [] })
  f.store.openDialog('backups')
  f.set({ backups: [backup] })
  const render = f.render('BackupRow')
  const row = () => render({ backup, pending: false, t: translate, actions: f.actions })
  const staleRestore = nodes(row()).find(node => node.props.key === 'restore')
  staleRestore.props.onClick()
  staleRestore.props.onClick()
  const busy = row()
  assert.equal(busy.props['aria-busy'], true)
  assert.match(textOf(busy), /dialog.backups.restoring/)
  assert.ok(nodes(busy).filter(node => node.type === 'Button').every(node => node.props.disabled))
  const other = render({ backup: { path: 'session-b/backup' }, pending: false, t: translate, actions: f.actions })
  assert.ok(nodes(other).filter(node => node.type === 'Button').every(node => node.props.disabled))
  const manager = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  assert.equal(manager.props.footer.props.disabled, true)
  const viewButtons = nodes(manager.props.children).filter(node => node.props.className === 'dshsb-cleanup-view')
  assert.equal(viewButtons.length, 3)
  assert.ok(viewButtons.every(button => button.props.disabled))
  viewButtons.find(button => button.props.key === 'files').props.onClick()
  manager.props.onClose()
  manager.props.footer.props.onClick()
  nodes(busy).find(node => node.props.key === 'remove').props.onClick()
  assert.equal(f.state().dialog, 'backups')
  assert.equal(f.state().removePending, null)
  assert.deepEqual(f.requests, [{ action: 'restore', body: { path: backup.path, keepBackup: false } }])
  resolveRestore({ restored: { title: 'Recovered', backupConsumed: true } })
  await flush()
  assert.equal(f.state().restoreBusy, false)
  staleRestore.props.onClick()
  assert.deepEqual(f.requests.map(request => request.action), ['restore', 'list'])
  assert.equal(f.state().backupStatus.key, 'status.restoredDone')
  assert.equal(f.state().backupError, null)
  assert.equal(f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions }).props.footer.props.disabled, false)
})

test('Backup modal shows actual restore counts and legacy limits, while sidebar live announcements are suppressed', async () => {
  const f = fixture(async action => action === 'restore' ? { restored: {
    title: 'Recovered', generatedFiles: { restored: 2, existing: 0 },
    attachmentFiles: { existing: 3, legacy: true }, cleanupWarning: 'cleanup marker retained',
  } } : { backups: [] })
  f.store.openDialog('backups')
  await f.actions.restoreOne({ path: 'session-a/backup' })
  const dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  const body = textOf(dialog.props.children)
  assert.match(body, /status.restored.*Recovered/)
  assert.match(body, /status.restoreGenerated.restored.*"count":2/)
  assert.match(body, /status.restoreGenerated.existing.*"count":0/)
  assert.match(body, /status.restoreAttachments.existing.*"count":3/)
  assert.match(body, /status.restoreAttachmentsLegacy.*cleanup marker retained/)
  assert.doesNotMatch(body, /status.restoreArtifacts|status.restoreAttachments.restored/)
  assert.match(body, /dialog.backups.payloadUnchecked/)
  assert.equal(nodes(dialog.props.children).filter(node => node.props.role === 'status').length, 2, 'backup feedback and scan announcements use separate status regions')
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.doesNotMatch(textOf(footer), /status.restoreGenerated.restored/)
  assert.equal(nodes(footer).some(node => ['status', 'alert'].includes(node.props.role)), false)
  assert.ok(nodes(footer).filter(node => node.props.className === 'dshsb-status').every(node => node.props['aria-live'] === 'off'))
  f.store.closeDialog()
  const after = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.doesNotMatch(textOf(after), /status.restoreGenerated.restored/)
  assert.equal(nodes(after).filter(node => node.props.role === 'status').length, 1)
})

test('Backup modal contains deletion retention reasons and warnings, and a failed retry stays in that modal', async () => {
  let removals = 0
  const backup = { path: 'session-a/backup', title: 'Backup' }
  const f = fixture(async action => {
    if (action === 'remove') {
      if (++removals > 1) throw new Error('attachment payload in use')
      return { removed: { cleanup: { retained: 2, failed: [{ reason: 'generated file changed' }] },
        attachments: { retained: 3, failed: [] }, warnings: ['cleanup setting is off'] } }
    }
    throw new Error('list unavailable')
  })
  f.store.openDialog('backups')
  f.set({ backups: [backup] })
  await f.actions.removeOne(backup)
  let dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  const body = textOf(dialog.props.children)
  assert.match(body, /status.backupRemoved.*status.artifactsRetained.*"count":2/)
  assert.match(body, /generated file changed.*status.attachmentsRetained.*"count":3/)
  assert.match(body, /cleanup setting is off.*status.backupRemoveRefreshFailed.*list unavailable/)
  assert.equal(nodes(dialog.props.children).filter(node => node.props.role === 'status').length, 2)
  assert.equal(nodes(dialog.props.children).filter(node => node.props.role === 'alert').length, 0)
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.equal(nodes(footer).some(node => ['status', 'alert'].includes(node.props.role)), false)
  await f.actions.removeOne({ path: 'session-b/backup' })
  dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  assert.match(textOf(dialog.props.children), /attachment payload in use/)
  assert.doesNotMatch(textOf(dialog.props.children), /status.backupRemoved|generated file changed/)
  assert.equal(nodes(dialog.props.children).filter(node => node.props.role === 'alert').length, 1)
  assert.equal(f.state().error, null, 'avoid a competing global error dialog')
  assert.equal(f.state().removeBusy, false)
})

test('backup version and payload capability come only from the list DTO and never imply completed validation', () => {
  const f = fixture(async () => ({}))
  const render = f.render('BackupRow')
  const row = backup => render({ backup: { path: 'session-a/backup', ...backup }, pending: false, t: translate, actions: f.actions })
  const v4 = textOf(row({ version: 4, payloads: { generated: true, artifacts: true, attachments: true } }))
  assert.match(v4, /dialog.backups.version.*"version":4/)
  assert.match(v4, /generatedPayload.*artifactPayload.*attachmentPayload/)
  assert.doesNotMatch(v4, /attachmentReferences|noPayload|payloadUnknown/)
  const v3 = textOf(row({ version: 3, payloads: { generated: true, artifacts: true, attachments: false } }))
  assert.match(v3, /attachmentReferences/)
  assert.doesNotMatch(v3, /attachmentPayload/)
  const old = textOf(row({ version: 1, payloads: { generated: false, artifacts: false, attachments: false } }))
  assert.match(old, /noPayload/)
  assert.doesNotMatch(old, /attachmentPayload|generatedPayload|artifactPayload/)
  const unknown = textOf(row({}))
  assert.match(unknown, /versionUnknown.*payloadUnknown/)
  assert.doesNotMatch(unknown, /noPayload|attachmentPayload|attachmentReferences/)
  const missing = textOf(row({ version: 4, payloads: { generated: true, artifacts: true, attachments: false } }))
  assert.match(missing, /attachmentMissing/)
  assert.doesNotMatch(missing, /attachmentPayload|attachmentReferences/)
  const dialog = f.render('BackupsDialog')({ open: true, t: translate, actions: f.actions })
  assert.match(textOf(dialog.props.children), /payloadUnchecked/)
})

test('both locales explain manifest declarations and render every restore metric without inventing missing counts', () => {
  const locales = ['zh', 'en'].map(locale => {
    const match = source.match(new RegExp(`^const ${locale} = \\{[\\s\\S]*?^\\}`, 'm'))
    assert.ok(match)
    return new Script(`${match[0]}\n${locale}`).runInNewContext()
  })
  for (const locale of locales) {
    for (const key of ['version', 'versionUnknown', 'restoring', 'generatedPayload', 'artifactPayload', 'attachmentPayload', 'attachmentMissing', 'attachmentReferences', 'noPayload', 'payloadUnknown', 'payloadUnchecked']) {
      assert.ok(locale[`dialog.backups.${key}`])
    }
    for (const key of ['title', 'loading', 'loadFailed', 'retry', 'unavailable', 'partial', 'group.generated', 'group.artifacts', 'group.attachments', 'tryClean', 'retain', 'notIncluded', 'unknown', 'empty', 'truncated', 'categoryTruncated']) {
      assert.ok(locale[`backupFiles.${key}`], `backupFiles.${key}`)
    }
    for (const group of ['Generated', 'Artifacts', 'Attachments']) for (const metric of ['restored', 'existing']) {
      assert.match(locale[`status.restore${group}.${metric}`], /\{count\}/)
    }
    assert.ok(locale['status.restoreAttachmentsLegacy'])
  }
  assert.match(locales[0]['dialog.backups.payloadUnchecked'], /清单声明.*尚未完整验证.*恢复时/)
  assert.match(locales[1]['dialog.backups.payloadUnchecked'], /manifest declarations, not full file validation.*during restore/)
})

test('Backup success live region is mounted empty before results and remains separate from error alerts', async () => {
  let resolveRestore
  const f = fixture(async action => {
    if (action === 'restore') return new Promise(resolve => { resolveRestore = resolve })
    if (action === 'remove') throw new Error('backup is in use')
    return { backups: [] }
  })
  f.store.openDialog('backups')
  const render = f.render('BackupsDialog')
  const dialog = () => render({ open: true, t: translate, actions: f.actions })
  const statusOf = tree => {
    const status = nodes(tree.props.children).find(node => node.props.key === 'backup-status')
    assert.equal(status.type, 'div')
    assert.equal(status.props.key, 'backup-status')
    assert.equal(status.props.role, 'status')
    assert.equal(status.props['aria-atomic'], true)
    assert.equal(nodes(tree.props.children).filter(node => node.props.role === 'status').length, 2)
    const scanStatus = nodes(tree.props.children).find(node => node.props.className === 'dshsb-visually-hidden' && node.props.role === 'status')
    assert.equal(textOf(scanStatus), '', 'the idle scan announcement remains mounted but empty')
    return status
  }
  const initial = statusOf(dialog())
  assert.equal(textOf(initial), '', 'mount an empty live region before the asynchronous result')
  const restore = f.actions.restoreOne({ path: 'session-a/backup', title: 'A' })
  assert.equal(textOf(statusOf(dialog())), '', 'busy state cannot unmount the live region')
  resolveRestore({ restored: { title: 'Recovered', backupConsumed: true } })
  await restore
  const success = statusOf(dialog())
  assert.equal(success.type, initial.type)
  assert.equal(success.props.key, initial.props.key)
  assert.match(textOf(success), /status.restoredDone.*Recovered/)
  await f.actions.removeOne({ path: 'session-b/backup' })
  const failed = dialog()
  assert.equal(textOf(statusOf(failed)), '', 'errors clear only the status content, not its container')
  const alerts = nodes(failed.props.children).filter(node => node.props.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].props.key, 'backup-error')
  assert.match(textOf(alerts[0]), /backup is in use/)
  assert.notEqual(alerts[0], failed.props.children.children[0])
  const footer = f.render('FooterActions')({ t: translate, actions: f.actions })
  assert.equal(nodes(footer).some(node => ['status', 'alert'].includes(node.props.role)), false)
})
