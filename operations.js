/**
 * Durable operation receipts for a single Host. Reading never resumes work.
 * Calls in this process serialize; separate processes must not write one home.
 * Repeated no-follow and identity checks reject replaced managed directories;
 * a hostile same-user rename in the final path-operation seam is not covered.
 */
import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, rename, unlink } from 'node:fs/promises'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { basename, dirname, join, resolve } from 'node:path'

const ID = /^(?:op-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const STAGE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,95}$/
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const HOST_RUN_ID = randomUUID()
const queues = new Map()
const inFlight = new Map()
const MAX_BYTES = 2 * 1024 * 1024
const MAX_HISTORY = 128
const MAX_ANNOTATIONS = 32
const DEFAULT_PAGE_SIZE = 100
const MAX_PAGE_SIZE = 200
const SCAN_CONCURRENCY = 4
const MAX_ERROR_DEPTH = 4
const MAX_ERROR_CHILDREN = 16
const MAX_ERROR_NODES = 512
const MAX_ERROR_BYTES = 64 * 1024
const MAX_RUNNING_BYTES = MAX_BYTES - MAX_ERROR_BYTES - 2048
const FILE_FIELDS = ['dev', 'ino', 'size', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'nlink']
const DIR_FIELDS = ['dev', 'ino', 'birthtimeNs', 'mode', 'uid']

function failure(message, code = 'session-backup/operation-unsafe', status = 500, details) {
  return Object.assign(new Error(message), { code, status, ...(details === undefined ? {} : { details }) })
}

function operationId(value) {
  if (typeof value !== 'string' || !ID.test(value)) throw failure('Invalid operation id', 'session-backup/bad-request', 400)
  return value
}

function parseCursor(value) {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(value)
    || Buffer.from(value, 'base64url').toString('base64url') !== value) throw failure('Invalid operation-history cursor', 'session-backup/bad-request', 400)
  let parsed
  try { parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) } catch {
    throw failure('Invalid operation-history cursor', 'session-backup/bad-request', 400)
  }
  if (parsed?.version !== 1 || !Number.isSafeInteger(parsed.createdAt) || !Number.isFinite(new Date(parsed.createdAt).getTime())
    || typeof parsed.id !== 'string' || !ID.test(parsed.id)) {
    throw failure('Invalid operation-history cursor', 'session-backup/bad-request', 400)
  }
  return { createdAt: parsed.createdAt, id: parsed.id }
}

function makeCursor(record) {
  return Buffer.from(JSON.stringify({ version: 1, createdAt: Date.parse(record.createdAt), id: record.id })).toString('base64url')
}

const compareRecords = (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || (a.id === b.id ? 0 : a.id < b.id ? 1 : -1)

const absent = error => error?.code === 'ENOENT'
const owned = info => typeof process.getuid !== 'function' || info.uid === BigInt(process.getuid())
const stamp = (info, fields = FILE_FIELDS) => Object.fromEntries(fields.map(key => [key, String(info[key])]))
const same = (expected, info, fields = FILE_FIELDS) => fields.every(key => expected[key] === String(info[key]))

/** Canonical JSON accepts plain data only and omits undefined object members. */
function jsonData(value) {
  const seen = new Set()
  let nodes = 0
  const visit = (item, depth, inArray = false) => {
    if (++nodes > 100000 || depth > 40) throw failure('Operation data is too complex', 'session-backup/bad-request', 400)
    if (item === undefined) return inArray ? null : undefined
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item
    if (typeof item === 'number' && Number.isFinite(item)) return item
    if (typeof item !== 'object' || (!Array.isArray(item) && ![Object.prototype, null].includes(Object.getPrototypeOf(item)))) {
      throw failure('Operation data must contain plain JSON values', 'session-backup/bad-request', 400)
    }
    if (seen.has(item)) throw failure('Operation data is cyclic', 'session-backup/bad-request', 400)
    seen.add(item)
    let result
    if (Array.isArray(item)) result = item.map(entry => visit(entry, depth + 1, true))
    else {
      const entries = []
      for (const key of Object.keys(item).sort()) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key)
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw failure('Operation data cannot contain accessors', 'session-backup/bad-request', 400)
        const next = visit(descriptor.value, depth + 1)
        if (next !== undefined) entries.push([key, next])
      }
      result = Object.fromEntries(entries)
    }
    seen.delete(item)
    return result
  }
  return visit(value, 0)
}

