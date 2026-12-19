/** Read-only references to files explicitly presented by a session; originals are never owned here. */
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import * as zlib from 'node:zlib'

const LOG = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const MAX_LINE = 64 * 1024 * 1024
const MAX_ENTRIES = 250000
const BATCH = 256
const MAX_BYTES = BigInt(Number.MAX_SAFE_INTEGER)
const STAMP_FIELDS = ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs']
const stamp = info => STAMP_FIELDS.map(key => String(info[key])).join(':')
const directoryStamp = info => [info.dev, info.ino, info.mode].map(String).join(':')
const fail = (reason, code = 'DELIVERED_FILES_UNSAFE') => Object.assign(new Error(reason), { code })
const validText = value => typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f\u007f]/u.test(value)
const sessionIdOf = value => validText(value) ? value : undefined
const absolute = value => validText(value) && isAbsolute(value)
const missing = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'

async function report(onError, sessionId, error) {
  if (typeof onError !== 'function') return
  try {
    await onError({
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
      reason: String(error?.message ?? error),
    })
  } catch { /* An error observer must not hide unrelated sessions. */ }
}

/** Check each existing ancestor before proceeding, rather than following a linked parent. */
async function directories(path) {
  const root = parse(path).root
  let current = root
  const checked = []
  for (const part of ['', ...relative(root, path).split(sep).filter(Boolean)]) {
    if (part !== '') current = join(current, part)
    const info = await lstat(current, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail(`Unsafe directory: ${current}`)
    checked.push([current, directoryStamp(info)])
  }
  return checked
}

async function unchanged(checked) {
  for (const [path, expected] of checked) {
    const info = await lstat(path, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink() || directoryStamp(info) !== expected) {
      throw fail(`Source directory changed while reading: ${path}`, 'DELIVERED_FILES_CHANGED')
    }
  }
}

function inside(root, path) {
  const rel = relative(root, path)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw fail('Backup path escapes its declared root')
  }
  return path
}

function cwdOf(header, sessionId) {
  return header?.id === sessionId && absolute(header.cwd) ? resolve(header.cwd) : undefined
}

function eventCwd(event, cwd) {
  return event?.type === 'workspace-root/change'
    ? absolute(event.data?.cwd) ? resolve(event.data.cwd) : undefined
    : cwd
}

function collectEvent(event, cwd, refs, issues) {
  if (event?.type !== 'deliverables/presented' || !Array.isArray(event.data?.files)) return
  for (const file of event.data.files) {
    const value = file?.path
    if (!validText(value) || /^[a-z][a-z\d+.-]*:\/\//iu.test(value)
        || (!isAbsolute(value) && /^[a-z]:[\\/]/iu.test(value))) {
      issues.push(fail('Presented file has an invalid local path', 'DELIVERED_FILES_INVALID_PATH'))
      continue
    }
    if (!isAbsolute(value) && cwd === undefined) {
      issues.push(fail('Relative presented path has no reliable absolute header.cwd', 'DELIVERED_FILES_NO_CWD'))
      continue
    }
    const path = isAbsolute(value) ? resolve(value) : resolve(cwd, value)
    refs.set(path, path)
  }
}

/** Stream only a named session log, never the contents of a delivered file. */
async function scanLog(path, sessionId) {
  const checked = await directories(dirname(path))
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink()) throw fail(`Unsafe session log: ${path}`)
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    if (stamp(before) !== stamp(await handle.stat({ bigint: true }))) throw fail('Session log changed while opening', 'DELIVERED_FILES_CHANGED')
    await unchanged(checked)
    const refs = new Map()
    const issues = []
    const decoder = new StringDecoder('utf8')
    let pending = ''
    let first = true
    let cwd
    const consume = text => {
      pending += text
      let cut
      while ((cut = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, cut)
        pending = pending.slice(cut + 1)
        if (line.length > MAX_LINE) throw fail('Session log record is too large', 'DELIVERED_FILES_INVALID_LOG')
        if (line.trim() === '') continue
        const event = JSON.parse(line)
        if (first) {
          first = false
          if (event?.type === 'session') {
            if (event.id !== sessionId) throw fail('Backup header belongs to a different session', 'DELIVERED_FILES_INVALID_LOG')
            cwd = cwdOf(event, sessionId)
            continue
          }
        }
        // Ordinary chat/tool records and nested lookalike objects are deliberately ignored.
        cwd = eventCwd(event, cwd)
        collectEvent(event, cwd, refs, issues)
      }
      if (pending.length > MAX_LINE) throw fail('Session log record is too large', 'DELIVERED_FILES_INVALID_LOG')
    }
    const sink = async source => {
      for await (const chunk of source) consume(decoder.write(chunk))
      consume(decoder.end())
    }
    const source = handle.createReadStream({ autoClose: false })
    if (path.endsWith('.zstd')) {
      if (typeof zlib.createZstdDecompress !== 'function') throw fail('This Node runtime cannot inspect zstd session logs', 'DELIVERED_FILES_ZSTD_UNAVAILABLE')
      await pipeline(source, zlib.createZstdDecompress(), sink)
    } else await pipeline(source, sink)
    if (pending.trim() !== '') throw fail('Incomplete session log record', 'DELIVERED_FILES_INVALID_LOG')
    if (stamp(before) !== stamp(await handle.stat({ bigint: true }))
        || stamp(before) !== stamp(await lstat(path, { bigint: true }))) {
      throw fail('Session log changed while reading', 'DELIVERED_FILES_CHANGED')
    }
    await unchanged(checked)
    return { refs, issues }
  } finally { await handle.close() }
}

