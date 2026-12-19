/**
 * Restore-route tests.
 *
 * A successful restore consumes its backup (restore = take back), attaches the
 * session to the Workspace that owns its `cwd`, or — when no Workspace matches
 * — reports the Sidebar's native 「未分组」 bucket instead of a failure. A
 * refused restore (the session is already there) keeps the backup untouched.
 *
 * Runs with plain `node test/restore-route.mjs`.
 */
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, stat as fsstat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { tmpdir } from 'node:os'
import { apply, createBackup } from '../index.js'
import { fixtureTrash, fixtureTrashItem } from './fixtures/trash.mjs'
import { SessionArtifactStore } from '../artifacts.js'

const SESSION = 'session-restore-1'
const PROJ = '--Users-overspread-projects-demo--'
const WORKSPACE = '/Users/overspread/projects/demo'

const exists = (p) =>
  fsstat(p).then(
    () => true,
    () => false,
  )

function ok(message) {
  console.log(`✓ ${message}`)
}

function fail(message) {
  console.error(`✗ ${message}`)
  process.exitCode = 1
}

/** Fake Host ctx: connection.fetch registry + an optional workspace registry. */
function fakeCtx(registry) {
  const routes = new Map()
  const ctx = {
    logger: { warn: () => {}, error: () => {} },
    get: (name) => (name === 'workspaceRegistry' ? registry : undefined),
    connection: {
      fetch: {
        register: (route) => {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
    effect: (fn) => {
      const dispose = fn()
      return () => dispose?.()
    },
  }
  return { ctx, routes }
}

/** One backup directory (manifest + one log file) with no live session yet. */
async function makeHome(kind) {
  const home = await realpath(await mkdtemp(join(await realpath(tmpdir()), `dsh-sb-restore-${kind}-`)))
  const dest = join(home, 'sessions', PROJ, SESSION)
  const group = join(home, 'backups', 'sessions', SESSION)
  const backupDir = join(group, '20261021-120000-Greeting')
  await mkdir(backupDir, { recursive: true })
  await writeFile(join(backupDir, 'session.v4.jsonl.zstd'), 'log-bytes')
  await writeFile(
    join(backupDir, 'backup.json'),
    JSON.stringify({
      version: 1,
      sessionId: SESSION,
      title: 'Greeting',
      dirName: '20261021-120000-Greeting',
      createdAt: new Date().toISOString(),
      sourcePath: dest,
      files: 1,
      bytes: 9,
      consistent: true,
      inconsistent: [],
    }),
  )
  return { home, dest, group, backupDir }
}

async function post(routes, path, body) {
  const route = routes.get(path)
  assert.ok(route, `route ${path} registered`)
  return await route.fetch(
    new Request(`http://127.0.0.1${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  )
}

/** No workspace registry → the session lands in the native ungrouped bucket. */
async function runUngroupedAndConsume() {
  const home = await makeHome('ungrouped')
  const { ctx, routes } = fakeCtx(undefined)
  apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })

  let res = await post(routes, '/api/session.backup.restore', { path: home.backupDir })
  assert.equal(res.status, 200, `restore answers 200 (got ${res.status})`)
  const restored = (await res.json()).restored
  assert.equal(restored.placement, 'ungrouped', 'placement reports the ungrouped bucket')
  assert.equal(restored.attached, false, 'no workspace to attach to')
  assert.equal(restored.backupConsumed, true, 'restore consumes its backup')
  assert.equal(restored.pinned, false, 'no registry means no pin attempt')
  assert.equal(await exists(home.dest), true, 'session files restored')
  assert.equal(await exists(home.backupDir), false, 'backup directory removed')
  assert.equal(await exists(home.group), false, 'empty session group pruned')
  ok('[ungrouped] files restored, backup consumed, group pruned, placement=ungrouped')

  // A second backup of the same session, restored while the session exists →
  // 409 conflict, and the copy is kept (never a silent overwrite).
  await mkdir(home.backupDir, { recursive: true })
  await writeFile(join(home.backupDir, 'session.v4.jsonl.zstd'), 'log-bytes')
  await writeFile(
    join(home.backupDir, 'backup.json'),
    JSON.stringify({
      version: 1,
      sessionId: SESSION,
      title: 'Greeting',
      dirName: '20261021-120000-Greeting',
      createdAt: new Date().toISOString(),
      sourcePath: home.dest,
      files: 1,
      bytes: 9,
      consistent: true,
      inconsistent: [],
    }),
  )
  res = await post(routes, '/api/session.backup.restore', { path: home.backupDir })
  assert.equal(res.status, 409, `conflict answers 409 (got ${res.status})`)
  assert.equal((await res.json()).error.code, 'session-backup/conflict')
  assert.equal(await exists(home.backupDir), true, 'refused restore keeps the backup')
  assert.equal(await exists(home.dest), true, 'existing session left untouched')
  ok('[ungrouped] restore over an existing session: 409, backup kept')

  await rm(home.home, { recursive: true, force: true })
}

/** A matching Workspace re-attaches the session and still consumes the backup. */
async function runAttached() {
  const home = await makeHome('attached')
  const calls = []
  const registry = {
    readSessionHeader: async () => ({ cwd: WORKSPACE }),
    list: () => [
      {
        id: 'ws-1',
        path: WORKSPACE,
        attachSession: async (sessionId) => calls.push(sessionId),
      },
    ],
    pinSession: async (sessionId) => calls.push(`pin:${sessionId}`),
  }
  const { ctx, routes } = fakeCtx(registry)
  apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })

  const res = await post(routes, '/api/session.backup.restore', { path: home.backupDir })
  assert.equal(res.status, 200)
  const restored = (await res.json()).restored
  assert.equal(restored.attached, true, 'session re-attached')
  assert.equal(restored.placement, 'workspace')
  assert.equal(restored.workspaceId, 'ws-1')
  assert.equal(restored.pinned, true, 'restore pins the session to the front of its group')
  assert.deepEqual(calls, [SESSION, `pin:${SESSION}`], 'attachSession then pinSession got the restored id')
  assert.equal(restored.backupConsumed, true)
  assert.equal(await exists(home.backupDir), false, 'backup consumed')
  assert.equal(await exists(home.dest), true, 'files restored')
  ok('[attached] re-attached to its workspace, pinned to the front, backup consumed')

  await rm(home.home, { recursive: true, force: true })
}

/** Retired retention requests cannot silently consume an old client's copy. */
async function runRemovedRetentionPolicy() {
  const home = await makeHome('retention-policy')
  const { ctx, routes } = fakeCtx(undefined)
  apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
  try {
    const log = await readFile(join(home.backupDir, 'session.v4.jsonl.zstd'))
    const manifest = await readFile(join(home.backupDir, 'backup.json'))
    for (const keepBackup of [true, null, 'true', 1]) {
      const response = await post(routes, '/api/session.backup.restore', { path: home.backupDir, keepBackup })
      assert.equal(response.status, 400, `unsupported keepBackup=${JSON.stringify(keepBackup)} is rejected`)
      assert.equal((await response.json()).error.code, 'session-backup/bad-request')
      assert.equal(await exists(home.dest), false, 'rejected retention requests never restore a session')
      assert.deepEqual(await readFile(join(home.backupDir, 'session.v4.jsonl.zstd')), log)
      assert.deepEqual(await readFile(join(home.backupDir, 'backup.json')), manifest)
    }
    const response = await post(routes, '/api/session.backup.restore', { path: home.backupDir, keepBackup: false })
    assert.equal(response.status, 200, 'legacy false remains compatible with consume-on-success')
    const { restored } = await response.json()
    assert.equal(restored.backupConsumed, true)
    assert.equal(Object.hasOwn(restored, 'backupRetained'), false)
    assert.equal(await exists(home.backupDir), false)
    assert.equal(await exists(home.dest), true)
    ok('[restore policy] retention requests refused without mutations; legacy false still consumes the backup')
  } finally {
    const target = await realpath(home.home)
    assert.equal(dirname(target), await realpath(tmpdir()))
    assert.ok(basename(target).startsWith('dsh-sb-restore-retention-policy-'))
    await rm(target, { recursive: true, force: true })
  }
}

/** A refused pin must never fail an already-successful restore. */
async function runPinRefused() {
  const home = await makeHome('pin-refused')
  const registry = {
    readSessionHeader: async () => ({ cwd: WORKSPACE }),
    list: () => [{ id: 'ws-1', path: WORKSPACE, attachSession: async () => {} }],
    pinSession: async () => { throw new Error('session is archived') },
  }
  const { ctx, routes } = fakeCtx(registry)
  apply(ctx, { home: home.home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })

  const res = await post(routes, '/api/session.backup.restore', { path: home.backupDir })
  assert.equal(res.status, 200, `pin refusal keeps restore successful (got ${res.status})`)
  const restored = (await res.json()).restored
  assert.equal(restored.attached, true, 'session still re-attached')
  assert.equal(restored.pinned, false, 'pin failure reported instead of thrown')
  assert.equal(await exists(home.dest), true, 'files restored')
  assert.equal(await exists(home.backupDir), false, 'backup consumed')
  ok('[attached] pin refusal is best-effort: restore still succeeds and consumes the backup')

  await rm(home.home, { recursive: true, force: true })
}

async function runV3ArtifactRestore() {
  const parent = await realpath(tmpdir())
  const home = await realpath(await mkdtemp(join(parent, 'dsh-sb-restore-v4-')))
  assert.equal(dirname(home), parent)
  assert.ok(basename(home).startsWith('dsh-sb-restore-v4-'))
  const identity = await lstat(home)
  const owned = async path => {
    assert.equal(await realpath(home), home)
    const target = resolve(path)
    const rel = relative(home, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), 'every mutation belongs to this fixture')
    assert.equal(await realpath(dirname(target)), dirname(target))
    return target
  }
  try {
    const dest = join(home, 'sessions', PROJ, SESSION)
    await mkdir(dest, { recursive: true })
    const logContent = `${JSON.stringify({ type: 'session', id: SESSION })}\n${JSON.stringify({ type: 'fixture', data: 'restorable log' })}\n`
    await writeFile(join(dest, 'session.v4.jsonl'), logContent)
    const store = new SessionArtifactStore(home)
    const bytes = Buffer.from([0, 255, 32, 126, 10, 128])
    const artifact = await store.save(SESSION, 'original.bin', bytes)
    let checkedBeforeAttach = false
    const registry = {
      async readSessionHeader(id) {
        assert.equal(id, SESSION)
        assert.deepEqual(await readFile(artifact.path), bytes, 'artifact bytes are restored before the session is exposed')
        const [row] = await store.files(id)
        assert.equal(row.id, artifact.id)
        assert.deepEqual(row.paths, [artifact.path])
        checkedBeforeAttach = true
        return { cwd: WORKSPACE }
      },
      list: () => [{ id: 'ws-v4', path: WORKSPACE, attachSession: async id => {
        assert.equal(id, SESSION)
        assert.equal(checkedBeforeAttach, true)
      } }],
      pinSession: async id => assert.equal(id, SESSION),
    }
    const { ctx, routes } = fakeCtx(registry)
    const backup = await createBackup(ctx, SESSION, { home })
    const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
    assert.equal(manifest.version, 4)
    const entry = manifest.artifactFiles.entries.find(entry => entry.id === artifact.id)
    assert.ok(entry)
    assert.deepEqual(await readFile(join(backup.path, entry.payload)), bytes)
    await rm(artifact.path)
    await rm(join(home, 'session-artifacts', 'registry', `${SESSION}.json`))
    assert.equal(await exists(artifact.path), false)
    assert.equal(await exists(join(home, 'session-artifacts', 'registry', `${SESSION}.json`)), false)
    await rm(await owned(dest), { recursive: true })
    apply(ctx, { home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
    const response = await post(routes, '/api/session.backup.restore', { path: backup.path })
    assert.equal(response.status, 200)
    const { restored } = await response.json()
    assert.equal(restored.backupConsumed, true)
    assert.equal(restored.attached, true)
    assert.equal(restored.pinned, true)
    assert.deepEqual(restored.artifactFiles, { restored: 1, existing: 0 })
    assert.deepEqual(await readFile(artifact.path), bytes)
    assert.equal(await readFile(join(dest, 'session.v4.jsonl'), 'utf8'), logContent)
    assert.equal(await exists(join(dest, '.artifact-files')), false)
    assert.equal(await exists(join(dest, '.generated-files')), false)
    assert.equal(await exists(backup.path), false)
    ok('[v4] artifact bytes and original id/path restored before attachment; payload consumed')
  } finally {
    const target = await realpath(home)
    const current = await lstat(target)
    assert.equal(target, home)
    assert.equal(dirname(target), parent)
    assert.equal(current.dev, identity.dev)
    assert.equal(current.ino, identity.ino)
    await rm(target, { recursive: true, force: true })
  }
}

await runUngroupedAndConsume()
await runAttached()
await runRemovedRetentionPolicy()
await runPinRefused()
await runV3ArtifactRestore()
console.log(process.exitCode ? '✗ FAIL' : '✓ all restore-route tests passed')