function descriptor(spec) {
  if (!spec || typeof spec !== 'object' || typeof spec.kind !== 'string' || !STAGE.test(spec.kind)) {
    throw failure('A valid operation kind is required', 'session-backup/bad-request', 400)
  }
  if (!spec.request || typeof spec.request !== 'object' || Array.isArray(spec.request)) {
    throw failure('An operation request is required', 'session-backup/bad-request', 400)
  }
  if (spec.sessionId !== undefined && (typeof spec.sessionId !== 'string' || !SESSION.test(spec.sessionId))) {
    throw failure('Invalid operation session id', 'session-backup/bad-request', 400)
  }
  if (spec.path !== undefined && (typeof spec.path !== 'string' || !spec.path || spec.path.includes('\0'))) {
    throw failure('Invalid operation target path', 'session-backup/bad-request', 400)
  }
  return jsonData({ kind: spec.kind, request: spec.request, sessionId: spec.sessionId, path: spec.path })
}

const fingerprint = value => createHash('sha256').update(JSON.stringify(jsonData(value))).digest('hex')

function attachOperation(error, id, extra = {}) {
  const original = error && (typeof error === 'object' || typeof error === 'function') ? error
    : new Error(typeof error === 'string' ? error : 'Operation failed')
  const value = dataProperty(original, 'details')
  // Put the operation reference first so detail truncation cannot hide it.
  const details = { operationId: id, ...extra }
  try {
    if (value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
      for (const key of Object.keys(value)) {
        if (Object.hasOwn(details, key)) continue
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        if (descriptor && Object.hasOwn(descriptor, 'value')) Object.defineProperty(details, key, { value: descriptor.value, enumerable: true })
      }
    } else if (value !== undefined) details.originalDetails = value
    Object.defineProperty(original, 'details', { value: details, enumerable: true, writable: true, configurable: true })
    return original
  } catch {
    const summary = serializeOperationError(original)
    const copy = Object.assign(new Error(summary.message), summary)
    copy.details = details
    return copy
  }
}

function dataProperty(value, key) {
  try {
    const seen = new Set()
    for (let current = value; current !== null && ['object', 'function'].includes(typeof current) && seen.size < 32; current = Object.getPrototypeOf(current)) {
      if (seen.has(current)) break
      seen.add(current)
      const descriptor = Object.getOwnPropertyDescriptor(current, key)
      if (descriptor) return Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
    }
  } catch { /* Uninspectable error objects contribute no optional fields. */ }
}

// Limits include JSON escapes and UTF-8 bytes, rather than UTF-16 length.
function errorText(value, maxBytes) {
  if (value.length <= maxBytes && Buffer.byteLength(JSON.stringify(value)) <= maxBytes) return value
  const suffix = '[truncated]'
  let low = 0
  let high = Math.min(value.length, maxBytes)
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(JSON.stringify(value.slice(0, middle) + suffix)) <= maxBytes) low = middle
    else high = middle - 1
  }
  return value.slice(0, low) + suffix
}

function budgetText(value, budget, maxBytes = 4096) {
  const result = errorText(value, maxBytes)
  budget.bytes += Buffer.byteLength(JSON.stringify(result)) + 16
  if (result !== value) budget.truncated = true
  return result
}

function exhausted(budget, depth, maxDepth) {
  if (++budget.nodes > MAX_ERROR_NODES || depth > maxDepth || budget.bytes > MAX_ERROR_BYTES - 2048) {
    budget.truncated = true
    return true
  }
  budget.bytes += 16
  return false
}