async function describe(path) {
  const row = {
    id: createHash('sha256').update(path).digest('hex'),
    name: basename(path) || path,
    kind: 'delivered',
    bytes: 0,
    paths: [path],
    available: false,
    status: 'unsafe',
    readOnly: true,
  }
  try {
    const checked = await directories(dirname(path))
    const info = await lstat(path, { bigint: true })
    if (!info.isFile() || info.isSymbolicLink()) throw fail('Presented path is not a regular file or is a symbolic link')
    if (info.size < 0n || info.size > MAX_BYTES) throw fail('Presented file size exceeds a safe integer', 'DELIVERED_FILES_SIZE_OVERFLOW')
    await unchanged(checked)
    return { ...row, bytes: Number(info.size), revision: stamp(info), available: true, status: 'external' }
  } catch (error) {
    return { ...row, status: missing(error) ? 'missing' : 'unsafe', reason: String(error?.message ?? error) }
  }
}

/** No save/remove/cleanup operation: presented paths remain external, read-only references. */
export class DeliveredFileStore {
  constructor(ctx, paths, { listBackups } = {}) {
    this.ctx = ctx
    this.paths = paths
    this.listBackups = listBackups
    this.liveIdentity = undefined
    this.liveCache = new Map()
  }

  async liveReferences(target, onError, sessionId) {
    let persistence
    let snapshots
    try {
      persistence = this.ctx?.get?.('sessionPersistence')
      const identity = persistence?.identity ?? persistence
      if (identity !== this.liveIdentity) {
        this.liveCache.clear()
        this.liveIdentity = identity
      }
      if (!persistence) return
      if (typeof persistence.list !== 'function' || typeof persistence.open !== 'function') throw fail('Session persistence lacks public list/open readers', 'DELIVERED_FILES_SOURCE_UNAVAILABLE')
      snapshots = await persistence.list()
      if (!Array.isArray(snapshots)) throw fail('Session persistence list returned an invalid snapshot list', 'DELIVERED_FILES_INVALID_SOURCE')
    } catch (error) { await report(onError, undefined, error); return }
    const present = new Set(snapshots.map(snapshot => sessionIdOf(snapshot?.header?.id)).filter(Boolean))
    for (const cached of this.liveCache.keys()) if (!present.has(cached)) this.liveCache.delete(cached)
    for (const snapshot of snapshots) {
      const id = sessionIdOf(snapshot?.header?.id)
      if (id === undefined) { await report(onError, undefined, fail('Session snapshot has no valid id', 'DELIVERED_FILES_INVALID_SOURCE')); continue }
      if (sessionId !== undefined && id !== sessionId) continue
      try {
        let record = this.liveCache.get(id)
        if (snapshot.revision === undefined || record?.revision !== snapshot.revision) {
          const handle = await persistence.open(id, 'read')
          let refs
          let issues
          try {
            if (handle.header?.id !== id) throw fail('Session read handle belongs to a different session', 'DELIVERED_FILES_INVALID_SOURCE')
            let cwd = cwdOf(handle.header, id)
            refs = new Map()
            issues = []
            let offset = 0
            while (true) {
              const result = await handle.read(offset, BATCH)
              if (!Array.isArray(result?.events) || result.events.length > BATCH) throw fail('Session reader returned an invalid event batch', 'DELIVERED_FILES_INVALID_SOURCE')
              if (result.events.length === 0) break
              for (const event of result.events) {
                cwd = eventCwd(event, cwd)
                collectEvent(event, cwd, refs, issues)
              }
              offset += result.events.length
              if (!Number.isSafeInteger(offset)) throw fail('Session log offset exceeds a safe integer', 'DELIVERED_FILES_SIZE_OVERFLOW')
            }
          } finally { await handle.close() }
          record = { revision: snapshot.revision, refs, issues }
          if (snapshot.revision !== undefined) this.liveCache.set(id, record)
        }
        const refs = target.get(id) ?? new Map()
        for (const path of record.refs.keys()) refs.set(path, path)
        target.set(id, refs)
        for (const issue of record.issues) await report(onError, id, issue)
      } catch (error) {
        this.liveCache.delete(id)
        await report(onError, id, error)
      }
    }
  }

