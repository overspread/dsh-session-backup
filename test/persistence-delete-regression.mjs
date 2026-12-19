/** Delete a cold, ungrouped fixture through the real installed JSONL backend, then list again. */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { apply as applyBackup, listBackups, backupRoot } from '../index.js'
import { fixtureTrash, fixtureTrashItem } from './fixtures/trash.mjs'

const anchor = process.env.DSH_INSTALL_DIR
assert.ok(anchor, 'DSH_INSTALL_DIR must identify the installed Harness used for this integration test')
const requireHost = createRequire(join(anchor, 'package.json'))
const { Context } = requireHost('@deepseek-ai/cordis')
const persistencePlugin = requireHost('@deepseek-ai/dsh-session-persistence-jsonl')
const { SESSION_FORMAT_VERSION } = requireHost('@deepseek-ai/dsh-session')
const home = await realpath(await mkdtemp(join(await realpath(tmpdir()), 'dsh-backup-persistence-delete-')))
const homeIdentity = await lstat(home)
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
  }, { home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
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

  // Exercise the actual store-owned append gate in addition to the cold log.
  await root.plugin(requireHost('@deepseek-ai/dsh-session-store').default).await()
  await root.plugin(requireHost('@deepseek-ai/dsh-session-data-persisted').default).await()
  const sessions = root.get('sessions')
  const sessionData = root.get('sessionData')
  const liveAgents = new Map()
  const agentService = { get: sessionId => liveAgents.get(sessionId) }
  const liveRoutes = new Map()
  applyBackup({
    get: key => key === 'agents' ? agentService : root.get(key),
    logger: { warn: message => warnings.push(message), error: message => warnings.push(message) },
    events: root.events, waterfall: (...args) => root.waterfall(...args), parallel: (...args) => root.parallel(...args), emit() {},
    connection: { fetch: { register(route) { liveRoutes.set(route.path, route); return () => liveRoutes.delete(route.path) } } },
    effect: run => run(),
  }, { home }, { trashBackup: fixtureTrash, trashItem: fixtureTrashItem })
  for (const scenario of ['idle', 'incoming', 'initializing', 'failed-removal-retry', 'stop-tail', 'stop-error']) {
    const incoming = scenario === 'incoming'
    const initializing = scenario === 'initializing'
    const retry = scenario === 'failed-removal-retry'
    const liveId = `session-native-idle-${scenario}`
    const data = await sessionData.create({ version: SESSION_FORMAT_VERSION, id: liveId, createdAt: 2, cwd: '/fixture/ungrouped', isSeeded: false })
    const session = sessions.prepare(data, { mode: 'create' })
    await data.flush()
    await persistence.flush() // Materialize a header-only pending Session too.
    const detach = sessions.enter(session)
    sessions.announce(session)
    let cancelCalls = 0
    let maintaining = false
    const agent = { id: liveId, session, inbox: { nextTurn: [], nextStep: [] }, status: 'idle',
      cancel() { cancelCalls++ },
      runMaintenance: operation => {
        if (maintaining) throw new Error('already has active work')
        maintaining = true
        return Promise.resolve().then(operation).finally(() => { maintaining = false })
      },
    }
    if (!initializing) liveAgents.set(liveId, agent)
    const closeOnDetach = root.on('session/disposed', disposed => { if (disposed === session) void data.close() })
    const originalFlush = sessions.flush
    const originalRemove = persistence.remove
    let admitted = false
    if (incoming) sessions.flush = async function (target) {
      if (target === session && !admitted) {
        admitted = true
        session.append('user/message', { id: 'accepted-native-message', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'preserve this accepted input' }] }, { surfaceOp: 'append' })
      }
      return originalFlush.call(this, target)
    }
    try {
      const post = (action, body) => {
        const path = `/api/session.backup.${action}`
        return liveRoutes.get(path).fetch(new Request(`http://localhost${path}`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
        }))
      }
      const requestDelete = () => post('delete', { sessionId: liveId })
      if (scenario === 'stop-error') {
        const stop = () => post('delete', { sessionId: liveId, stopActivity: true })
        const offStop = root.on('workspace/session-stop', () => { throw new Error('fixture stop failure') })
        let offActivity
        try {
          const refused = await stop()
          assert.equal(refused.status, 409, await refused.text())
          assert.equal(sessions.get(liveId), session)
          assert.ok(await persistence.stat(liveId))
          offActivity = root.on('workspace/session-activity', async (_query, next) => next())
          const accepted = await stop()
          const body = await accepted.json()
          assert.equal(accepted.status, 200, JSON.stringify(body))
          assert.match(body.deleted.warnings.join(' '), /confirmed idle/)
          assert.equal(await persistence.stat(liveId), undefined)
          console.log('✓ Cordis stop failure: missing activity listener refused deletion, idle listener allowed deletion with a warning')
        } finally {
          offActivity?.()
          offStop()
        }
        continue
      }
      if (scenario === 'stop-tail') {
        const messages = ['before-backup', 'after-backup', 'stop-tail'].map(id => ({
          id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: id }],
        }))
        const append = message => session.append('user/message', message, { surfaceOp: 'append' })
        const copies = async () => (await listBackups(backupRoot(home))).filter(copy => copy.sessionId === liveId)
        append(messages[0])
        await sessions.flush(session)
        const manual = await post('create', { sessionId: liveId })
        const { backup } = await manual.json()
        assert.equal(manual.status, 200)
        append(messages[1])
        const storage = data.handle.storage
        const persist = storage.persistBatch
        let failures = 0
        agent.whenIdle = async () => {
          storage.persistBatch = async function (header, batch, ...rest) {
            if (header.id === liveId && batch.some(event => event.data?.id === 'stop-tail')) {
              failures++
              throw Object.assign(new Error('fixture stop write failed'), { code: 'EIO' })
            }
            return persist.call(this, header, batch, ...rest)
          }
          append(messages[2])
        }
        try {
          const refused = await post('delete', { sessionId: liveId, stopActivity: true })
          assert.equal(refused.status, 500, await refused.text())
          assert.ok(failures > 0)
          assert.equal(sessions.get(liveId), session)
          assert.ok(await persistence.stat(liveId))
          assert.equal((await copies()).length, 1)
        } finally {
          storage.persistBatch = persist
        }
        const answer = await requestDelete()
        const body = await answer.json()
        assert.equal(answer.status, 200, JSON.stringify(body))
        assert.deepEqual(body.deleted.backup, { updated: true, reused: false })
        assert.equal(await persistence.stat(liveId), undefined)
        assert.deepEqual((await copies()).map(copy => copy.path), [backup.path])
        const restored = await post('restore', { path: backup.path })
        assert.equal(restored.status, 200, await restored.text())
        const reader = await freshRoot.get('sessionPersistence').open(liveId, 'read')
        try {
          const { events } = await reader.read(0)
          assert.deepEqual(events.map(event => event.data), messages)
        } finally { await reader.close() }
        assert.equal((await copies()).length, 0)
        console.log('✓ native SessionStore + JSONL: stop-tail EIO refused deletion, retry refreshed one backup, fresh reader recovered all three messages in order')
        continue
      }
      if (retry) {
        persistence.remove = async function (target) {
          if (target === liveId) throw new Error('fixture native log removal refused')
          return originalRemove.call(this, target)
        }
        const refused = await requestDelete()
        const body = await refused.json()
        assert.equal(refused.status, 500, JSON.stringify(body))
        assert.equal(sessions.get(liveId), undefined)
        assert.equal(liveAgents.get(liveId), agent)
        assert.ok(await persistence.stat(liveId))
        assert.throws(() => session.append('turn/start', { turn: 1 }), /cannot append outside a SessionStore/)
        persistence.remove = originalRemove
      }
      const answer = await requestDelete()
      const body = await answer.json()
      assert.equal(answer.status, incoming || initializing ? 409 : 200, JSON.stringify({ body, warnings }))
      assert.equal(cancelCalls, 0)
      if (incoming || initializing) {
        assert.equal(body.error.code, 'workspace/session-active')
        assert.equal(sessions.get(liveId), session)
        await originalFlush.call(sessions, session)
        if (incoming) assert.ok((await session.readEvents()).some(event => event.type === 'user/message' && event.data.id === 'accepted-native-message'))
        assert.ok(await persistence.stat(liveId))
      } else {
        assert.equal(sessions.get(liveId), undefined)
        assert.equal(await persistence.stat(liveId), undefined)
        assert.throws(() => session.append('turn/start', { turn: 1 }), /cannot append outside a SessionStore/)
      }
      console.log(`✓ native SessionStore + JSONL: ${initializing ? 'announced initialization without a published agent returns 409 and retains the Session' : incoming ? 'newly admitted input returns 409 and remains durable' : retry ? 'failed removal retries with the retained idle agent without cancel or lost data' : 'idle detachment disables old appends and deletes without cancel'}`)
    } finally {
      sessions.flush = originalFlush
      persistence.remove = originalRemove
      detach()
      await data.close()
      closeOnDetach()
      liveAgents.delete(liveId)
    }
  }
} finally {
  await freshRoot?.fiber.dispose()
  await root.fiber.dispose()
  const target = await realpath(home)
  const temp = await realpath(tmpdir())
  const rel = relative(temp, target)
  assert.ok(rel.startsWith('dsh-backup-persistence-delete-') && !isAbsolute(rel) && !rel.includes('..'))
  const current = await lstat(target)
  assert.equal(current.dev, homeIdentity.dev)
  assert.equal(current.ino, homeIdentity.ino)
  await rm(resolve(target), { recursive: true, force: true })
}