function boundedErrorValue(value, budget, depth = 0) {
  if (exhausted(budget, depth, 8)) return '[truncated]'
  if (value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  if (typeof value === 'string') return budgetText(value, budget)
  if (typeof value !== 'object' || value === null || (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value)))) return undefined
  if (budget.seen.has(value)) return '[circular]'
  budget.seen.add(value)
  let result
  if (Array.isArray(value)) {
    const length = dataProperty(value, 'length')
    result = []
    for (let index = 0; index < Math.min(length, 32); index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
      result.push(descriptor && Object.hasOwn(descriptor, 'value') ? boundedErrorValue(descriptor.value, budget, depth + 1) ?? null : null)
    }
    if (length > 32) budget.truncated = true
  } else {
    result = {}
    const keys = Object.keys(value)
    if (keys.length > 64) budget.truncated = true
    for (const key of keys.slice(0, 64)) {
      if (key === 'stack') continue
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !Object.hasOwn(descriptor, 'value')) continue
      const safeKey = budgetText(key, budget, 256)
      if (Object.hasOwn(result, safeKey)) { budget.truncated = true; continue }
      const next = boundedErrorValue(descriptor.value, budget, depth + 1)
      if (next !== undefined) Object.defineProperty(result, safeKey, { value: next, enumerable: true })
      if (budget.bytes > MAX_ERROR_BYTES - 2048) { budget.truncated = true; break }
    }
  }
  budget.seen.delete(value)
  return result
}

function errorSummary(error, budget, depth = 0) {
  if (exhausted(budget, depth, MAX_ERROR_DEPTH)) return { name: 'Error', message: 'Nested error details were truncated' }
  const name = dataProperty(error, 'name')
  const message = dataProperty(error, 'message')
  const detailsValue = dataProperty(error, 'details')
  const result = { name: typeof name === 'string' ? budgetText(name, budget, 100) : 'Error',
    message: budgetText(typeof message === 'string' ? message : typeof error === 'string' ? error : 'Operation failed', budget) }
  const code = dataProperty(error, 'code')
  const status = dataProperty(error, 'status')
  if (typeof code === 'string') result.code = budgetText(code, budget, 200)
  if (Number.isInteger(status)) result.status = status
  const ownPath = dataProperty(error, 'path')
  const detailPath = dataProperty(detailsValue, 'path')
  const path = typeof ownPath === 'string' ? ownPath : typeof detailPath === 'string' ? detailPath : undefined
  if (path !== undefined) result.path = budgetText(path, budget)
  if (detailsValue !== undefined) {
    const details = boundedErrorValue(detailsValue, budget)
    if (details !== undefined) result.details = details
  }
  const children = dataProperty(error, 'errors')
  if (Array.isArray(children)) {
    const length = dataProperty(children, 'length')
    result.errors = []
    for (let index = 0; index < Math.min(length, MAX_ERROR_CHILDREN); index++) {
      const descriptor = Object.getOwnPropertyDescriptor(children, String(index))
      if (descriptor && Object.hasOwn(descriptor, 'value')) result.errors.push(errorSummary(descriptor.value, budget, depth + 1))
    }
    if (length > MAX_ERROR_CHILDREN) { result.errorsTruncated = true; budget.truncated = true }
  }
  const cause = dataProperty(error, 'cause')
  if (cause !== undefined) result.cause = errorSummary(cause, budget, depth + 1)
  return result
}

