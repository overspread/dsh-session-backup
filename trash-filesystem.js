import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const workerPath = fileURLToPath(new URL('./trash-filesystem-worker.js', import.meta.url))
const activeKey = Symbol.for('dsh-session-backup.trash-filesystem.active')
const active = globalThis[activeKey] ??= new Map()
const errorOf = (code, message, status, details) => Object.assign(new Error(message), { code, status, details })
const MAX_ACTIVE_READS = 2

export function assertTrashFilesystemIdle(home) {
  if (active.get(home)?.writer) throw errorOf('session-backup/trash-filesystem-busy', 'An earlier file move is still stopping. Check Session Trash before retrying.', 409)
}

export function trashFilesystem(home, { timeoutMs = 120_000, entry = workerPath } = {}) {
  return (task, args, { mutation = false, id, authorize, finalize } = {}) => {
    assertTrashFilesystemIdle(home)
    const slots = active.get(home) ?? { readers: 0, writer: false }
    if (!mutation && slots.readers >= MAX_ACTIVE_READS) {
      throw errorOf('session-backup/trash-filesystem-busy', 'File verification is already in progress. Wait a moment and try again.', 409)
    }
    return new Promise((resolve, reject) => {
      const child = fork(entry, { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced' })
      active.set(home, slots)
      if (mutation) slots.writer = true
      else slots.readers++
      let settled = false
      let authorized = false
      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(value)
      }
      const leave = () => {
        if (mutation) slots.writer = false
        else slots.readers--
        if (!slots.writer && slots.readers === 0) active.delete(home)
      }
      const interrupted = () => authorized && mutation && id
        ? errorOf('session-backup/trash-filesystem-interrupted', 'The file move was interrupted. Check Session Trash before retrying.', 504, { id })
        : errorOf('session-backup/trash-filesystem-timeout', 'File verification or snapshot writing did not complete. The session and original files were not moved.', 504)
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        finish(interrupted())
      }, timeoutMs)
      let response
      child.on('message', message => {
        if (settled) return
        if (message?.ready === true && !authorized) {
          try {
            authorize?.()
            authorized = true
            child.send({ proceed: true }, error => { if (error) { child.kill('SIGKILL'); finish(interrupted()) } })
          } catch (error) { child.kill('SIGKILL'); finish(error) }
        } else if (message?.moved === true && authorized) {
          let refusal
          try { finalize?.() }
          catch (error) { refusal = { message: error.message, code: error.code, status: error.status, details: error.details } }
          child.send({ refusal }, error => { if (error) { child.kill('SIGKILL'); finish(interrupted()) } })
        } else if (typeof message?.ok === 'boolean') response = message
      })
      // Keep a timed-out writer registered until it exits. Its journal may be
      // between renames, so neither a retry nor recovery may race that process.
      child.once('close', () => {
        leave()
        if (response?.ok) finish(null, response.value)
        else if (response) finish(Object.assign(new Error(response.error.message), response.error))
        else finish(interrupted())
      })
      child.on('error', () => { child.kill('SIGKILL'); finish(interrupted()) })
      child.send({ task, args }, error => { if (error) { child.kill('SIGKILL'); finish(interrupted()) } })
    })
  }
}