  async backupReferences(target, onError, sessionId) {
    if (typeof this.listBackups !== 'function' || this.paths?.backupRoot === undefined) return
    let root
    let rows
    try {
      if (!absolute(this.paths.backupRoot)) throw fail('Backup root must be an absolute local directory')
      root = resolve(this.paths.backupRoot)
      await directories(root)
      rows = await this.listBackups(root)
      if (!Array.isArray(rows)) throw fail('Backup listing returned an invalid list', 'DELIVERED_FILES_INVALID_SOURCE')
    } catch (error) {
      if (error?.code !== 'ENOENT') await report(onError, undefined, error)
      return
    }
    for (const row of rows) {
      const id = sessionIdOf(row?.sessionId)
      if (id === undefined) { await report(onError, undefined, fail('Backup row has no valid session id', 'DELIVERED_FILES_INVALID_SOURCE')); continue }
      if (sessionId !== undefined && id !== sessionId) continue
      try {
        if (!absolute(row.path)) throw fail('Backup directory must be absolute')
        const pending = [inside(root, resolve(row.path))]
        let count = 0
        while (pending.length > 0) {
          const directory = pending.pop()
          const checked = await directories(directory)
          const entries = await readdir(directory, { withFileTypes: true })
          await unchanged(checked)
          for (const entry of entries) {
            if (++count > MAX_ENTRIES) throw fail('Backup tree is too large to inspect safely', 'DELIVERED_FILES_INVALID_SOURCE')
            const path = inside(root, join(directory, entry.name))
            if (entry.isSymbolicLink()) {
              await report(onError, id, fail(`Linked backup entry ignored: ${path}`))
            } else if (entry.isDirectory()) pending.push(path)
            else if (LOG.test(entry.name)) {
              try {
                const result = await scanLog(path, id)
                const refs = target.get(id) ?? new Map()
                for (const value of result.refs.keys()) refs.set(value, value)
                target.set(id, refs)
                for (const issue of result.issues) await report(onError, id, issue)
              } catch (error) { await report(onError, id, error) }
            }
          }
        }
      } catch (error) { await report(onError, id, error) }
    }
  }

  async references(onError, sessionId) {
    const result = new Map()
    await this.liveReferences(result, onError, sessionId)
    await this.backupReferences(result, onError, sessionId)
    return result
  }

  async inventory({ onError } = {}) {
    const sessions = await this.references(onError)
    const result = []
    for (const [sessionId, refs] of sessions) {
      if (refs.size === 0) continue
      let bytes = 0n
      for (const path of refs.keys()) bytes += BigInt((await describe(path)).bytes)
      if (bytes > MAX_BYTES) await report(onError, sessionId, fail('Delivered file total exceeds a safe integer; total was capped', 'DELIVERED_FILES_SIZE_OVERFLOW'))
      result.push({ sessionId, count: refs.size, bytes: Number(bytes > MAX_BYTES ? MAX_BYTES : bytes) })
    }
    return result.sort((left, right) => left.sessionId.localeCompare(right.sessionId))
  }

  async files(sessionId, { id, onError } = {}) {
    if (sessionIdOf(sessionId) === undefined) return []
    const sessions = await this.references(onError, sessionId)
    const paths = [...(sessions.get(sessionId)?.keys() ?? [])].sort()
    const rows = []
    for (const path of paths) {
      if (id !== undefined && createHash('sha256').update(path).digest('hex') !== id) continue
      rows.push(await describe(path))
    }
    return rows
  }
}