function fitErrorSummary(summary, maxBytes) {
  const fits = value => Buffer.byteLength(JSON.stringify(value)) <= maxBytes
  if (fits(summary)) return summary
  // Keep actionable root metadata and the operation reference when the full
  // summary does not fit an older receipt's remaining space.
  const compact = { name: summary.name, message: summary.message, truncated: true }
  for (const key of ['code', 'status', 'path']) if (summary[key] !== undefined) compact[key] = summary[key]
  if (summary.details?.operationId) compact.details = { operationId: summary.details.operationId }
  for (const limit of [1024, 256, 64, 16]) {
    if (fits(compact)) return compact
    for (const key of ['message', 'path', 'code', 'name']) if (typeof compact[key] === 'string') compact[key] = errorText(compact[key], limit)
  }
  if (fits(compact)) return compact
  throw failure('Operation receipt has no space for a failure summary', 'session-backup/operation-limit', 409)
}

/** Exported for Host routes that need the same bounded error contract. */
export function serializeOperationError(error) {
  try {
    const budget = { nodes: 0, bytes: 0, truncated: false, seen: new WeakSet() }
    const summary = errorSummary(error, budget)
    if (budget.truncated) summary.truncated = true
    return fitErrorSummary(summary, MAX_ERROR_BYTES)
  }
  catch { return { name: 'Error', message: 'Operation failed; error details could not be inspected' } }
}

function errorData(error) {
  return jsonData(serializeOperationError(error))
}

function recordedError(record) {
  if (record.status === 'running' || record.status === 'interrupted') {
    return failure('The previous operation was interrupted; inspect its state before starting new work',
      'session-backup/operation-interrupted', 409, { operationId: record.id, stage: record.stage, operationStatus: record.status })
  }
  const error = Object.assign(new Error(record.error?.message ?? 'The previous operation failed'), record.error ?? {})
  return attachOperation(error, record.id)
}

async function directory(path, privateDirectory) {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || !owned(info)
    || (privateDirectory && (info.mode & 0o077n) !== 0n) || await realpath(path) !== path) {
    throw failure('Operation directory is symlinked, non-private, or not owned by this user')
  }
  return info
}

function regular(info) {
  if (!info.isFile() || info.isSymbolicLink() || !owned(info) || info.nlink !== 1n || (info.mode & 0o077n) !== 0n) {
    throw failure('Operation record must be a private, user-owned regular file without links')
  }
  if (info.size > BigInt(MAX_BYTES)) throw failure('Operation record is too large', 'session-backup/operation-limit', 409)
}

async function syncDirectory(path, expected) {
  if (process.platform === 'win32') return
  const handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NOFOLLOW)
  try {
    if (!same(expected, await handle.stat({ bigint: true }), DIR_FIELDS)) throw failure('Operation directory changed while opening it')
    await handle.sync()
  } finally { await handle.close() }
}

/** Canonicalize caller ancestors such as macOS /var, never a symlinked home. */
async function homeOf(path, create) {
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink()) throw failure('Operation home must be a directory, not a symlink')
    const canonical = await realpath(path)
    await directory(canonical, false)
    return canonical
  } catch (error) {
    if (!absent(error)) throw error
    if (!create) return null
    const parentPath = dirname(path)
    if (parentPath === path) throw error
    let parent
    try { parent = await realpath(parentPath) }
    catch (cause) { if (!absent(cause)) throw cause; parent = await homeOf(parentPath, true) }
    const parentInfo = await directory(parent, false)
    const child = join(parent, basename(path))
    try { await mkdir(child, { mode: 0o700 }) } catch (cause) { if (cause?.code !== 'EEXIST') throw cause }
    if (!same(stamp(parentInfo, DIR_FIELDS), await directory(parent, false), DIR_FIELDS)) throw failure('Operation home parent changed')
    await directory(child, true)
    return child
  }
}

async function serialized(key, work) {
  const previous = queues.get(key) ?? Promise.resolve()
  const task = previous.catch(() => {}).then(work)
  const settled = task.catch(() => {})
  queues.set(key, settled)
  try { return await task } finally { if (queues.get(key) === settled) queues.delete(key) }
}

