/** Conservative collection of version 1 backup previews created by older releases. */
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const RECORD = '.preview.json'
const HASH = /^[a-f0-9]{64}$/u
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const CATEGORIES = new Set(['attachments', 'generated', 'artifacts'])
const FOLDER = /^file-([a-f0-9]{64})-(attachments|generated|artifacts)-([a-f0-9]{64})-([a-f0-9]{64})$/u
const MAX_RECORD = 16 * 1024
// Survive Host plugin reloads as well as different instances of this module.
const GATE = Symbol.for('dsh-session-backup.preview-gates.v1')
const gates = globalThis[GATE] ??= new Map()
const hash = value => createHash('sha256').update(value).digest('hex')
const missing = error => error?.code === 'ENOENT'
const result = () => ({ removed: 0, bytes: 0, retained: 0, failed: [] })
const fail = message => Object.assign(new Error(message), { code: 'session-backup/conflict', status: 409 })
const failureOf = (path, error) => ({ id: basename(path), path, code: error?.code ?? 'BACKUP_PREVIEW_FAILED', reason: String(error?.message ?? error) })
const objectId = info => ({ dev: String(info.dev), ino: String(info.ino) })
const sameObject = (info, value) => info != null && value?.dev === String(info.dev) && value?.ino === String(info.ino)
const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'nlink']
// Native viewers may update extended attributes (ctime) without editing bytes.
// Only persisted payload comparisons allow this; in-flight checks remain exact.
const payloadFields = fields.filter(key => key !== 'ctimeNs')
const identity = info => Object.fromEntries(fields.map(key => [key, String(info[key])]))
const sameFile = (info, value, keys = fields) => keys.every(key => String(info[key]) === value?.[key])
const owned = info => typeof process.getuid !== 'function' || info.uid === BigInt(process.getuid())
const regular = (info, privateFile = false) => info.isFile() && !info.isSymbolicLink() && info.nlink === 1n
  && owned(info) && (!privateFile || (info.mode & 0o077n) === 0n)

function absolute(value, label) {
  if (typeof value !== 'string' || value === '' || !isAbsolute(value) || resolve(value) !== value || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw fail(`${label} must be an absolute normalized path`)
  }
  return value
}

function inside(root, target) {
  const rel = relative(root, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw fail('Preview path escapes its managed root')
  return target
}

function sessionId(value) {
  if (typeof value !== 'string' || !SESSION.test(value) || value.endsWith('.')) throw fail('Invalid preview session id')
  return value
}

function backupOf(path, root) {
  absolute(root, 'Backup root')
  absolute(path, 'Backup path')
  const parts = relative(root, inside(root, path)).split(sep)
  if (parts.length !== 2 || parts[1].startsWith('.')) throw fail('Preview backup path must name one backup entry')
  return { backup: path, backupRoot: root, sessionId: sessionId(parts[0]) }
}

async function infoOf(path) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) { if (missing(error)) return null; throw error }
}

async function directory(path, privateDirectory = false) {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || !owned(info) || await realpath(path) !== path
    || (privateDirectory && (info.mode & 0o077n) !== 0n)) throw fail(`Unsafe preview directory: ${path}`)
  return info
}

async function syncDirectory(path) {
  if (process.platform === 'win32') return
  const handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

async function digest(handle, limit = Number.MAX_SAFE_INTEGER) {
  const digest = createHash('sha256')
  const buffer = Buffer.alloc(64 * 1024)
  let position = 0
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) return { bytes: position, sha256: digest.digest('hex') }
    position += bytesRead
    if (position > limit) throw fail('The preview file size changed')
    digest.update(buffer.subarray(0, bytesRead))
  }
}

async function checkedFile(path, expected, { privateFile = true, content = false, expectedFields = fields } = {}) {
  const before = await lstat(path, { bigint: true })
  if (!regular(before, privateFile) || (expected && !sameFile(before, expected, expectedFields))) throw fail('A preview file was replaced or modified')
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!regular(opened, privateFile) || !sameFile(opened, identity(before))) throw fail('A preview file changed while opening')
    const value = content ? await handle.readFile() : await digest(handle, Number(before.size))
    if (!sameFile(await handle.stat({ bigint: true }), identity(before))
      || !sameFile(await lstat(path, { bigint: true }), identity(before))) throw fail('A preview file changed while reading')
    return { info: before, value }
  } finally { await handle.close() }
}

