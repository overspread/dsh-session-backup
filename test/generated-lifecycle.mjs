/** End-to-end payload lifecycle through actual routes; all mutations use one private fixture. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { apply } from '../index.js'
import { fixtureTrash, fixtureTrashItem } from './fixtures/trash.mjs'

const PREFIX = 'dsh-generated-lifecycle-'
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const presented = path => ({ type: 'deliverables/presented', data: { files: [{ path }] } })

async function fixture(run, cleanupOnDelete = true) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith(PREFIX))
  const rootInfo = await lstat(root)
  const owned = async path => {
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    assert.equal(await realpath(root), root)
    const current = await lstat(root)
    assert.equal(current.ino, rootInfo.ino)
    assert.equal(current.dev, rootInfo.dev)
    return target
  }
  const remove = async (path, options) => rm(await owned(path), options)
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  await mkdir(home, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  const sessions = new Map()
  const services = new Map()
  const routes = new Map()
  const listeners = new Map()
  const effects = []
  const records = async record => JSON.parse(JSON.stringify(record.events))
  const add = async (paths = [], input = []) => {
    const id = `session-${randomUUID()}`
    const header = { type: 'session', id, cwd: workspace, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 }
    const dir = join(home, 'sessions', 'fixture-project', id)
    const log = join(dir, 'session.v4.jsonl')
    const events = [...input, ...paths.map(presented)]
    await mkdir(dir, { recursive: true })
    await writeFile(log, [header, ...events].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 })
    const record = { id, header, dir, log, events, revision: 1 }
    sessions.set(id, record)
    return record
  }
  const persistence = {
    async list() {
      const rows = []
      for (const record of sessions.values()) if (await exists(record.log)) rows.push({ header: record.header, revision: record.revision })
      return rows
    },
    async stat(id) {
      const record = sessions.get(id)
      return record && await exists(record.log) ? { header: record.header, revision: record.revision } : undefined
    },
    async open(id, access) {
      const record = sessions.get(id)
      assert.ok(record, 'Persistence opens fixture records only')
      const events = await records(record)
      return { header: record.header, read: async (offset, length) => ({ events: events.slice(offset, offset + length) }), close: async () => {} }
    },
    async remove(id) { await remove(sessions.get(id).dir, { recursive: true }) },
  }
  services.set('sessionPersistence', persistence)
  services.set('sessionQuery', { readTitle: async () => ({ title: 'Generated lifecycle fixture' }) })
  const ctx = {
    get: key => services.get(key), provide: (key, value) => services.set(key, value),
    logger: { warn() {}, error() {} }, waterfall: async () => [], parallel: async () => {}, emit() {},
    effect(fn) { effects.push(fn()) },
    on(name, listener) { listeners.set(name, listener); return () => listeners.delete(name) },
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } } },
  }
  apply(ctx, { home, cleanupOnDelete }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
  const request = async (action, body) => {
    const path = `/api/session.backup.${action}`
    const method = body === undefined ? 'GET' : 'POST'
    const response = await routes.get(path).fetch(new Request(`http://fixture.invalid${path}`, {
      method, ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    }))
    return { status: response.status, data: await response.json() }
  }
  const success = async (action, body) => {
    const response = await request(action, body)
    assert.equal(response.status, 200, JSON.stringify(response.data))
    return response.data
  }
  const file = async (name, bytes = 'generated fixture contents') => {
    const path = join(workspace, name)
    await writeFile(path, bytes, { mode: 0o600 })
    return path
  }
  const nativeWrite = async (session, path, content = 'native generated contents') => {
    await owned(path)
    assert.equal(await exists(path), false)
    const callId = `fixture-write-${randomUUID()}`
    const args = { file_path: path, content }
    const listener = listeners.get('tools/execute')
    assert.equal(typeof listener, 'function', 'Host apply installs the generated provenance observer')
    const result = await listener({ name: 'write', arguments: args, agent: { session }, signal: new AbortController().signal }, async () => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, content, { mode: 0o600 })
      return {
        isError: false, value: { path, operation: 'create', before: null, after: content }, content: [],
        meta: { path, operation: 'create', diffs: [] },
      }
    })
    session.events.push(
      { type: 'tool/call', data: { callId, name: 'write', arguments: JSON.stringify(args) } },
      { type: 'tool/result', data: { message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: result.content }, meta: result.meta } },
    )
    await writeFile(session.log, [session.header, ...session.events].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 })
    return result
  }
  try { await run({ root, home, workspace, sessions, services, add, request, success, file, remove, removeDirectory: async path => rmdir(await owned(path)), nativeWrite }) }
  finally {
    for (const dispose of effects.reverse()) dispose?.()
    assert.equal(await realpath(root), root)
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith(PREFIX))
    await rm(root, { recursive: true, force: true })
  }
}

test('delete preserves both source families until manual confirmation and restore recovers original paths and IDs', () => fixture(async f => {
  const output = await f.file('report.txt')
  const session = await f.add([output])
  const artifact = await f.services.get('sessionArtifacts').save(session.id, 'registered.txt', 'registered fixture contents')
  const { deleted } = await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })
  assert.equal(deleted.deletionScope, 'session')
  assert.equal(deleted.cleanup, undefined)
  assert.equal(deleted.attachments, undefined)
  assert.equal(await readFile(output, 'utf8'), 'generated fixture contents')
  assert.equal(await readFile(artifact.path, 'utf8'), 'registered fixture contents')
  assert.equal(await exists(session.log), false)
  const [backup] = (await f.success('list')).backups
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.version, 4)
  assert.equal(await readFile(join(backup.path, manifest.generatedFiles.entries[0].payload), 'utf8'), 'generated fixture contents')
  assert.equal(await readFile(join(backup.path, manifest.artifactFiles.entries[0].payload), 'utf8'), 'registered fixture contents')
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal(plan.count, 2)
  assert.equal((await f.success('cleanup-remove', { token: plan.token, confirmed: true })).result.removed, 2)
  assert.equal(await exists(output), false)
  assert.equal(await exists(artifact.path), false)
  assert.equal(await exists(backup.path), true)
  const inventory = await f.success('cleanup-inventory')
  const group = inventory.groups.find(row => row.sessionId === session.id)
  assert.equal(group.delivered, 1)
  assert.equal(group.artifacts, 1)
  assert.equal(group.removable, 0)
  const details = await f.success('cleanup-files', { sessionId: session.id })
  assert.equal(details.files.length, 2)
  assert.ok(details.files.every(row => row.status === 'backup-only' && row.readOnly === true && row.available))
  const { restored } = await f.success('restore', { path: backup.path })
  assert.equal(restored.generatedFiles.restored, 1)
  assert.equal(restored.artifactFiles.restored, 1)
  assert.equal(restored.backupConsumed, true)
  assert.equal(await readFile(output, 'utf8'), 'generated fixture contents')
  assert.equal(await readFile(artifact.path, 'utf8'), 'registered fixture contents')
  assert.equal(await exists(session.log), true)
  assert.equal(await exists(join(session.dir, '.generated-files')), false)
  assert.equal(await exists(join(session.dir, '.artifact-files')), false)
  assert.equal(await exists(backup.path), false)
}))

test('file changes refresh an otherwise identical backup; manual removal freezes and validates the source', () => fixture(async f => {
  const output = await f.file('changing.txt', 'before')
  const session = await f.add([output])
  const first = (await f.success('create', { sessionId: session.id })).backup
  await writeFile(output, 'after', { mode: 0o600 })
  const second = (await f.success('create', { sessionId: session.id })).backup
  assert.equal(second.path, first.path)
  assert.equal(second.reused, false)
  assert.equal(second.updated, true)
  assert.equal(await readFile(join(second.path, second.generatedFiles.entries[0].payload), 'utf8'), 'after')
  const rows = (await f.success('cleanup-files', { sessionId: session.id })).files
  const row = rows.find(item => item.source === 'delivered')
  assert.equal(row.readOnly, false)
  const ref = { source: row.source, sessionId: session.id, id: row.id }
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [ref] })
  const missingConfirmation = await f.request('cleanup-remove', { token: plan.token })
  assert.equal(missingConfirmation.status, 400)
  assert.equal(await exists(output), true)
  await writeFile(output, 'newer change', { mode: 0o600 })
  const changed = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(changed.result.removed, 0)
  assert.equal(changed.result.retained, 1)
  assert.equal(await readFile(output, 'utf8'), 'newer change')
  await f.success('create', { sessionId: session.id })
  const { plan: current } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [ref] })
  const removed = await f.success('cleanup-remove', { token: current.token, confirmed: true })
  assert.equal(removed.result.removed, 1)
  assert.equal(await exists(output), false)
  assert.equal(await exists(second.path), true)
  const refreshed = (await f.success('create', { sessionId: session.id })).backup
  assert.equal(refreshed.generatedFiles.entries.length, 1, 'A missing cleaned source retains its previous verified payload')
  const failure = await f.request('cleanup-remove', { token: current.token, confirmed: true })
  assert.equal(failure.status, 409)
}))


test('another live session protects an unpresented write/create file reference during confirmed cleanup', () => fixture(async f => {
  const output = await f.file('unpresented-shared.txt')
  const producer = await f.add([output])
  const callId = 'fixture-unpresented-create'
  const consumer = await f.add([], [
    { type: 'tool/call', data: { callId, name: 'write', arguments: JSON.stringify({ file_path: output, content: 'generated fixture contents' }) } },
    { type: 'tool/result', data: { message: { toolCallId: callId, source: { kind: 'tool', callId } }, meta: { operation: 'create', path: output } } },
  ])
  const consumerLog = await readFile(consumer.log, 'utf8')
  const { deleted } = await f.success('delete', { sessionId: producer.id, deletionScope: 'generated' })
  assert.equal(deleted.cleanup, undefined)
  assert.equal(await readFile(output, 'utf8'), 'generated fixture contents')
  assert.equal(await readFile(consumer.log, 'utf8'), consumerLog)
  const [backup] = (await f.success('list')).backups
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  const entry = manifest.generatedFiles.entries.find(row => row.path === output)
  assert.ok(entry, 'The producer still receives a verified payload before source cleanup is refused')
  assert.equal(await readFile(join(backup.path, entry.payload), 'utf8'), 'generated fixture contents')
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.equal(await readFile(output, 'utf8'), 'generated fixture contents')
  assert.equal(await readFile(consumer.log, 'utf8'), consumerLog)
}))

test('restore conflict refuses before writing other outputs or consuming the backup', () => fixture(async f => {
  const one = await f.file('one.txt', 'one')
  const two = await f.file('two.txt', 'two')
  const session = await f.add([one, two])
  await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })
  assert.equal(await readFile(one, 'utf8'), 'one')
  assert.equal(await readFile(two, 'utf8'), 'two')
  const [backup] = (await f.success('list')).backups
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal(plan.count, 2)
  assert.equal((await f.success('cleanup-remove', { token: plan.token, confirmed: true })).result.removed, 2)
  assert.equal(await exists(backup.path), true)
  await writeFile(two, 'user replacement', { mode: 0o600 })
  const result = await f.request('restore', { path: backup.path })
  assert.ok(result.status >= 400)
  assert.equal(await exists(one), false)
  assert.equal(await readFile(two, 'utf8'), 'user replacement')
  assert.equal(await exists(session.log), false)
  assert.equal(await exists(backup.path), true)
}))

test('cleanup switch stays off while explicit confirmation can remove a backed generated source', () => fixture(async f => {
  const output = await f.file('manual.txt')
  const session = await f.add([output])
  const result = (await f.success('delete', { sessionId: session.id, deletionScope: 'session' })).deleted
  assert.equal(result.cleanup, undefined)
  assert.equal(await exists(output), true)
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal(plan.count, 1)
  const removed = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(removed.result.removed, 1)
  assert.equal(await exists(output), false)
  const [backup] = (await f.success('list')).backups
  assert.equal(await exists(backup.path), true)
  await f.success('remove', { path: backup.path })
  assert.equal(await exists(backup.path), false)
}, false))

test('user upload original presented as a deliverable remains unowned and untouched', () => fixture(async f => {
  const original = await f.file('user-upload.txt', 'user original')
  const session = await f.add([original], [{ type: 'user/message', data: { content: [{ type: 'file', path: original, name: basename(original) }] } }])
  const deleted = (await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })).deleted
  assert.equal(deleted.cleanup, undefined)
  assert.equal(await readFile(original, 'utf8'), 'user original')
  const [backup] = (await f.success('list')).backups
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.generatedFiles.entries.length, 0)
  assert.ok(manifest.generatedFiles.skipped.length > 0)
  const selected = await f.request('cleanup-remove-preview', { scope: 'all' })
  assert.equal(selected.status, 409)
  await f.success('remove', { path: backup.path })
  assert.equal(await readFile(original, 'utf8'), 'user original')
}))


for (const retainedBackup of [false, true]) {
  test(`a filename-only ${retainedBackup ? 'backup' : 'session'} input match remains unverified`, () => fixture(async f => {
    const output = await f.file('same-name.txt')
    const producer = await f.add([output])
    const consumer = await f.add([], [{ type: 'user/message', data: { content: [{ type: 'file', name: basename(output) }] } }])
    if (retainedBackup) await f.success('delete', { sessionId: consumer.id })
    await f.success('delete', { sessionId: producer.id })
    const row = (await f.success('cleanup-files', { sessionId: producer.id })).files.find(item => item.source === 'delivered')
    const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [{ source: 'delivered', sessionId: producer.id, id: row.id }] })
    const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
    assert.equal(result.removed, 0)
    assert.equal(result.retained, 1)
    assert.equal(result.retainedDetails, undefined)
    assert.match(result.failed[0].reason, /same filename.*source path cannot be verified/)
    assert.equal(await exists(output), true)
  }))
}

test('an unverifiable backup reference retains a generated source', () => fixture(async f => {
  const output = await f.file('protected-reference.txt')
  const producer = await f.add([output])
  const other = await f.add([])
  const backup = (await f.success('create', { sessionId: other.id })).backup
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  await writeFile(manifestPath, JSON.stringify({ ...manifest, sessionId: producer.id }), { mode: 0o600 })
  const deleted = (await f.success('delete', { sessionId: producer.id, deletionScope: 'generated' })).deleted
  assert.equal(deleted.cleanup, undefined)
  assert.equal(await exists(output), true)
  const row = (await f.success('cleanup-files', { sessionId: producer.id })).files.find(row => row.source === 'delivered')
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'selected', items: [{ source: 'delivered', sessionId: producer.id, id: row.id }] })
  const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
  assert.equal(result.removed, 0)
  assert.equal(result.retained, 1)
  assert.match(result.failed[0].reason, /references cannot be verified/i)
  assert.equal(await exists(output), true)
}))

for (const refused of [false, true]) {
  test(`loaded session delivery references protect sources when flush is ${refused ? 'refused' : 'successful'}`, () => fixture(async f => {
    const output = await f.file('live-reference.txt')
    const producer = await f.add([output])
    const consumer = await f.add([])
    const loaded = { seq: 1 }
    let flushed = false
    f.services.set('sessions', {
      get: () => undefined,
      list: () => [loaded],
      async flush(session) {
        assert.equal(session, loaded)
        flushed = true
        if (refused) return false
        consumer.events = [presented(output)]
        consumer.revision++
        await writeFile(consumer.log, [consumer.header, ...consumer.events].map(JSON.stringify).join('\n') + '\n', { mode: 0o600 })
        return true
      },
    })
    const deleted = (await f.success('delete', { sessionId: producer.id, deletionScope: 'generated' })).deleted
    assert.equal(deleted.cleanup, undefined)
    assert.equal(await exists(output), true)
    const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
    const { result } = await f.success('cleanup-remove', { token: plan.token, confirmed: true })
    assert.equal(flushed, true)
    assert.equal(result.removed, 0)
    assert.equal(result.retained, 1)
    assert.equal(await exists(output), true)
  }))
}

for (const key of ['generatedFiles', 'artifactFiles']) {
  for (const version of [3, 4]) test(`restore refuses a version ${version} backup with a missing ${key} manifest`, () => fixture(async f => {
    const output = await f.file('manifest-protected.txt')
    const session = await f.add([output])
    const artifact = await f.services.get('sessionArtifacts').save(session.id, 'registered.txt', 'registered fixture contents')
    await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })
    assert.equal(await readFile(output, 'utf8'), 'generated fixture contents')
    assert.equal(await readFile(artifact.path, 'utf8'), 'registered fixture contents')
    const [backup] = (await f.success('list')).backups
    const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
    assert.equal(plan.count, 2)
    assert.equal((await f.success('cleanup-remove', { token: plan.token, confirmed: true })).result.removed, 2)
    assert.equal(await exists(backup.path), true)
    const manifestPath = join(backup.path, 'backup.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    const payloadPath = join(backup.path, manifest[key].entries[0].payload)
    const originalPayload = await readFile(payloadPath, 'utf8')
    manifest.version = version
    if (version === 3) delete manifest.attachmentFiles
    delete manifest[key]
    await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 })
    const restored = await f.request('restore', { path: backup.path })
    assert.equal(restored.status, 400)
    assert.equal(await exists(output), false)
    assert.equal(await exists(artifact.path), false)
    assert.equal(await exists(session.log), false)
    assert.equal(await exists(backup.path), true)
    assert.equal(await readFile(payloadPath, 'utf8'), originalPayload)
  }))
  for (const damage of ['missing', 'empty']) {
    test(`backup refresh retains the last ${key} payload when its manifest is ${damage}`, () => fixture(async f => {
      const output = await f.file('retained-payload.txt')
      const session = await f.add([output])
      await f.services.get('sessionArtifacts').save(session.id, 'registered.txt', 'registered fixture contents')
      const backup = (await f.success('create', { sessionId: session.id })).backup
      const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
      assert.equal(plan.count, 2)
      assert.equal((await f.success('cleanup-remove', { token: plan.token, confirmed: true })).result.removed, 2)
      const manifestPath = join(backup.path, 'backup.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
      const payloadPath = join(backup.path, manifest[key].entries[0].payload)
      const originalPayload = await readFile(payloadPath, 'utf8')
      if (damage === 'missing') delete manifest[key]
      else manifest[key].entries = []
      await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 })
      const refreshed = await f.request('create', { sessionId: session.id })
      assert.ok(refreshed.status >= 400)
      assert.equal(await exists(session.log), true)
      assert.equal(await readFile(payloadPath, 'utf8'), originalPayload)
    }))
  }
}

test('confirmed file cleanup and backup removal retain generated ownership across restore and rebackup', () => fixture(async f => {
  const session = await f.add()
  const project = join(f.workspace, 'owned-project')
  const nested = join(project, 'output')
  const output = join(nested, 'report.txt')
  const result = await f.nativeWrite(session, output)
  assert.equal(result.meta.sessionBackupCreatedFiles.length, 1)
  assert.deepEqual(result.meta.sessionBackupCreatedDirectories.map(row => row.path), [project, nested])
  const originalLog = await readFile(session.log, 'utf8')
  const firstDelete = (await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })).deleted
  assert.equal(firstDelete.cleanup, undefined)
  assert.equal(await readFile(output, 'utf8'), 'native generated contents')
  assert.equal(await exists(project), true)
  const [backup] = (await f.success('list')).backups
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.generatedFiles.version, 2)
  assert.deepEqual(manifest.generatedFiles.directories.map(row => row.path).sort(), [project, nested].sort())
  assert.equal(await readFile(join(backup.path, manifest.generatedFiles.entries[0].payload), 'utf8'), 'native generated contents')
  const { plan: firstPlan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal(firstPlan.count, 1, 'Directory provenance is read-only in the file selection')
  assert.equal((await f.success('cleanup-remove', { token: firstPlan.token, confirmed: true })).result.removed, 1)
  // Simulate missing empty folders only after validating their backup provenance and cleaning the selected source.
  await f.removeDirectory(nested)
  await f.removeDirectory(project)
  const { restored } = await f.success('restore', { path: backup.path })
  assert.equal(restored.backupConsumed, true)
  assert.equal(await readFile(output, 'utf8'), 'native generated contents')
  assert.equal(await readFile(session.log, 'utf8'), originalLog, 'Restoration never rewrites historical tool events')
  assert.equal(await exists(join(session.dir, '.session-backup-generated-restore.jsonl')), true)
  const secondDelete = (await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })).deleted
  assert.equal(secondDelete.cleanup, undefined)
  assert.equal(await readFile(output, 'utf8'), 'native generated contents')
  const [secondBackup] = (await f.success('list')).backups
  const secondManifest = JSON.parse(await readFile(join(secondBackup.path, 'backup.json'), 'utf8'))
  assert.deepEqual(secondManifest.generatedFiles.directories.map(row => row.path).sort(), [project, nested].sort())
  assert.equal(await readFile(join(secondBackup.path, secondManifest.generatedFiles.entries[0].payload), 'utf8'), 'native generated contents')
  const { plan: secondPlan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal((await f.success('cleanup-remove', { token: secondPlan.token, confirmed: true })).result.removed, 1)
  await f.removeDirectory(nested)
  await f.removeDirectory(project)
  await f.success('restore', { path: secondBackup.path })
  assert.equal(await readFile(session.log, 'utf8'), originalLog)
  const thirdDelete = (await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })).deleted
  assert.equal(thirdDelete.cleanup, undefined)
  assert.equal(await readFile(output, 'utf8'), 'native generated contents')
  const [thirdBackup] = (await f.success('list')).backups
  const { removed } = await f.success('remove', { path: thirdBackup.path, deletionScope: 'generated' })
  assert.deepEqual(removed.cleanup.failed, [])
  assert.equal(removed.cleanup.removed, 3, 'The total includes the generated file and both owned directories')
  assert.equal(removed.cleanup.directoriesRemoved, 2)
  assert.equal(await exists(project), false)
}))

test('generated cleanup keeps pre-existing folders and nonempty owned folders with unrelated content', () => fixture(async f => {
  const session = await f.add()
  const existing = join(f.workspace, 'pre-existing')
  await mkdir(existing)
  const owned = join(existing, 'created-folder')
  const output = join(owned, 'report.txt')
  const result = await f.nativeWrite(session, output)
  assert.deepEqual(result.meta.sessionBackupCreatedDirectories.map(row => row.path), [owned])
  const unrelated = join(owned, 'user-note.txt')
  await writeFile(unrelated, 'keep unrelated bytes', { mode: 0o600 })
  const { deleted } = await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })
  assert.equal(deleted.cleanup, undefined)
  assert.equal(await readFile(output, 'utf8'), 'native generated contents')
  assert.equal(await exists(existing), true)
  assert.equal(await exists(owned), true)
  assert.equal(await readFile(unrelated, 'utf8'), 'keep unrelated bytes')
  const [backup] = (await f.success('list')).backups
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.deepEqual(manifest.generatedFiles.directories.map(row => row.path), [owned])
  assert.equal(manifest.generatedFiles.entries.some(row => row.path === unrelated), false)
  const response = await f.request('remove', { path: backup.path, deletionScope: 'generated' })
  assert.equal(response.status, 409, JSON.stringify(response.data))
  const error = response.data.error
  assert.equal(error.code, 'session-backup/cleanup-incomplete')
  assert.equal(error.details.backupRetained, true)
  assert.equal(await exists(backup.path), true)
  assert.equal(await exists(output), true, 'A nonempty owned directory is detected before any source unlink')
  assert.equal(await exists(existing), true)
  assert.equal(await exists(owned), true)
  assert.equal(await readFile(unrelated, 'utf8'), 'keep unrelated bytes')
  assert.ok(error.details.cleanup.failed.some(row => row.path === owned), 'Nonempty directory retention is explained')
}))

test('failed receipt append rolls back restored files and folders and preserves the backup', () => fixture(async f => {
  const session = await f.add()
  const project = join(f.workspace, 'receipt-rollback-project')
  const output = join(project, 'report.txt')
  await f.nativeWrite(session, output)
  await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })
  assert.equal(await readFile(output, 'utf8'), 'native generated contents')
  const [firstBackup] = (await f.success('list')).backups
  const firstManifest = JSON.parse(await readFile(join(firstBackup.path, 'backup.json'), 'utf8'))
  assert.equal(await readFile(join(firstBackup.path, firstManifest.generatedFiles.entries[0].payload), 'utf8'), 'native generated contents')
  const { plan: firstPlan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal((await f.success('cleanup-remove', { token: firstPlan.token, confirmed: true })).result.removed, 1)
  await f.removeDirectory(project)
  await f.success('restore', { path: firstBackup.path })
  await f.success('delete', { sessionId: session.id, deletionScope: 'generated' })
  assert.equal(await readFile(output, 'utf8'), 'native generated contents')
  const [backup] = (await f.success('list')).backups
  const { plan: secondPlan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal((await f.success('cleanup-remove', { token: secondPlan.token, confirmed: true })).result.removed, 1)
  await f.removeDirectory(project)
  const receiptPath = join(backup.path, '.session-backup-generated-restore.jsonl')
  const receiptBefore = await readFile(receiptPath, 'utf8')
  await chmod(receiptPath, 0o400)
  const response = await f.request('restore', { path: backup.path })
  assert.notEqual(response.status, 200, 'An unwritable copied receipt refuses restoration')
  assert.equal(await exists(project), false, 'Newly restored descendants and owned folders roll back')
  assert.equal(await exists(session.dir), false, 'Partial live Session directory rolls back')
  assert.equal(await exists(backup.path), true, 'The only backup remains available')
  assert.equal(await readFile(receiptPath, 'utf8'), receiptBefore, 'Backup receipt remains unchanged')
  await chmod(receiptPath, 0o600)
  await f.success('restore', { path: backup.path })
  assert.equal(await readFile(output, 'utf8'), 'native generated contents')
}))



test('multiple work-root presentations survive backup, confirmed cleanup, restore and rebackup routes', () => fixture(async f => {
  const first = await f.file('root-report.txt')
  const worktree = join(f.root, 'worktree')
  await mkdir(worktree, { mode: 0o700 })
  const second = join(worktree, 'worktree-report.txt')
  await writeFile(second, 'worktree generated contents', { mode: 0o600 })
  const session = await f.add([], [
    presented('root-report.txt'), { type: 'workspace-root/change', data: { cwd: worktree } },
    presented('worktree-report.txt'), presented(second),
    { type: 'workspace-root/change', data: { cwd: f.workspace } }, presented(first),
  ])
  const backup = (await f.success('create', { sessionId: session.id })).backup
  assert.equal(backup.generatedFiles.version, 3)
  assert.deepEqual(backup.generatedFiles.roots, [f.workspace, worktree].sort())
  assert.deepEqual(backup.generatedFiles.entries.map(entry => entry.path).sort(), [first, second].sort())
  const rows = (await f.success('cleanup-files', { sessionId: session.id })).files
  assert.equal(rows.filter(row => row.source === 'delivered').length, 2, 'relative and absolute events deduplicate after switches')
  const { plan } = await f.success('cleanup-remove-preview', { scope: 'all' })
  assert.equal(plan.count, 2)
  assert.equal((await f.success('cleanup-remove', { token: plan.token, confirmed: true })).result.removed, 2)
  await f.success('delete', { sessionId: session.id })
  const [retained] = (await f.success('list')).backups
  const manifest = JSON.parse(await readFile(join(retained.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.generatedFiles.entries.length, 2, 'rebackup reuses both missing work-root payloads')
  const { restored } = await f.success('restore', { path: retained.path })
  assert.equal(restored.generatedFiles.restored, 2)
  assert.equal(await readFile(first, 'utf8'), 'generated fixture contents')
  assert.equal(await readFile(second, 'utf8'), 'worktree generated contents')
}))

test('quoted and annotated local inputs stay unowned through public backup and cleanup inventory', () => fixture(async f => {
  const spellings = [path => `@${path}`, path => `@"${path}"`, path => '`' + path + '`', path => `[input](<${path}>)`]
  for (const [index, spelling] of spellings.entries()) {
    const path = await f.file(index === 0 ? 'plain-input.txt' : `user original ${index}.txt`, 'user input contents')
    const session = await f.add([path], [{ type: 'user/message', data: { content: [{ type: 'text', text: spelling(path) }] } }])
    const backup = (await f.success('create', { sessionId: session.id })).backup
    assert.equal(backup.generatedFiles.entries.length, 0)
    const rows = (await f.success('cleanup-files', { sessionId: session.id })).files
    assert.ok(rows.every(row => row.readOnly))
    await f.success('delete', { sessionId: session.id })
    assert.equal(await readFile(path, 'utf8'), 'user input contents')
  }
}))