function validRecord(value, id) {
  if (!value || value.version !== 1 || value.id !== id || !ID.test(value.id)
    || typeof value.hostRunId !== 'string' || !value.hostRunId || value.hostRunId.length > 128
    || !['running', 'completed', 'failed', 'interrupted'].includes(value.status)
    || typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))
    || typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))
    || typeof value.stage !== 'string' || !STAGE.test(value.stage)
    || !Array.isArray(value.history) || value.history.length < 1 || value.history.length > MAX_HISTORY
    || (value.annotations !== undefined && (!Array.isArray(value.annotations) || value.annotations.length > MAX_ANNOTATIONS))) {
    throw failure('Invalid operation record', 'session-backup/operation-invalid', 500)
  }
  const request = descriptor(value)
  if (value.requestFingerprint !== fingerprint(request)) throw failure('Operation request fingerprint does not match', 'session-backup/operation-invalid', 500)
  if (!Object.hasOwn(value, 'authorization') || fingerprint(value.authorization) !== fingerprint(request.request.authorization ?? request.request)) {
    throw failure('Operation authorization does not match its original request', 'session-backup/operation-invalid', 500)
  }
  if (value.status === 'completed' && (!Object.hasOwn(value, 'result') || typeof value.completedAt !== 'string' || !Number.isFinite(Date.parse(value.completedAt)))) {
    throw failure('Completed operation has no usable result receipt', 'session-backup/operation-invalid', 500)
  }
  if (['failed', 'interrupted'].includes(value.status) && (!value.error || typeof value.error.message !== 'string')) {
    throw failure('Failed operation has no usable error receipt', 'session-backup/operation-invalid', 500)
  }
  for (const event of value.history) if (!event || typeof event.stage !== 'string' || !STAGE.test(event.stage)
    || typeof event.at !== 'string' || !Number.isFinite(Date.parse(event.at))) throw failure('Invalid operation history', 'session-backup/operation-invalid', 500)
  for (const annotation of value.annotations ?? []) if (!annotation || typeof annotation.at !== 'string' || !Number.isFinite(Date.parse(annotation.at))
    || !Object.hasOwn(annotation, 'evidence')) throw failure('Invalid operation annotation', 'session-backup/operation-invalid', 500)
  return value
}

export class OperationStore {
  constructor(home, { hostRunId = HOST_RUN_ID, now = Date.now } = {}) {
    if (typeof home !== 'string' || !home.trim()) throw failure('An operation home is required', 'session-backup/bad-request', 400)
    if (typeof hostRunId !== 'string' || !hostRunId || hostRunId.length > 128 || typeof now !== 'function') {
      throw failure('Invalid operation store options', 'session-backup/bad-request', 400)
    }
    this.home = resolve(home)
    this.hostRunId = hostRunId
    this.now = now
    this.identities = new Map()
  }

