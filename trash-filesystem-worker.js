import { trashSourceAbsent } from './generated-files.js'
import { SessionTrashStore, checkTrashPaths } from './session-trash.js'
import { inspectSessionTrashFiles, inspectTrashOutputs, saveSessionTrashSnapshot, inspectTrashMovePaths } from './index.js'

const nextMessage = () => new Promise(resolve => process.once('message', resolve))
const ready = async () => {
  const approval = nextMessage()
  process.send({ ready: true })
  if ((await approval)?.proceed !== true) throw new Error('Trash filesystem action was not authorized')
}
const storeFor = (root, now) => new SessionTrashStore(root, { now: () => now })
const tasks = {
  inventory: inspectSessionTrashFiles,
  capture: inspectTrashOutputs,
  snapshot: saveSessionTrashSnapshot,
  reviewInterrupted(root, ids) {
    const store = new SessionTrashStore(root)
    return ids.map(id => {
      try {
        const { version, digest, bytes, file } = store.reviewInterrupted(id)
        return { version, digest, bytes, file }
      } catch { return null }
    })
  },
  async purgeInterrupted(root, id, interruptedVersion) {
    await ready()
    return new SessionTrashStore(root).purge(id, { early: true, interruptedVersion })
  },
  verify: inspectTrashMovePaths,
  async commit(root, now, transaction, moves, retained, absent, snapshots) {
    const check = () => {
      checkTrashPaths([...retained, ...snapshots])
      for (const path of absent) if (!trashSourceAbsent(path)) throw Object.assign(new Error('A historical source is no longer absent'), {
        code: 'session-backup/trash-list-changed', status: 409,
      })
    }
    const store = storeFor(root, now)
    await ready()
    const steps = store.commitSteps(transaction, moves, check)
    steps.next()
    const response = nextMessage()
    process.send({ moved: true })
    const { refusal } = await response
    if (refusal) return steps.throw(Object.assign(new Error(refusal.message), refusal)).value
    return steps.next().value
  },
  async restore(root, now, id) { await ready(); return storeFor(root, now).restore(id) },
  async reconcile(root, now, id) { await ready(); return storeFor(root, now).reconcile(id) },
}

process.on('disconnect', () => process.exit())
process.once('message', async ({ task, args }) => {
  let response
  try { response = { ok: true, value: await tasks[task](...args) } }
  catch (error) { response = { ok: false, error: { message: error.message, name: error.name, code: error.code, status: error.status, details: error.details } } }
  process.send(response, () => process.disconnect())
})
