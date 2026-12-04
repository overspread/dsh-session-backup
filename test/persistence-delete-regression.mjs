/** Delete a cold, ungrouped fixture through the real installed JSONL backend, then list again. */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { apply as applyBackup, listBackups, backupRoot } from '../index.js'

const anchor = process.env.DSH_INSTALL_DIR
assert.ok(anchor, 'DSH_INSTALL_DIR must identify the installed Harness used for this integration test')
const requireHost = createRequire(join(anchor, 'package.json'))
const { Context } = requireHost('@deepseek-ai/cordis')
const persistencePlugin = requireHost('@deepseek-ai/dsh-session-persistence-jsonl')
const { SESSION_FORMAT_VERSION } = requireHost('@deepseek-ai/dsh-session')
const home = await mkdtemp(join(tmpdir(), 'dsh-backup-persistence-delete-'))
const id = 'session-delete-reload-fixture'
const root = new Context()
const mount = root.plugin(persistencePlugin, { root: join(home, 'sessions'), compression: 'none' })
let freshRoot
try {
  await mount.await()
  const persistence = root.get('sessionPersistence')
  assert.ok(persistence)
  const handle = await persistence.create({
    version: SESSION_FORMAT_VERSION, id, createdAt: 1, cwd: '/fixture/ungrouped', isSeeded: false,
  })
  await handle.flush()
  await handle.close()
  assert.ok((await persistence.list()).some(entry => entry.header.id === id))
  const routes = new Map()
  const warnings = []
  applyBackup({
    get: key => root.get(key),
    logger: { warn: message => warnings.push(message), error: message => warnings.push(message) },
    waterfall: async () => [], parallel: async () => {}, emit() {},
    connection: { fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } } },
    effect: run => run(),
  }, { home })
  const response = await routes.get('/api/session.backup.delete').fetch(new Request('http://localhost/api/session.backup.delete', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: id }),
  }))
  const payload = await response.json()
  assert.equal(response.status, 200, JSON.stringify({ payload, warnings }))
  assert.equal(payload.deleted.deleted, true)
  assert.equal((await listBackups(backupRoot(home))).length, 1, 'delete saves one backup')
  assert.equal(await persistence.stat(id), undefined, 'deleted session must stay absent from stat')
  assert.equal((await persistence.list()).some(entry => entry.header.id === id), false,
    'deleted ungrouped session must stay absent when the sidebar reloads')
  freshRoot = new Context()
  await freshRoot.plugin(persistencePlugin, { root: join(home, 'sessions'), compression: 'none' }).await()
  assert.equal((await freshRoot.get('sessionPersistence').list()).some(entry => entry.header.id === id), false,
    'deleted ungrouped session must stay absent from a fresh backend')
  console.log('✓ real JSONL backend: backup exists, deleted ungrouped session stays absent after fresh listing')
} finally {
  await freshRoot?.fiber.dispose()
  await root.fiber.dispose()
  const target = await realpath(home)
  const temp = await realpath(tmpdir())
  const rel = relative(temp, target)
  assert.ok(rel.startsWith('dsh-backup-persistence-delete-') && !isAbsolute(rel) && !rel.includes('..'))
  await rm(resolve(target), { recursive: true, force: true })
}