  time() {
    const value = this.now()
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) throw failure('Invalid operation clock')
    return date.toISOString()
  }

  async paths(create) {
    const home = await homeOf(this.home, create)
    if (home === null) return null
    const homeInfo = await directory(home, false)
    this.pin(home, homeInfo)
    const root = join(home, 'session-backup-operations')
    if (create) {
      try { await mkdir(root, { mode: 0o700 }); await syncDirectory(home, stamp(homeInfo, DIR_FIELDS)) }
      catch (error) { if (error?.code !== 'EEXIST') throw error }
    }
    let rootInfo
    try { rootInfo = await directory(root, true) }
    catch (error) { if (!create && absent(error) && !this.identities.has(root)) return null; throw error }
    this.pin(root, rootInfo)
    const paths = { home, root, homeStamp: stamp(homeInfo, DIR_FIELDS), rootStamp: stamp(rootInfo, DIR_FIELDS) }
    await this.check(paths)
    return paths
  }

  pin(path, info) {
    const previous = this.identities.get(path)
    if (previous && !same(previous, info, DIR_FIELDS)) throw failure('Managed operation directory was replaced')
    this.identities.set(path, stamp(info, DIR_FIELDS))
  }

  async check(paths) {
    if (!same(paths.homeStamp, await directory(paths.home, false), DIR_FIELDS)
      || !same(paths.rootStamp, await directory(paths.root, true), DIR_FIELDS)) throw failure('Managed operation directory changed')
  }

  async read(paths, id) {
    operationId(id)
    await this.check(paths)
    const path = join(paths.root, `${id}.json`)
    let handle
    let existed = false
    try {
      const before = await lstat(path, { bigint: true })
      existed = true
      regular(before)
      handle = await open(path, constants.O_RDONLY | NOFOLLOW)
      const info = await handle.stat({ bigint: true })
      regular(info)
      if (!same(stamp(before), info)) throw failure('Operation record changed while opening it')
      const body = await handle.readFile('utf8')
      if (Buffer.byteLength(body) > MAX_BYTES || !same(stamp(info), await handle.stat({ bigint: true }))) throw failure('Operation record changed while reading it')
      await this.check(paths)
      if (!same(stamp(info), await lstat(path, { bigint: true }))) throw failure('Operation record was replaced while reading it')
      let value
      try { value = JSON.parse(body) } catch { throw failure('Operation record is not valid JSON', 'session-backup/operation-invalid', 500) }
      return { value: validRecord(value, id), stat: stamp(info) }
    } catch (error) {
      if (absent(error) && !existed) return null
      if (absent(error)) throw failure('Operation record or directory disappeared while reading it')
      throw error
    }
    finally { await handle?.close() }
  }

  async write(paths, value, expected) {
    validRecord(value, operationId(value?.id))
    await this.check(paths)
    const body = `${JSON.stringify(jsonData(value))}\n`
    if (Buffer.byteLength(body) > (value.status === 'running' ? MAX_RUNNING_BYTES : MAX_BYTES)) {
      throw failure('Operation record is too large to retain failure-receipt space', 'session-backup/operation-limit', 409)
    }
    const temporary = join(paths.root, `.${value.id}.${randomBytes(16).toString('hex')}.tmp`)
    const target = join(paths.root, `${value.id}.json`)
    let handle
    let written
    let published = false
    try {
      handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600)
      await handle.writeFile(body)
      await handle.sync()
      written = stamp(await handle.stat({ bigint: true }))
      await handle.close(); handle = undefined
      await this.check(paths)
      try {
        const current = await lstat(target, { bigint: true })
        regular(current)
        if (expected === null || !same(expected, current)) throw failure('Operation record was replaced or modified', 'session-backup/operation-conflict', 409)
      } catch (error) { if (!absent(error) || expected !== null) throw error }
      const staged = await lstat(temporary, { bigint: true })
      regular(staged)
      if (!same(written, staged)) throw failure('Operation staging file was replaced')
      await this.check(paths)
      await rename(temporary, target)
      published = true
      await syncDirectory(paths.root, paths.rootStamp)
      await this.check(paths)
    } finally {
      await handle?.close()
      if (!published && written) {
        try {
          await this.check(paths)
          if (same(written, await lstat(temporary, { bigint: true }))) await unlink(temporary)
        } catch { /* A changed temporary path is retained rather than followed. */ }
      }
    }
  }

  async get(id) {
    operationId(id)
    const paths = await this.paths(false)
    if (!paths) return null
    return await serialized(paths.root, async () => (await this.read(paths, id))?.value ?? null)
  }

  async list({ cursor: rawCursor, limit = DEFAULT_PAGE_SIZE, onError } = {}) {
    const cursor = parseCursor(rawCursor)
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
      throw failure(`Operation-history page size must be between 1 and ${MAX_PAGE_SIZE}`, 'session-backup/bad-request', 400)
    }
    const errors = []
    const report = (id, error) => {
      const issue = { id, code: error?.code ?? 'session-backup/operation-unsafe', reason: String(error?.message ?? error) }
      errors.push(issue)
      onError?.(issue)
    }
    let paths
    try { paths = await this.paths(false) }
    catch (error) { report(null, error); return { operations: [], errors } }
    if (!paths) return { operations: [], errors }
    return await serialized(paths.root, async () => {
      const operations = []
      let entries
      try { await this.check(paths); entries = await opendir(paths.root) }
      catch (error) { report(null, error); return { operations, errors } }
      const scan = async names => {
        // Settle the whole batch before reporting: a throwing onError must not
        // release the home queue while a sibling read still owns a file handle.
        const records = await Promise.allSettled(names.map(name => this.read(paths, name.slice(0, -5))))
        for (const [index, record] of records.entries()) {
          const id = names[index].slice(0, -5)
          if (record.status === 'rejected') { report(id, record.reason); continue }
          if (!record.value) { report(id, failure('Operation record disappeared while listing')); continue }
          const value = record.value.value
          const createdAt = Date.parse(value.createdAt)
          if (cursor !== null && (createdAt > cursor.createdAt || (createdAt === cursor.createdAt && value.id >= cursor.id))) continue
          // Verify all receipts, but retain only a page and one look-ahead.
          operations.push(value)
          operations.sort(compareRecords)
          if (operations.length > limit + 1) operations.pop()
        }
      }
      let scanFailed = false
      let scanError
      try {
        let batch = []
        while (true) {
          let entry
          try { entry = await entries.read() }
          catch (error) {
            // A partial directory scan cannot produce a safe pagination cursor.
            operations.length = 0
            batch = []
            report(null, error)
            break
          }
          if (entry === null) break
          if (!entry.name.endsWith('.json')) continue
          batch.push(entry.name)
          if (batch.length === SCAN_CONCURRENCY) { await scan(batch); batch = [] }
        }
        if (batch.length > 0) await scan(batch)
        try { await this.check(paths) }
        catch (error) { operations.length = 0; report(null, error) }
      } catch (error) {
        scanFailed = true
        scanError = error
        throw error
      } finally {
        try { await entries.close() }
        catch (error) {
          if (scanFailed) throw new AggregateError([scanError, error], 'Operation history listing and directory close failed')
          operations.length = 0
          report(null, error)
        }
      }
      // Creation time and id stay stable across checkpoint/annotation writes.
      const page = operations.slice(0, limit)
      const hasMore = operations.length > page.length
      return { operations: page, errors, ...(hasMore && page.length > 0 ? { nextCursor: makeCursor(page.at(-1)) } : {}) }
    })
  }

  async mutate(id, change) {
    operationId(id)
    const paths = await this.paths(false)
    if (!paths) throw failure('Operation record was not found', 'session-backup/operation-not-found', 404)
    return await serialized(paths.root, async () => {
      const current = await this.read(paths, id)
      if (!current) throw failure('Operation record was not found', 'session-backup/operation-not-found', 404)
      const next = change(structuredClone(current.value))
      validRecord(next, id)
      await this.write(paths, next, current.stat)
      return next
    })
  }

  async checkpoint(id, stage, evidence = {}) {
    if (typeof stage !== 'string' || !STAGE.test(stage)) throw failure('Invalid operation stage', 'session-backup/bad-request', 400)
    const safe = jsonData(evidence)
    return await this.mutate(id, record => {
      if (record.status !== 'running') throw failure('The operation is no longer running', 'session-backup/operation-conflict', 409)
      const at = this.time()
      const evidence = record.evidence && typeof record.evidence === 'object' && !Array.isArray(record.evidence)
        && safe && typeof safe === 'object' && !Array.isArray(safe) ? { ...record.evidence, ...safe } : safe
      return { ...record, stage, evidence, updatedAt: at, history: [...record.history, { stage, at, evidence: safe }].slice(-MAX_HISTORY) }
    })
  }

  async complete(id, result) {
    const safe = jsonData(result) ?? null
    return await this.mutate(id, record => {
      if (record.status !== 'running') throw failure('The operation is no longer running', 'session-backup/operation-conflict', 409)
      const at = this.time()
      return { ...record, status: 'completed', stage: 'completed', result: safe, ...(result === undefined ? { resultUndefined: true } : {}), updatedAt: at, completedAt: at,
        history: [...record.history, { stage: 'completed', at }].slice(-MAX_HISTORY) }
    })
  }

  async fail(id, error) {
    const safe = errorData(error)
    return await this.mutate(id, record => {
      if (record.status !== 'running') throw failure('The operation is no longer running', 'session-backup/operation-conflict', 409)
      const at = this.time()
      const status = safe.name === 'AbortError' || safe.code === 'session-backup/operation-interrupted' ? 'interrupted' : 'failed'
      const next = { ...record, status, error: null, updatedAt: at, failedAt: at,
        history: [...record.history, { stage: status, at }].slice(-MAX_HISTORY) }
      const available = MAX_BYTES - Buffer.byteLength(`${JSON.stringify(next)}\n`) + 4
      next.error = fitErrorSummary(safe, available)
      return next
    })
  }

  /** Append a read-only reconciliation conclusion without changing authorization/status. */
  async annotate(id, evidence) {
    const safe = jsonData(evidence)
    return await this.mutate(id, record => {
      const at = this.time()
      return { ...record, updatedAt: at, annotations: [...(record.annotations ?? []), { at, evidence: safe }].slice(-MAX_ANNOTATIONS) }
    })
  }

  async run(spec, worker) {
    if (typeof worker !== 'function') throw failure('An operation worker is required', 'session-backup/bad-request', 400)
    const id = operationId(spec?.operationId ?? `op-${randomUUID()}`)
    const request = descriptor(spec)
    const requestFingerprint = fingerprint(request)
    const paths = await this.paths(true)
    const key = `${paths.root}\0${id}`
    const pending = inFlight.get(key)
    if (pending) {
      if (pending.fingerprint !== requestFingerprint) throw failure('The operation id belongs to a different request', 'session-backup/operation-conflict', 409, { operationId: id })
      return await pending.promise
    }
    const promise = (async () => {
      const stored = await serialized(paths.root, async () => {
        const existing = await this.read(paths, id)
        if (existing) return existing.value
        const at = this.time()
        const record = { version: 1, id, ...request, requestFingerprint, authorization: request.request.authorization ?? request.request,
          hostRunId: this.hostRunId, status: 'running', stage: 'created', createdAt: at, updatedAt: at, evidence: {}, history: [{ stage: 'created', at }] }
        await this.write(paths, record, null)
        return null
      })
      if (stored) {
        if (stored.requestFingerprint !== requestFingerprint) throw failure('The operation id belongs to a different request', 'session-backup/operation-conflict', 409, { operationId: id })
        if (stored.status === 'completed') return { value: stored.resultUndefined === true ? undefined : stored.result, operationId: id }
        throw recordedError(stored)
      }
      let value
      try { value = await worker({ id, checkpoint: (stage, evidence) => this.checkpoint(id, stage, evidence) }) }
      catch (error) {
        let original = attachOperation(error, id)
        try { await this.fail(id, original) }
        catch (recordingError) {
          original = attachOperation(original, id, { recordingWarning: `The operation failed, but its failure receipt could not be saved: ${serializeOperationError(recordingError).message}` })
        }
        throw original
      }
      try { await this.complete(id, value); return { value, operationId: id } }
      catch (error) { return { value, operationId: id, recordingWarning: `The operation finished, but its completion receipt could not be saved: ${serializeOperationError(error).message}` } }
    })()
    inFlight.set(key, { fingerprint: requestFingerprint, promise })
    try { return await promise } finally { if (inFlight.get(key)?.promise === promise) inFlight.delete(key) }
  }
}
