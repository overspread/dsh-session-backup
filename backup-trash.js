/** Native backup recycling. Never fall back to permanent deletion. */
import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execute = promisify(execFile)
const failure = (message, code = 'session-backup/trash-failed', details) => Object.assign(new Error(message), {
  code, status: 409, ...(details === undefined ? {} : { details }),
})
const identity = info => ({ dev: String(info.dev), ino: String(info.ino) })
const same = (left, right) => left?.dev === String(right.dev) && left?.ino === String(right.ino)

// AppleScriptObjC calls Foundation directly, without Finder automation or a compiler.
const SCRIPT = fileURLToPath(new URL('./trash-macos.applescript', import.meta.url))

/** Refuse unsupported hosts before any separately authorized file cleanup begins. */
export function assertBackupTrashSupported(options = {}) {
  if (options.trashBackup !== undefined) {
    if (typeof options.trashBackup !== 'function') throw failure('The backup Trash implementation is invalid')
    return
  }
  if (process.platform !== 'darwin') throw failure(
    'Moving backups to system Trash is currently supported only on macOS; the backup was kept',
    'session-backup/trash-unavailable')
}

/** Move one verified directory through macOS Foundation and verify the returned object. */
export async function trashItem(path, options = {}, { directory = false } = {}) {
  assertBackupTrashSupported()
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) throw failure('Backup Trash requires an absolute normalized path')
  const before = await lstat(path)
  if ((directory ? !before.isDirectory() : (!before.isFile() && !before.isDirectory()))
      || before.isSymbolicLink() || await realpath(path) !== path) throw failure('The item is unsafe for Trash')
  if (options.expected && !same(options.expected, before)) throw failure('The backup directory changed before moving to Trash')
  const expected = identity(before)
  let value
  try {
    const result = await execute('/usr/bin/osascript', ['-l', 'AppleScript', SCRIPT, path], {
      encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024,
    })
    value = { trashPath: result.stdout.replace(/\r?\n$/, '') }
    if (typeof value?.trashPath !== 'string' || !isAbsolute(value.trashPath)
        || resolve(value.trashPath) !== value.trashPath || value.trashPath === path) throw new Error('System Trash returned an invalid location')
    const moved = await lstat(value.trashPath)
    if ((directory ? !moved.isDirectory() : (!moved.isFile() && !moved.isDirectory()))
        || moved.isSymbolicLink() || !same(expected, moved)
        || await realpath(value.trashPath) !== value.trashPath) throw new Error('The recycled backup identity could not be verified')
    try { await lstat(path); throw new Error('The original backup path still exists after recycling') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    return { trashPath: value.trashPath, trashTarget: { ...identity(moved), path: value.trashPath } }
  } catch (error) {
    let unchanged = false
    try { unchanged = same(expected, await lstat(path)) } catch { /* Absence is an uncertain result, never permission to retry. */ }
    throw failure(unchanged
      ? `The backup could not be moved to system Trash and remains at its original path: ${String(error?.message ?? error)}`
      : `The Trash result could not be confirmed. Inspect system Trash before retrying: ${String(error?.message ?? error)}`,
    unchanged ? 'session-backup/trash-failed' : 'session-backup/trash-unconfirmed', {
      backupPath: path, backupRetained: unchanged, ...(value?.trashPath === undefined ? {} : { trashPath: value.trashPath }),
    })
  }
}

/** Move one verified user file or directory to the macOS Trash, never falling back to unlink. */
export async function trashUserItem(path, options = {}) {
  assertBackupTrashSupported()
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) throw failure('Trash requires an absolute normalized path')
  const before = await lstat(path)
  if (before.isSymbolicLink() || (!before.isFile() && !before.isDirectory())) throw failure('Only regular files and directories may be moved to Trash')
  const expected = identity(options.expected ?? before)
  if (options.expected && !same(expected, before)) throw failure('The file changed before moving to Trash')
  let value
  try {
    const result = await execute('/usr/bin/osascript', ['-l', 'AppleScript', SCRIPT, path], { encoding: 'utf8', timeout: 30000, maxBuffer: 64 * 1024 })
    value = { trashPath: result.stdout.replace(/\r?\n$/, '') }
    if (typeof value.trashPath !== 'string' || !isAbsolute(value.trashPath) || resolve(value.trashPath) !== value.trashPath || value.trashPath === path) throw new Error('System Trash returned an invalid location')
    const moved = await lstat(value.trashPath)
    if (moved.isSymbolicLink() || moved.isDirectory() !== before.isDirectory() || !same(expected, moved)) throw new Error('The recycled file identity could not be verified')
    try { await lstat(path); throw new Error('The original path still exists after recycling') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    return { trashPath: value.trashPath, trashTarget: { ...identity(moved), path: value.trashPath } }
  } catch (error) {
    let unchanged = false
    try { unchanged = same(expected, await lstat(path)) } catch {}
    throw failure(unchanged ? `The file could not be moved to system Trash and remains at its original path: ${String(error?.message ?? error)}`
      : `The Trash result could not be confirmed. Inspect system Trash before retrying: ${String(error?.message ?? error)}`,
    unchanged ? 'session-backup/trash-failed' : 'session-backup/trash-unconfirmed', { path, retained: unchanged })
  }
}

export async function trashBackupDirectory(path, options = {}) {
  return trashItem(path, options, { directory: true })
}