function leaf(name) {
  return typeof name === 'string' && name !== '' && name !== '.' && name !== '..' && basename(name) === name
    && !/[\\/\u0000-\u001f\u007f]/u.test(name)
}

/**
 * Each legacy directory contains exactly a payload and an immutable record.
 * Its name commits to the record bytes; the record binds directory/file inodes.
 * Unrecognized, damaged, linked, or edited objects are retained, never adopted.
 * Callers hold the backup-group lock; this additional gate serializes all stores
 * for one home, including separate instances created after a plugin reload.
 */
export class BackupPreviewStore {
  constructor(home, { backupRoot = join(home, 'backups', 'sessions') } = {}) {
    this.home = absolute(home, 'Preview home')
    this.backupRoot = absolute(backupRoot, 'Backup root')
    this.root = join(home, 'session-backup-previews')
  }

  async _gate(run) {
    const previous = gates.get(this.home) ?? Promise.resolve()
    const operation = previous.catch(() => {}).then(run)
    const settled = operation.catch(() => {})
    gates.set(this.home, settled)
    try { return await operation }
    finally { if (gates.get(this.home) === settled) gates.delete(this.home) }
  }

  async _root() {
    await directory(this.home)
    if (await infoOf(this.root) === null) return null
    return await directory(this.root, true)
  }

  async _folder(path, rootId, folderId) {
    absolute(path, 'Preview directory')
    inside(this.root, path)
    if (dirname(path) !== this.root || !sameObject(await this._root(), rootId)) throw fail('The preview store was replaced')
    const info = await directory(path, true)
    if (!sameObject(info, folderId)) throw fail('The preview directory was replaced')
    return info
  }

  async _entries() {
    if (await this._root() === null) return []
    return (await readdir(this.root)).map(name => ({ name, path: join(this.root, name), match: FOLDER.exec(name) }))
  }

  async _record(item) {
    if (!item.match) throw fail('Unregistered data in the preview store was retained')
    const rootId = objectId(await this._root())
    const folderInfo = await directory(item.path, true)
    const recordPath = join(item.path, RECORD)
    const recordInfo = await lstat(recordPath, { bigint: true })
    if (!regular(recordInfo, true) || recordInfo.size > BigInt(MAX_RECORD)) throw fail('Unsafe preview ownership record')
    const { value: data } = await checkedFile(recordPath, identity(recordInfo), { content: true })
    if (hash(data) !== item.match[4]) throw fail('The preview ownership record was modified')
    let record
    try { record = JSON.parse(data.toString('utf8')) } catch { throw fail('Invalid preview ownership record') }
    if (!record || record.version !== 1 || !CATEGORIES.has(record.category) || !HASH.test(record.itemToken ?? '')
      || !['file', 'image', 'artifact'].includes(record.kind) || record.category === 'attachments' && !['file', 'image'].includes(record.kind)
      || !leaf(record.name) || record.name === RECORD || Buffer.byteLength(record.name) > 200
      || !Number.isSafeInteger(record.bytes) || record.bytes < 0 || !HASH.test(record.sha256 ?? '')
      || !sameObject(recordInfo, record.recordId)
      || !sameObject(folderInfo, record.folderId) || !sameObject(await this._root(), record.rootId)) throw fail('Invalid preview ownership identity')
    if (record.backupRoot !== this.backupRoot) throw fail('The preview belongs to a different configured backup root')
    const location = backupOf(record.backup, record.backupRoot)
    if (record.sessionId !== location.sessionId || hash(record.sessionId) !== item.match[1] || record.category !== item.match[2]
      || hash(record.backup) !== item.match[3] || !sameObject(await this._root(), rootId)) throw fail('The preview ownership location changed')
    const entries = await readdir(item.path)
    if (entries.length !== 2 || !entries.includes(RECORD) || !entries.includes(record.name)) throw fail('Unexpected data in the preview directory was retained')
    await this._folder(item.path, record.rootId, record.folderId)
    return { ...item, record, recordInfo: identity(recordInfo), recordHash: hash(data), path: join(item.path, record.name), directory: item.path }
  }

