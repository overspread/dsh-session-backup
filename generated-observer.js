import { lstat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const FILE_STAMP_KEYS = ['dev', 'ino', 'mode', 'nlink']
const DIRECTORY_STAMP_KEYS = ['dev', 'ino', 'mode']
const text = value => typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f\u007f]/u.test(value)
const missing = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'

function configuredHome(home) {
  const value = home ?? (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh'))
  return text(value) ? resolve(value) : undefined
}

function within(root, path) {
  const relation = relative(root, path)
  return relation === '' || (relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation))
}

function strictlyWithin(root, path) {
  return path !== root && within(root, path)
}

function outsideHome(home, path) {
  return home !== undefined && !within(home, path)
}

function identity(info, keys) {
  return Object.fromEntries(keys.map(key => [key, String(info[key])]))
}

function sameIdentity(info, stamp, keys) {
  return keys.every(key => String(info[key]) === stamp[key])
}

function privateDirectory(info) {
  if (!info?.isDirectory?.() || info.isSymbolicLink?.()) return false
  if (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid())) return false
  return true
}

function privateFile(info) {
  if (!info?.isFile?.() || info.isSymbolicLink?.()) return false
  if (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid())) return false
  return true
}

async function inspectBefore(cwd, target, home) {
  if (!strictlyWithin(cwd, target) || !outsideHome(home, cwd) || !outsideHome(home, target)) return undefined
  const cwdInfo = await lstat(cwd, { bigint: true })
  if (!privateDirectory(cwdInfo)) return undefined
  const parent = dirname(target)
  let current = cwd
  const existing = [[cwd, identity(cwdInfo, DIRECTORY_STAMP_KEYS)]]
  const missingPaths = []
  let absent = false
  const parts = relative(cwd, parent).split(sep).filter(Boolean)
  for (const part of parts) {
    current = join(current, part)
    if (absent) {
      missingPaths.push(current)
      continue
    }
    try {
      const info = await lstat(current, { bigint: true })
      if (!privateDirectory(info)) return undefined
      existing.push([current, identity(info, DIRECTORY_STAMP_KEYS)])
    } catch (error) {
      if (!missing(error)) throw error
      absent = true
      missingPaths.push(current)
    }
  }
  let targetInfo
  try {
    targetInfo = await lstat(target, { bigint: true })
  } catch (error) {
    if (!missing(error)) throw error
  }
  if (targetInfo !== undefined) return undefined
  return { target, existing, missingPaths }
}

async function inspectAfter(state, home) {
  for (const [path, stamp] of state.existing) {
    let info
    try { info = await lstat(path, { bigint: true }) } catch { return undefined }
    if (!privateDirectory(info) || !sameIdentity(info, stamp, DIRECTORY_STAMP_KEYS)) return undefined
  }
  const directories = []
  for (const path of state.missingPaths) {
    if (!outsideHome(home, path)) return undefined
    let info
    try { info = await lstat(path, { bigint: true }) } catch { return undefined }
    if (!privateDirectory(info)) return undefined
    directories.push({ path, stamp: identity(info, DIRECTORY_STAMP_KEYS) })
  }
  let file
  try { file = await lstat(state.target, { bigint: true }) } catch { return undefined }
  if (!privateFile(file)) return undefined
  return {
    files: [{ path: state.target, stamp: identity(file, FILE_STAMP_KEYS) }],
    directories,
  }
}

function validWriteEvidence(exec, result, target) {
  if (!exec || exec.name !== 'write' || !result || result.isError !== false) return false
  const args = exec.arguments
  const value = result.value
  const meta = result.meta
  if (!args || typeof args !== 'object' || typeof args.file_path !== 'string') return false
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false
  if (value.operation !== 'create' || value.path !== target || value.before !== null || typeof value.after !== 'string') return false
  if (meta.operation !== 'create' || meta.path !== target || !Array.isArray(meta.diffs) || meta.diffs.length !== 0) return false
  return true
}

function mergeProvenance(meta, records) {
  if (!records || (records.files.length === 0 && records.directories.length === 0)) return undefined
  const fileRows = Array.isArray(meta.sessionBackupCreatedFiles) ? meta.sessionBackupCreatedFiles : []
  const directoryRows = Array.isArray(meta.sessionBackupCreatedDirectories) ? meta.sessionBackupCreatedDirectories : []
  return {
    ...meta,
    sessionBackupCreatedFiles: [...fileRows, ...records.files],
    sessionBackupCreatedDirectories: [...directoryRows, ...records.directories],
  }
}

/**
 * Observe only successful built-in `write` creates and attach conservative
 * directory/file provenance to the returned result metadata. Observation is
 * best effort: failures never alter or fail the underlying tool operation.
 */
export function observeGeneratedWrites(ctx, { home } = {}) {
  if (!ctx || typeof ctx.on !== 'function') return false
  const configured = configuredHome(home)
  const reservations = new Map()
  const conflictPaths = new Set()
  const warn = error => {
    try { ctx.logger?.warn?.(`session-backup: generated observer skipped (${error?.code ?? error?.name ?? 'observation'})`) } catch {}
  }
  const reserve = (paths, token) => {
    for (const path of paths) {
      let owners = reservations.get(path)
      if (owners === undefined) reservations.set(path, owners = new Set())
      if (owners.size > 0) conflictPaths.add(path)
      owners.add(token)
    }
  }
  const release = token => {
    for (const [path, owners] of reservations) {
      owners.delete(token)
      if (owners.size === 0) {
        reservations.delete(path)
        conflictPaths.delete(path)
      }
    }
  }
  const overlaps = (paths, token) => paths.filter(path => conflictPaths.has(path) || (reservations.get(path)?.size ?? 0) > 1 || (reservations.get(path)?.has(token) !== true))

  return ctx.on('tools/execute', async (exec, next) => {
    const token = {}
    let state
    let reserved = []
    try {
      if (exec?.name === 'write' && typeof next === 'function' && configured !== undefined) {
        const workingDirectory = ctx.get?.('workingDirectory') ?? ctx.workingDirectory
        let cwd
        if (workingDirectory !== undefined && exec.agent !== undefined) {
          if (typeof workingDirectory.ensure === 'function') cwd = await workingDirectory.ensure(exec.agent, exec.signal)
          else if (typeof workingDirectory.get === 'function') cwd = workingDirectory.get(exec.agent.session)
        }
        if (!text(cwd)) cwd = exec.agent?.session?.header?.cwd
        if (text(cwd) && isAbsolute(cwd)) {
          cwd = resolve(cwd)
          const args = exec.arguments
          if (args && typeof args === 'object' && typeof args.file_path === 'string') {
            const target = resolve(cwd, args.file_path)
            state = await inspectBefore(cwd, target, configured)
            if (state !== undefined) {
              reserved = state.missingPaths
              reserve(reserved, token)
            }
          }
        }
      }
    } catch (error) {
      warn(error)
      state = undefined
    }

    try {
      const result = await next()
      try {
        if (state === undefined || !validWriteEvidence(exec, result, state.target)) return result
        const conflicting = overlaps(reserved, token)
        const records = await inspectAfter(state, configured)
        if (records === undefined) return result
        if (conflicting.length > 0) records.directories = records.directories.filter(row => !conflicting.includes(row.path))
        if (records.files.length === 0 && records.directories.length === 0) return result
        const meta = mergeProvenance(result.meta, records)
        return meta === undefined ? result : { ...result, meta }
      } catch (error) {
        warn(error)
        return result
      }
    } finally {
      release(token)
    }
  })
}

export function apply(ctx, options) {
  return observeGeneratedWrites(ctx, options)
}

export const __test = { inspectBefore, inspectAfter, validWriteEvidence }