  async _validCopy(value) {
    await this._folder(value.directory, value.record.rootId, value.record.folderId)
    const copy = await checkedFile(value.path, value.record.fileId, { expectedFields: payloadFields })
    if (copy.value.bytes !== value.record.bytes || copy.value.sha256 !== value.record.sha256) throw fail('The preview copy failed content verification')
    await this._folder(value.directory, value.record.rootId, value.record.folderId)
    return identity(copy.info)
  }

  async _remove(item) {
    const totals = result()
    let payloadPresent = false
    try {
      const value = await this._record(item)
      const payloadInfo = await lstat(value.path, { bigint: true })
      payloadPresent = payloadInfo.isFile() && !payloadInfo.isSymbolicLink() && owned(payloadInfo)
      const fileId = await this._validCopy(value)
      // Re-read the immutable record and both paths immediately before unlink.
      const current = await this._record(item)
      if (!sameFile(await lstat(value.path, { bigint: true }), fileId)
        || current.recordHash !== value.recordHash || !sameFile(await lstat(join(value.directory, RECORD), { bigint: true }), value.recordInfo)) throw fail('Preview identity changed before cleanup')
      await this._folder(value.directory, value.record.rootId, value.record.folderId)
      absolute(value.path, 'Preview cleanup target'); inside(this.root, value.path)
      await unlink(value.path)
      totals.removed = 1; totals.bytes = value.record.bytes
      await this._folder(value.directory, value.record.rootId, value.record.folderId)
      const recordPath = absolute(join(value.directory, RECORD), 'Preview record cleanup target')
      inside(this.root, recordPath)
      if (!sameFile(await lstat(recordPath, { bigint: true }), value.recordInfo)) throw fail('Preview ownership changed during cleanup')
      await unlink(recordPath)
      await this._folder(value.directory, value.record.rootId, value.record.folderId)
      if ((await readdir(value.directory)).length !== 0) throw fail('Unexpected preview data was retained')
      await rmdir(absolute(value.directory, 'Preview directory cleanup target'))
      await syncDirectory(this.root)
    } catch (error) {
      totals.failed.push(failureOf(item.path, error))
      if (totals.removed === 0) totals.retained = payloadPresent ? 1 : null
    }
    return totals
  }

  async _collect(select) {
    const totals = result()
    let entries
    try { entries = await this._entries() }
    catch (error) { return { ...totals, retained: null, failed: [failureOf(this.root, error)] } }
    for (const item of entries) {
      try {
        const selected = await select(item)
        if (!selected) continue
        const value = await this._remove(item)
        totals.removed += value.removed
        totals.bytes += value.bytes
        totals.retained = totals.retained === null || value.retained === null ? null : totals.retained + value.retained
        totals.failed.push(...value.failed)
      } catch (error) { totals.retained = null; totals.failed.push(failureOf(item.path, error)) }
    }
    return totals
  }

  /** Counts preview payloads; retained is null when that count cannot be verified.
   * Bytes excludes ownership metadata and directories. */
  removeBackup(backup) {
    const location = backupOf(backup, this.backupRoot)
    return this._gate(() => this._collect(item => !item.match || item.match[3] === hash(location.backup)))
  }

  removeSession(id, { categories = ['attachments'], attachmentIds } = {}) {
    sessionId(id)
    if (!Array.isArray(categories) || categories.some(category => !CATEGORIES.has(category))) return Promise.reject(fail('Invalid preview cleanup categories'))
    if (attachmentIds !== undefined && (!Array.isArray(attachmentIds)
      || attachmentIds.some(value => typeof value !== 'string' || !/^(image|file):[a-f0-9]{64}$/u.test(value)))) return Promise.reject(fail('Invalid preview attachment selection'))
    const selected = new Set(categories)
    const ids = attachmentIds === undefined ? null : new Set(attachmentIds)
    return this._gate(() => this._collect(async item => {
      if (!item.match) throw fail('Unregistered preview data was retained')
      if (item.match[1] !== hash(id) || !selected.has(item.match[2])) return false
      if (ids === null) return true
      if (item.match[2] !== 'attachments' || ids.size === 0) return false
      const value = await this._record(item)
      return ids.has(`${value.record.kind}:${value.record.sha256}`)
    }))
  }
}
