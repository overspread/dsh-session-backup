/** Reference-aware collection of explicitly queued local upload objects. */
import { constants, lstatSync } from 'node:fs'
import { access, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import * as zlib from 'node:zlib'
import { ATTACHMENT_BACKUP_DIRECTORY, validateAttachmentPayload } from './attachment-payload.js'

const HASH = /^[a-f0-9]{64}$/
const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const LOG = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const MAX_LEDGER = 16 * 1024 * 1024
const MAX_LINE = 64 * 1024 * 1024
const USE_GUARD = Symbol.for('dsh-session-backup.attachment-use.v1')
// Parsed reference rows per unchanged log identity. The full log identity
// (device, inode, size, mtime, ctime, mode) is the cache key: an appended,
// rewritten, replaced, or permission-changed log is always parsed again, and
// every scan still verifies its complete stamp set before trusting a result.
const REFERENCE_CACHE_LIMIT = 4096
const logReferences = new Map()
const logReferenceStats = { hits: 0, misses: 0 }
const queues = new Map()
const scope = new AsyncLocalStorage()
const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode']
const identity = info => fields.map(key => String(info[key])).join(':')
const missing = error => error?.code === 'ENOENT'
const keyOf = entry => `${entry.kind}:${entry.sha256}`
const empty = () => ({ removed: 0, bytes: 0, retained: 0, deferred: 0, failed: [] })
const fail = (message, code = 'ATTACHMENTS_UNSAFE') => Object.assign(new Error(message), { code })
const referencesChanged = () => fail('Session or backup references changed; retry cleanup when idle', 'ATTACHMENTS_REFERENCES_CHANGED')
const PAYLOAD_DIRECTORIES = new Set([ATTACHMENT_BACKUP_DIRECTORY, '.generated-files', '.artifact-files'])

function sessionOf(id) {
  if (typeof id !== 'string' || !SESSION.test(id) || id.endsWith('.')) throw fail('Invalid attachment-cleanup session id')
  return id
}

function selectionOf(ids, options) {
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^(?:image|file):[a-f0-9]{64}$/.test(id)) || new Set(ids).size !== ids.length) {
    throw fail('Attachment ids must be unique registered object identities', 'ATTACHMENTS_INVALID')
  }
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw fail('Attachment removal options must be an object', 'ATTACHMENTS_INVALID')
  return new Set(ids)
}

function stamp(stamps, path, value) {
  if (stamps.has(path) && stamps.get(path) !== value) throw referencesChanged()
  stamps.set(path, value)
}

function inside(root, target) {
  const rel = relative(resolve(root), resolve(target))
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw fail('Attachment path escapes its managed root')
  return target
}

async function infoOf(path) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) { if (missing(error)) return null; throw error }
}

async function directory(path) {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(path) !== path) throw fail(`Unsafe directory: ${path}`)
  return info
}

async function checkedPath(home, path, allowMissing = false) {
  const root = resolve(home)
  const target = resolve(path)
  if (target !== root) inside(root, target)
  await directory(root)
  let current = root
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part)
    if (allowMissing && await infoOf(current) === null) return false
    await directory(current)
  }
  return true
}

async function syncDirectory(path) {
  if (process.platform === 'win32') return
  const handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

async function managedDirectory(home, parts, create) {
  await directory(home)
  let parent = home
  for (const part of parts) {
    const path = inside(home, join(parent, part))
    if (create) {
      try { await mkdir(path, { mode: 0o700 }); await syncDirectory(parent) }
      catch (error) { if (error.code !== 'EEXIST') throw error }
    }
    const info = await directory(path)
    if ((info.mode & 0o077n) !== 0n || (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid()))) {
      throw fail('Attachment-cleanup registry must be private and user-owned')
    }
    parent = path
  }
  return parent
}

/** Same-process backup mutations and reference scans share this reentrant home gate. */
export async function withAttachmentReferences(home, run) {
  const root = await realpath(resolve(home)).catch(error => { if (missing(error)) return resolve(home); throw error })
  if (scope.getStore()?.has(root)) return await run()
  const prior = queues.get(root) ?? Promise.resolve()
  const operation = prior.catch(() => {}).then(() => scope.run(new Set([...(scope.getStore() ?? []), root]), run))
  const settled = operation.catch(() => {})
  queues.set(root, settled)
  try { return await operation }
  finally { if (queues.get(root) === settled) queues.delete(root) }
}

/** Collect complete durable refs, including nested historical/request/tool records. */
export function attachmentRefs(value, target = new Map(), coverage) {
  const pending = [value]
  const seen = new Set()
  while (pending.length > 0) {
    const item = pending.pop()
    if (!item || typeof item !== 'object' || seen.has(item) || ArrayBuffer.isView(item) || item instanceof ArrayBuffer) continue
    const prototype = Object.getPrototypeOf(item)
    if (!Array.isArray(item) && prototype !== Object.prototype && prototype !== null) continue
    seen.add(item)
    const digest = typeof item.attachmentId === 'string' ? item.attachmentId.slice(7) : ''
    if (item.attachmentId === `sha256:${digest}` && HASH.test(digest) && Number.isSafeInteger(item.bytes) && item.bytes >= 0) {
      const image = typeof item.mediaType === 'string' && item.mediaType.startsWith('image/')
        && Number.isSafeInteger(item.width) && item.width > 0 && Number.isSafeInteger(item.height) && item.height > 0
      if (image || typeof item.name === 'string') {
        const entry = { kind: image ? 'image' : 'file', sha256: digest, bytes: item.bytes }
        target.set(keyOf(entry), entry)
        if (coverage !== undefined) {
          const details = coverage.get(keyOf(entry)) ?? { bytes: new Set(), names: new Set() }
          details.bytes.add(entry.bytes)
          if (!image) details.names.add(item.name)
          // A display label is never an alias or a path for filesystem access.
          if (typeof item.name === 'string' && /^[^/\\\x00-\x1f\x7f]{1,255}$/u.test(item.name)) details.label ??= item.name
          coverage.set(keyOf(entry), details)
        }
      }
    }
    for (const child of Object.values(item)) if (child && typeof child === 'object') pending.push(child)
  }
  return target
}

/**
 * Observe the existing backend from before this Web listener binds. New admissions
 * stay pinned for the backend lifetime: a staged upload need not have a log row.
 * The observer belongs to the backend, surviving this plugin's config reloads.
 * A hot first activation is intentionally unable to unlink anything until the
 * attachment backend is replaced.
 */
export function observeAttachmentUse(ctx, home, { webPending = false } = {}) {
  const store = ctx.get('attachments')
  if (!store || typeof store.root !== 'string' || resolve(store.root) !== resolve(home, 'attachments', 'v1')) {
    return { reason: 'A matching local attachment backend is required; uploaded files were retained', blocked: () => true }
  }
  let guard = store[USE_GUARD]
  const web = ctx.get('webServer')
  if (web == null && !webPending) {
    return { reason: 'A standard single-Host Web listener is required for safe upload collection', blocked: () => true }
  }
  if (web != null && !('port' in web)) {
    return { reason: 'A standard single-Host Web listener is required for safe upload collection', blocked: () => true }
  }
  if (guard) {
    if (web != null) guard.webAvailable = true
    return guard
  }
  const probe = { attachmentId: `sha256:${'0'.repeat(64)}`, bytes: 0, name: 'probe' }
  if (typeof store.imageHostPath !== 'function' || typeof store.fileHostPath !== 'function'
      || store.imageHostPath({ ...probe, mediaType: 'image/png', width: 1, height: 1 }) !== join(store.root, 'objects', '00', '0'.repeat(64))
      || store.fileHostPath(probe) !== join(store.root, 'files', '00', '0'.repeat(64), 'probe')) {
    return { reason: 'The attachment backend does not use the supported local object layout', blocked: () => true }
  }
  const early = web == null || web.port === undefined
  guard = {
    active: 0, pins: new Set(), early, webAvailable: web != null,
    reason: early ? '' : 'The attachment observer was activated after the Web listener started; uploaded files were retained',
    blocked(entry) { return !this.webAvailable || !this.early || this.active > 0 || this.pins.has(keyOf(entry)) },
  }
  const pin = value => { for (const key of attachmentRefs(value).keys()) guard.pins.add(key) }
  // Only storage/admission methods are async. The native stream and host-path
  // entry points pin their input synchronously before returning unchanged values.
  for (const name of ['saveImage', 'saveImages', 'saveFile', 'saveFileStream', 'admitPromptContent', 'admitEncodedFile', 'admitEncodedImages', 'readImage', 'readImageRequest']) {
    if (typeof store[name] !== 'function') continue
    const original = store[name]
    const wrapper = async function (...args) {
      guard.active += 1
      pin(args)
      try { const value = await original.apply(this, args); pin(value); return value }
      finally { guard.active -= 1 }
    }
    Object.defineProperty(store, name, { configurable: true, writable: true, value: wrapper })
  }
  for (const name of ['readFileStream', 'imageHostPath', 'fileHostPath']) {
    if (typeof store[name] !== 'function') continue
    const original = store[name]
    const wrapper = function (...args) { pin(args); return original.apply(this, args) }
    Object.defineProperty(store, name, { configurable: true, writable: true, value: wrapper })
  }
  // A symbol lives on the underlying Cordis service, rather than a use-site
  // proxy. These transparent observers deliberately last as long as the backend:
  // removing them on this plugin's config reload would reopen an admission gap.
  // They delegate unchanged and never perform collection themselves.
  Object.defineProperty(store, USE_GUARD, { value: guard, configurable: false })
  return guard
}

/** Diagnostic counters for the process-local, identity-keyed log reference cache. */
export function attachmentReferenceCacheStats() {
  return { entries: logReferences.size, hits: logReferenceStats.hits, misses: logReferenceStats.misses }
}

function mergeLogReferences(cached, refs, coverage) {
  for (const entry of cached.entries) {
    refs.set(keyOf(entry), { kind: entry.kind, sha256: entry.sha256, bytes: entry.bytes })
  }
  if (coverage !== undefined) {
    for (const [key, details] of cached.coverage) {
      const target = coverage.get(key) ?? { bytes: new Set(), names: new Set() }
      for (const bytes of details.bytes) target.bytes.add(bytes)
      for (const name of details.names) target.names.add(name)
      target.label ??= details.label
      coverage.set(key, target)
    }
  }
}

async function scanLog(path, refs, stamps, coverage) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.isSymbolicLink()) throw fail(`Unsafe session log: ${path}`)
  const expected = identity(before)
  const cached = logReferences.get(path)
  if (cached !== undefined && cached.identity === expected) {
    logReferenceStats.hits += 1
    logReferences.delete(path)
    logReferences.set(path, cached)
    stamp(stamps, path, expected)
    mergeLogReferences(cached, refs, coverage)
    return
  }
  logReferenceStats.misses += 1
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    if (identity(before) !== identity(await handle.stat({ bigint: true }))) throw fail('Session log changed while opening')
    const localRefs = new Map()
    // Coverage is always captured so one cached entry can serve both the
    // reference-only session scan and the independent-backup proof.
    const localCoverage = new Map()
    const decoder = new StringDecoder('utf8')
    let pending = ''
    const consume = text => {
      pending += text
      let cut
      while ((cut = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, cut)
        pending = pending.slice(cut + 1)
        if (line.length > MAX_LINE) throw fail('Session log record is too large to prove attachment references')
        if (line.trim() !== '') attachmentRefs(JSON.parse(line), localRefs, localCoverage)
      }
      if (pending.length > MAX_LINE) throw fail('Session log record is too large to prove attachment references')
    }
    const sink = async source => { for await (const bytes of source) consume(decoder.write(bytes)); consume(decoder.end()) }
    const source = handle.createReadStream({ autoClose: false })
    if (path.endsWith('.zstd')) {
      if (typeof zlib.createZstdDecompress !== 'function') throw fail('This Node runtime cannot inspect compressed session references')
      await pipeline(source, zlib.createZstdDecompress(), sink)
    } else await pipeline(source, sink)
    if (pending.trim() !== '') throw fail(`Incomplete session log retained: ${path}`)
    if (identity(before) !== identity(await handle.stat({ bigint: true }))) throw fail('Session log changed while reading')
    stamp(stamps, path, expected)
    const cached = {
      identity: expected,
      entries: [...localRefs.values()].map(entry => ({ kind: entry.kind, sha256: entry.sha256, bytes: entry.bytes })),
      coverage: [...localCoverage].map(([key, details]) => [key, { bytes: [...details.bytes], names: [...details.names], label: details.label }]),
    }
    mergeLogReferences(cached, refs, coverage)
    logReferences.delete(path)
    logReferences.set(path, cached)
    while (logReferences.size > REFERENCE_CACHE_LIMIT) logReferences.delete(logReferences.keys().next().value)
  } finally { await handle.close() }
}

async function scanTree(home, root, refs, stamps, { optional = true, backupCandidates, independentStamps, coverage, budget = { count: 0 } } = {}) {
  if (!(await checkedPath(home, root, optional))) return
  const pending = [root]
  while (pending.length > 0) {
    if (++budget.count > 250000) throw fail('Reference tree is too large to inspect safely')
    const path = pending.pop()
    const parts = relative(root, path).split(sep)
    // Only published <session>/<snapshot> entries can prove independence.
    // Staging, foreign layouts, and all live logs retain their original refs.
    if (backupCandidates !== undefined && parts.length === 2 && SESSION.test(parts[0]) && !parts[0].endsWith('.')) {
      await scanBackupEntry(home, path, parts[0], refs, stamps, backupCandidates, independentStamps, budget)
      continue
    }
    const info = await directory(path)
    const entries = await readdir(path, { withFileTypes: true })
    stamp(stamps, path, identity(info))
    for (const entry of entries) {
      const child = inside(home, join(path, entry.name))
      if (entry.isSymbolicLink()) throw fail(`Linked reference tree retained: ${child}`)
      if (entry.isDirectory()) pending.push(child)
      else if (LOG.test(entry.name)) await scanLog(child, refs, stamps, coverage)
      else if (/^session.*\.jsonl(?:\.|$)/i.test(entry.name)) throw fail(`Unsupported session log encoding or generation retained: ${child}`)
    }
  }
}

/** Read upload identities from a single persisted session without consulting backup history. */
export async function readSessionUploadReferences(home, sessionDirectory) {
  const refs = new Map()
  const stamps = new Map()
  const coverage = new Map()
  await scanTree(home, sessionDirectory, refs, stamps, { optional: false, coverage })
  await unchanged(stamps)
  const logStamp = createHash('sha256').update(JSON.stringify([...stamps].filter(([path]) => LOG.test(basename(path))).sort())).digest('hex')
  for (const [key, entry] of refs) {
    const details = coverage.get(key)
    if (details.bytes.size !== 1) throw fail('Conflicting upload sizes in session log')
    entry.label = details.label
    entry.logStamp = logStamp
  }
  return refs
}

async function attachmentManifest(path, sessionId, stamps) {
  const manifestPath = join(path, 'backup.json')
  const before = await infoOf(manifestPath)
  if (before === null) return undefined
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > BigInt(MAX_LEDGER)
      || (typeof process.getuid === 'function' && before.uid !== BigInt(process.getuid()))) return undefined
  const handle = await open(manifestPath, constants.O_RDONLY | NOFOLLOW)
  try {
    if (identity(before) !== identity(await handle.stat({ bigint: true }))) throw referencesChanged()
    const text = await handle.readFile('utf8')
    if (identity(before) !== identity(await handle.stat({ bigint: true }))) throw referencesChanged()
    stamp(stamps, manifestPath, identity(before))
    let value
    try { value = JSON.parse(text) } catch { return undefined }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
    return {
      sessionId: value.sessionId,
      payload: value.attachmentFiles,
      supported: value.version === 4 && value.sessionId === sessionId && value.dirName === basename(path)
        && typeof value.createdAt === 'string' && value.createdAt !== '' && value.consistent === true,
    }
  } finally { await handle.close() }
}

/** Published backup groups only; staging and the attachment object store are not sources. */
async function backupSessions(home, root) {
  if (!(await checkedPath(home, root, true))) return []
  const before = await directory(root)
  const entries = await readdir(root, { withFileTypes: true })
  await unchanged(new Map([[root, identity(before)]]))
  return entries.filter(entry => entry.isDirectory() && SESSION.test(entry.name) && !entry.name.endsWith('.'))
    .map(entry => entry.name)
}

/** Read declarations without validating payload bytes or creating cleanup authorization. */
async function backupEntries(home, root, sessionId) {
  const refs = new Map()
  const stamps = new Map()
  if (!(await checkedPath(home, root, true))) return { entries: [], stamps }
  stamp(stamps, root, identity(await directory(root)))
  const group = inside(root, join(root, sessionOf(sessionId)))
  if (await checkedPath(home, group, true)) {
    stamp(stamps, group, identity(await directory(group)))
    const budget = { count: 0 }
    for (const entry of await readdir(group, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue
      const path = inside(group, join(group, entry.name))
      await scanTree(home, path, refs, stamps, { optional: false, budget })
      const manifest = await attachmentManifest(path, sessionId, stamps)
      // Damaged or legacy declarations can add candidates, but cannot waive
      // their reference protection in the destructive independent-backup proof.
      for (const item of Array.isArray(manifest?.payload?.entries) ? manifest.payload.entries : []) {
        if (!['image', 'file'].includes(item?.kind) || typeof item.sha256 !== 'string' || !HASH.test(item.sha256)
            || !Number.isSafeInteger(item.bytes) || item.bytes < 0 || item.id !== keyOf(item)) continue
        if (!refs.has(item.id)) refs.set(item.id, { kind: item.kind, sha256: item.sha256, bytes: item.bytes })
      }
    }
  }
  await unchanged(stamps)
  return { entries: [...refs.values()], stamps }
}

/** Capture proof identities before hashing; a later stat must never bless changed bytes. */
async function attachmentProofStamps(home, path, stamps, budget) {
  let current = home
  stamp(stamps, current, identity(await directory(current)))
  for (const part of relative(home, path).split(sep).filter(Boolean)) {
    current = join(current, part)
    stamp(stamps, current, identity(await directory(current)))
  }
  const payload = join(path, ATTACHMENT_BACKUP_DIRECTORY)
  const info = await infoOf(payload)
  if (info === null) return
  stamp(stamps, payload, identity(await directory(payload)))
  for (const member of await readdir(payload, { withFileTypes: true })) {
    if (++budget.count > 250000) throw fail('Attachment proof is too large to inspect safely')
    if (!member.isFile() || member.isSymbolicLink()) throw fail('Unsafe attachment backup payload member')
    const target = inside(payload, join(payload, member.name))
    stamp(stamps, target, identity(await lstat(target, { bigint: true })))
  }
}

async function scanBackupEntry(home, path, sessionId, refs, stamps, candidates, independentStamps, budget) {
  const localRefs = new Map()
  const localStamps = new Map()
  const coverage = new Map()
  await scanTree(home, path, localRefs, localStamps, { optional: false, coverage, budget })
  let independent = false
  const proof = new Map(localStamps)
  const declared = new Map()
  // Hash only backups which actually protect a selected object. Validation
  // still covers that backup's entire attachment manifest and all its aliases.
  try {
    const manifest = await attachmentManifest(path, sessionId, proof)
    // Declarations can only add protection. In particular a missing log must
    // not conceal a selected id still recorded in a damaged backup manifest.
    for (const entry of Array.isArray(manifest?.payload?.entries) ? manifest.payload.entries : []) {
      if (entry !== null && typeof entry === 'object' && candidates.has(entry.id)) declared.set(entry.id, entry)
    }
    if (manifest?.supported && manifest.payload !== undefined
        && (declared.size > 0 || [...localRefs.keys()].some(key => candidates.has(key)))) {
      await attachmentProofStamps(home, path, proof, budget)
      const checked = await validateAttachmentPayload(path, manifest.payload)
      const entries = new Map(checked.entries.map(entry => [entry.id, entry]))
      const complete = !checked.legacy && entries.size === localRefs.size
        && [...coverage].every(([key, details]) => {
          const entry = entries.get(key)
          return entry !== undefined && details.bytes.size === 1 && details.bytes.has(entry.bytes)
            && details.names.size === entry.aliases.length && entry.aliases.every(alias => details.names.has(alias.name))
        })
      // The payload validator deliberately excludes internal payload trees.
      // Unexpected logs there must not acquire an exemption through an equal id.
      const hiddenLogs = [...localStamps.keys()].some(target => LOG.test(basename(target))
        && relative(path, target).split(sep).slice(0, -1).some(part => PAYLOAD_DIRECTORIES.has(part)))
      if (complete && !hiddenLogs) {
        await unchanged(proof)
        independent = true
      }
    }
  } catch { /* An old, unknown, incomplete, or damaged backup still needs the originals. */ }
  for (const [target, value] of proof) {
    stamp(stamps, target, value)
    if (independent) stamp(independentStamps, target, value)
  }
  if (!independent) {
    for (const [key, entry] of localRefs) refs.set(key, entry)
    for (const [key, entry] of declared) refs.set(key, entry)
  }
}

async function unchanged(stamps) {
  for (const [path, expected] of stamps) {
    const info = await lstat(path, { bigint: true })
    if (identity(info) !== expected) throw referencesChanged()
  }
}

function independentUnchanged(stamps) {
  for (const [path, expected] of stamps) {
    if (identity(lstatSync(path, { bigint: true })) !== expected) throw referencesChanged()
  }
}

// UI versions observe metadata only; destructive operations still verify contents.
const metadataIdentity = info => info === null ? null : `${identity(info)}:${info.uid}:${info.nlink}`
const sortedMetadata = stamps => [...stamps].sort(([left], [right]) => left.localeCompare(right))

async function metadataPath(home, target, stamps, kind) {
  const root = resolve(home)
  const path = resolve(target)
  if (path !== root) inside(root, path)
  const parts = relative(root, path).split(sep).filter(Boolean)
  let current = root
  for (let index = 0; index <= parts.length; index += 1) {
    if (index > 0) current = join(current, parts[index - 1])
    const info = await infoOf(current)
    const value = metadataIdentity(info)
    if (stamps.has(current) && stamps.get(current) !== value) throw fail('Attachment metadata changed while reading')
    stamps.set(current, value)
    if (info === null) return null
    const directoryExpected = index < parts.length || kind === 'directory'
    if (info.isSymbolicLink() || (directoryExpected ? !info.isDirectory() : !info.isFile())) throw fail(`Unsafe attachment metadata path: ${current}`)
    if (index === 0 && await realpath(current) !== current) throw fail(`Unsafe attachment metadata root: ${current}`)
    if (index === parts.length) return info
  }
}

async function metadataUnchanged(stamps) {
  for (const [path, expected] of stamps) {
    if (metadataIdentity(await infoOf(path)) !== expected) throw fail('Attachment metadata changed while reading')
  }
}

/** The same reference roots as cleanup, without opening or parsing any log. */
async function referenceMetadata(home, roots) {
  const stamps = new Map()
  let count = 0
  for (const root of roots) {
    if (await metadataPath(home, root, stamps, 'directory') === null) continue
    const pending = [root]
    while (pending.length > 0) {
      if (++count > 250000) throw fail('Reference tree is too large to inspect safely')
      const path = pending.pop()
      await metadataPath(home, path, stamps, 'directory')
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = inside(home, join(path, entry.name))
        if (entry.isSymbolicLink()) throw fail(`Linked reference tree retained: ${child}`)
        if (entry.isDirectory()) pending.push(child)
        else if (LOG.test(entry.name)) await metadataPath(home, child, stamps, 'file')
        else if (/^session.*\.jsonl(?:\.|$)/i.test(entry.name)) throw fail(`Unsupported session log encoding or generation retained: ${child}`)
        else if (entry.name === 'backup.json' || basename(path) === ATTACHMENT_BACKUP_DIRECTORY) await metadataPath(home, child, stamps, 'file')
      }
    }
  }
  return stamps
}

function guardMetadata(guard, entries) {
  return JSON.stringify(guard == null ? null : {
    early: guard.early, webAvailable: guard.webAvailable, active: guard.active, reason: guard.reason,
    blocked: typeof guard.blocked === 'function'
      ? entries.map(entry => [keyOf(entry), Boolean(guard.blocked({ ...entry, id: keyOf(entry) }))])
      : null,
  })
}

async function ledgerFingerprint(home, registry, sessionId, ledger, references, guard) {
  if (ledger === null) return null
  const entries = [...ledger.value.entries].sort((left, right) => keyOf(left).localeCompare(keyOf(right)))
  const guardBefore = guardMetadata(guard, entries)
  const stamps = new Map()
  const journal = await metadataPath(home, join(registry, `${sessionId}.json`), stamps, 'file')
  if (journal === null || identity(journal) !== ledger.stamp) throw fail('Attachment ledger changed while reading')
  for (const entry of entries) {
    const root = join(home, 'attachments', 'v1')
    await metadataPath(home, join(root, entry.kind === 'image' ? 'objects' : 'file-objects', entry.sha256.slice(0, 2), entry.sha256), stamps, 'file')
    if (entry.kind !== 'file') continue
    const aliases = join(root, 'files', entry.sha256.slice(0, 2), entry.sha256)
    if (await metadataPath(home, aliases, stamps, 'directory') === null) continue
    for (const name of (await readdir(aliases)).sort()) await metadataPath(home, inside(aliases, join(aliases, name)), stamps, 'file')
  }
  await metadataUnchanged(stamps)
  if (guardBefore !== guardMetadata(guard, entries)) throw fail('Attachment use changed while reading')
  return createHash('sha256').update(JSON.stringify([ledger.stamp, sortedMetadata(stamps), references, guardBefore])).digest('hex')
}

async function readLedger(home, registry, id) {
  const path = inside(registry, join(registry, `${sessionOf(id)}.json`))
  await checkedPath(home, registry)
  const info = await infoOf(path)
  if (info === null) return null
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size > BigInt(MAX_LEDGER)
      || (info.mode & 0o077n) !== 0n || (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid()))) throw fail('Unsafe attachment-cleanup ledger')
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    if (identity(info) !== identity(await handle.stat({ bigint: true }))) throw fail('Attachment ledger changed while opening')
    const value = JSON.parse(await handle.readFile('utf8'))
    if (identity(info) !== identity(await handle.stat({ bigint: true }))) throw fail('Attachment ledger changed while reading')
    if (value?.version !== 1 || value.sessionId !== id || !Array.isArray(value.entries)) throw fail('Invalid attachment-cleanup ledger')
    const keys = new Set()
    for (const entry of value.entries) {
      if (!['image', 'file'].includes(entry?.kind) || typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || keys.has(keyOf(entry))) throw fail('Invalid attachment-cleanup candidate')
      keys.add(keyOf(entry))
    }
    return { value, stamp: identity(info) }
  } finally { await handle.close() }
}

async function writeLedger(home, registry, value, expected) {
  const path = inside(registry, join(registry, `${sessionOf(value.sessionId)}.json`))
  const temporary = inside(registry, join(registry, `.${value.sessionId}-${randomBytes(16).toString('hex')}.tmp`))
  const text = `${JSON.stringify(value)}\n`
  if (Buffer.byteLength(text) > MAX_LEDGER) throw fail('Attachment-cleanup ledger is too large')
  await checkedPath(home, registry)
  const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600)
  try { await handle.writeFile(text); await handle.sync() } finally { await handle.close() }
  await checkedPath(home, registry)
  const current = await infoOf(path)
  if ((current === null ? null : identity(current)) !== expected) throw fail('Attachment-cleanup ledger was replaced')
  await rename(temporary, path)
  await syncDirectory(registry)
}

async function verifiedObject(home, path, entry, canonical) {
  await checkedPath(home, dirname(path), true)
  const info = await infoOf(path)
  if (info === null) return null
  if (!info.isFile() || info.isSymbolicLink() || info.size !== BigInt(entry.bytes)
      || (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid()))) throw fail(`Changed or unsafe attachment retained: ${path}`)
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    if (identity(info) !== identity(await handle.stat({ bigint: true }))) throw fail('Attachment changed while opening')
    const hash = createHash('sha256')
    for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes)
    if (hash.digest('hex') !== entry.sha256 || identity(info) !== identity(await handle.stat({ bigint: true }))) throw fail('Changed attachment content retained')
    if (canonical && entry.kind === 'image' && info.nlink !== 1n) throw fail('Image attachment has unexpected hard links')
    return { path, info, stamp: identity(info) }
  } finally { await handle.close() }
}

async function objectFiles(home, entry) {
  const root = join(home, 'attachments', 'v1')
  const digest = entry.sha256
  const base = join(root, entry.kind === 'image' ? 'objects' : 'file-objects', digest.slice(0, 2))
  const baseExists = await checkedPath(home, base, true)
  const main = baseExists ? await verifiedObject(home, join(base, digest), entry, true) : null
  const files = main ? [main] : []
  if (entry.kind === 'file') {
    const aliases = join(root, 'files', digest.slice(0, 2), digest)
    if (await checkedPath(home, aliases, true)) {
      for (const name of await readdir(aliases)) {
        const path = inside(aliases, join(aliases, name))
        const alias = await verifiedObject(home, path, entry, false)
        if (alias) files.push(alias)
      }
    }
    if (files.length > 0) {
      const first = files[0].info
      if (files.some(file => file.info.dev !== first.dev || file.info.ino !== first.ino || file.info.nlink !== BigInt(files.length))) {
        throw fail('File attachment has replaced aliases or links outside its managed object family')
      }
    }
  }
  return files
}

/** Trash can review a missing upload only when no managed copy survives. */
export async function missingSessionUpload(home, id, entry) {
  const root = join(home, 'attachments', 'v1')
  await checkedPath(home, root)
  const prefix = entry.sha256.slice(0, 2)
  const path = join(root, entry.kind === 'image' ? 'objects' : 'file-objects', prefix, entry.sha256)
  if (await checkedPath(home, dirname(path), true) && await infoOf(path) !== null) return null
  const row = { category: 'attachments', id, path, name: entry.label, bytes: entry.bytes,
    history: 'unavailable', reason: 'missing-upload', logStamp: entry.logStamp }
  if (entry.kind === 'file') {
    const aliases = join(root, 'files', prefix, entry.sha256)
    if (await checkedPath(home, aliases, true)) {
      if ((await readdir(aliases)).length) throw fail('A named upload copy still exists without its canonical object', 'ATTACHMENT_PARTIAL')
      row.emptyAliases = aliases
    } else row.absentAliases = aliases
  }
  return row
}

/** Verify the canonical object and all managed names of one upload. */
export async function planSessionUpload(home, id, entry) {
  const files = await objectFiles(home, entry)
  const expected = join(home, 'attachments', 'v1', entry.kind === 'image' ? 'objects' : 'file-objects', entry.sha256.slice(0, 2), entry.sha256)
  if (files[0]?.path !== expected) throw fail('Missing canonical upload object: ' + expected)
  return files.map(({ path, info }) => ({ id, path, info })).sort((a, b) => a.path.localeCompare(b.path))
}

/** Inspect only a journaled family, retaining individually safe paths on failure. */
async function inspectedObjectFiles(home, entry) {
  const root = join(home, 'attachments', 'v1')
  const base = join(root, entry.kind === 'image' ? 'objects' : 'file-objects', entry.sha256.slice(0, 2))
  const canonical = join(base, entry.sha256)
  const files = []
  const errors = []
  const inspectFile = async (path, isCanonical) => {
    try {
      const file = await verifiedObject(home, path, entry, isCanonical)
      if (file === null) return
      // Match cleanup's final path/identity check without doing any unlink.
      await checkedPath(home, dirname(path))
      const current = await lstat(path, { bigint: true })
      if (file.stamp !== identity(current) || file.info.nlink !== current.nlink) throw fail('Attachment changed during verification')
      files.push(file)
    } catch (error) { errors.push(error) }
  }
  try {
    if (await checkedPath(home, base, true)) await inspectFile(canonical, true)
  } catch (error) { errors.push(error) }
  if (entry.kind === 'file') {
    const aliases = join(root, 'files', entry.sha256.slice(0, 2), entry.sha256)
    try {
      if (await checkedPath(home, aliases, true)) {
        for (const name of (await readdir(aliases)).sort()) {
          await inspectFile(inside(aliases, join(aliases, name)), false)
        }
      }
    } catch (error) { errors.push(error) }
    if (files.length > 0) {
      const first = files[0].info
      if (files.some(file => file.info.dev !== first.dev || file.info.ino !== first.ino || file.info.nlink !== BigInt(files.length))) {
        errors.push(fail('File attachment has replaced aliases or links outside its managed object family'))
      }
    }
  }
  return { canonical, files, errors }
}

/** Explicit cleanup ledgers and read-only published backups supply candidates; never sweep stored objects. */
export class AttachmentCleanupStore {
  constructor(home, paths = {}) {
    this.home = resolve(home)
    this.sessions = paths.sessionsRoot ?? join(this.home, 'sessions')
    this.backups = paths.backupRoot ?? join(this.home, 'backups', 'sessions')
    this.referenceCopies = paths.referenceCopies ?? []
    this.trashItem = paths.trashItem
  }

  async registry(create = false) {
    try { return await managedDirectory(this.home, ['attachment-cleanup', 'registry'], create) }
    catch (error) { if (!create && missing(error)) return null; throw error }
  }

  async #candidates(sessionId, ledger, includeBackups) {
    const entries = new Map((ledger?.value.entries ?? []).map(entry => [keyOf(entry), entry]))
    const backup = includeBackups ? await backupEntries(this.home, this.backups, sessionId) : { entries: [], stamps: new Map() }
    let backupDerived = false
    for (const entry of backup.entries) {
      if (entries.has(keyOf(entry))) continue
      entries.set(keyOf(entry), entry)
      backupDerived = true
    }
    return { entries: [...entries.values()], stamps: backup.stamps, backupDerived }
  }

  /** A narrower delete choice revokes queued cleanup without touching uploads. */
  async cancelPending(sessionId) {
    sessionOf(sessionId)
    return await withAttachmentReferences(this.home, async () => {
      const registry = await this.registry()
      if (registry === null) return
      const ledger = await readLedger(this.home, registry, sessionId)
      if (!ledger?.value.entries.length) return
      await writeLedger(this.home, registry, { version: 1, sessionId, entries: [] }, ledger.stamp)
    })
  }

  /** Logical declared totals, not a store sweep or an estimate of reclaimable space. */
  async inventory({ onError, includeFingerprint = false, includeBackups = false, guard } = {}) {
    if (onError !== undefined && typeof onError !== 'function') throw fail('onError must be a function', 'ATTACHMENTS_INVALID')
    if (typeof includeFingerprint !== 'boolean') throw fail('includeFingerprint must be a boolean', 'ATTACHMENTS_INVALID')
    if (typeof includeBackups !== 'boolean') throw fail('includeBackups must be a boolean', 'ATTACHMENTS_INVALID')
    return await withAttachmentReferences(this.home, async () => {
      const registry = await this.registry()
      const sessionIds = new Set()
      for (const name of registry === null ? [] : await readdir(registry)) {
        if (!name.endsWith('.json')) continue
        const sessionId = name.slice(0, -5)
        try { sessionOf(sessionId); sessionIds.add(sessionId) } catch { /* Not a cleanup ledger. */ }
      }
      const hasLedgers = sessionIds.size > 0
      if (includeBackups) for (const sessionId of await backupSessions(this.home, this.backups)) sessionIds.add(sessionId)
      if (sessionIds.size === 0) return []
      let references = null
      // Backup-only candidates cannot receive a reusable fingerprint. Avoid
      // walking unrelated reference trees when no ledger can use the result.
      if (includeFingerprint && hasLedgers) {
        try { references = await referenceMetadata(this.home, [this.sessions, this.backups]) }
        catch { /* An uncertain reference tree disables cache reuse, not inventory. */ }
      }
      const referenceVersion = references === null ? null : sortedMetadata(references)
      const result = []
      for (const sessionId of [...sessionIds].sort()) {
        try {
          const ledger = registry === null ? null : await readLedger(this.home, registry, sessionId)
          const candidates = await this.#candidates(sessionId, ledger, includeBackups)
          if (ledger === null && candidates.entries.length === 0) continue
          const bytes = candidates.entries.reduce((total, entry) => total + entry.bytes, 0)
          if (!Number.isSafeInteger(bytes)) throw fail('Attachment inventory byte total is too large', 'ATTACHMENTS_INVALID')
          const row = { sessionId, pending: includeBackups ? Boolean(ledger?.value.entries.length) : true, count: candidates.entries.length, bytes }
          if (includeFingerprint) {
            row.fingerprint = null
            if (referenceVersion !== null && !candidates.backupDerived) {
              try { row.fingerprint = await ledgerFingerprint(this.home, registry, sessionId, ledger, referenceVersion, guard) }
              catch { /* Missing/unsafe/changing metadata must not become a trusted version. */ }
            }
          }
          result.push(row)
        } catch (error) {
          if (onError === undefined) throw error
          onError({ sessionId, code: error?.code ?? 'ATTACHMENTS_INVALID', reason: String(error?.message ?? error) })
        }
      }
      if (includeFingerprint && references !== null) {
        try { await metadataUnchanged(references) }
        catch { for (const row of result) row.fingerprint = null }
      }
      return result
    })
  }

  /** A lightweight display version; null means callers must re-read the details. */
  async fingerprint(sessionId, { guard, includeBackups = false } = {}) {
    sessionOf(sessionId)
    if (typeof includeBackups !== 'boolean') throw fail('includeBackups must be a boolean', 'ATTACHMENTS_INVALID')
    return await withAttachmentReferences(this.home, async () => {
      try {
        const registry = await this.registry()
        if (registry === null) return null
        const ledger = await readLedger(this.home, registry, sessionId)
        if (ledger === null) return null
        const references = await referenceMetadata(this.home, [this.sessions, this.backups])
        const candidates = includeBackups ? await this.#candidates(sessionId, ledger, true) : undefined
        if (candidates?.backupDerived) return null
        const version = await ledgerFingerprint(this.home, registry, sessionId, ledger, sortedMetadata(references), guard)
        await metadataUnchanged(references)
        if (candidates) await unchanged(candidates.stamps)
        return version
      } catch { return null }
    })
  }

  /** Declarations store no original upload name; empty name means unknown. */
  async files(sessionId, { id, guard, assessReferences = false, includeBackups = false } = {}) {
    sessionOf(sessionId)
    if (id !== undefined && typeof id !== 'string') throw fail('Attachment id must be a string', 'ATTACHMENTS_INVALID')
    if (typeof assessReferences !== 'boolean') throw fail('assessReferences must be a boolean', 'ATTACHMENTS_INVALID')
    if (typeof includeBackups !== 'boolean') throw fail('includeBackups must be a boolean', 'ATTACHMENTS_INVALID')
    return await withAttachmentReferences(this.home, async () => {
      const registry = await this.registry()
      const ledger = registry === null ? null : await readLedger(this.home, registry, sessionId)
      const candidates = await this.#candidates(sessionId, ledger, includeBackups)
      const queued = new Set((ledger?.value.entries ?? []).map(keyOf))
      const result = []
      for (const entry of candidates.entries) {
        if (id !== undefined && keyOf(entry) !== id) continue
        const inspected = await inspectedObjectFiles(this.home, entry)
        const available = inspected.files.length > 0 && inspected.errors.length === 0
        const unsafe = inspected.errors.some(error => !missing(error))
        const item = {
          id: keyOf(entry), name: '', kind: entry.kind, bytes: entry.bytes,
          sha256: entry.sha256,
          paths: inspected.files.length > 0 ? inspected.files.map(file => file.path) : [inspected.canonical],
          available, status: available ? queued.has(keyOf(entry)) ? 'pending' : 'backed-up' : unsafe ? 'unsafe' : 'missing',
        }
        if (!available) item.reason = inspected.errors.length > 0
          ? [...new Set(inspected.errors.map(error => String(error?.message ?? error)))].join('; ')
          : 'Registered attachment is missing'
        result.push(item)
      }
      if (assessReferences && result.some(item => item.available)) {
        const refs = new Map()
        const stamps = new Map()
        let referenceError
        try {
          // Exactly the existing cleanup reference roots; no new historical source.
          await scanTree(this.home, this.sessions, refs, stamps)
          await scanTree(this.home, this.backups, refs, stamps, {
            backupCandidates: new Set(result.filter(item => item.available).map(item => item.id)), independentStamps: new Map(),
          })
          await unchanged(stamps)
        } catch (error) { referenceError = String(error?.message ?? error) }
        for (const item of result) {
          if (!item.available) continue
          if (referenceError !== undefined) {
            item.status = 'unverified'
            item.reason = referenceError
          } else if (refs.has(item.id)) {
            item.status = 'referenced'
            item.reason = 'Other stored sessions or backups still reference this upload'
          } else if (!guard || typeof guard.blocked !== 'function') {
            item.status = 'unverified'
            item.reason = 'Attachment-use observation is unavailable'
          } else {
            try {
              const blocked = guard.blocked(item)
              if (blocked && guard.early === false) {
                item.status = 'restart-required'
                item.reason = String(guard.reason || 'The attachment observer was activated after the Web listener started')
              } else if (guard.reason) {
                item.status = 'unverified'
                item.reason = String(guard.reason)
              } else if (blocked) {
                item.status = 'deferred'
                item.reason = 'Attachment use is active or pinned'
              }
            } catch (error) {
              item.status = 'unverified'
              item.reason = String(error?.message ?? error)
            }
          }
        }
      }
      // Only a row whose references, use protection and object contents were
      // all verified in this call may be offered for selection. Everything
      // else (missing/unsafe/referenced/deferred/restart-required/unverified,
      // or an unassessed listing) is displayed as read-only; removal still
      // rechecks every condition before moving anything to the Trash.
      for (const item of result) {
        item.readOnly = !(assessReferences && item.available && ['pending', 'backed-up'].includes(item.status))
      }
      // These statuses are a read-only observation, never a promise to unlink.
      await unchanged(candidates.stamps)
      return result
    })
  }

  /** A manual selection changes only those candidates; all reference/use checks still apply. */
  async removeSelected(sessionId, ids, options = {}) {
    sessionOf(sessionId)
    const selection = selectionOf(ids, options)
    const includeBackups = options.includeBackups === undefined ? false : options.includeBackups
    if (typeof includeBackups !== 'boolean') throw fail('includeBackups must be a boolean', 'ATTACHMENTS_INVALID')
    const preflight = options.preflight ?? false
    if (typeof preflight !== 'boolean') throw fail('preflight must be a boolean', 'ATTACHMENTS_INVALID')
    return await this.collect(sessionId, options.guard, options.prepareLive, selection, includeBackups, preflight, options.verifyBackup)
  }

  async collect(sessionId, guard, prepareLive, selection, includeBackups = false, preflight = false, verifyBackup) {
    sessionOf(sessionId)
    return await withAttachmentReferences(this.home, async () => {
      const result = { ...empty(), missing: 0 }
      const registry = await this.registry()
      const ledger = registry === null ? null : await readLedger(this.home, registry, sessionId)
      // Only an explicit selection can consult backups.
      const fromBackups = includeBackups
      if (!fromBackups && !ledger?.value.entries.length) return result
      const candidates = await this.#candidates(sessionId, ledger, fromBackups)
      const outcome = await this.#collectCandidates(candidates.entries, guard, prepareLive, selection, candidates.stamps, preflight, verifyBackup)
      if (preflight || !outcome.persist) return outcome.result
      const collected = outcome.result
      if (ledger === null) return collected
      const remaining = new Set(outcome.retained.map(keyOf))
      const retained = fromBackups ? ledger.value.entries.filter(entry => remaining.has(keyOf(entry))) : outcome.retained
      // Read-only backup declarations never become pending, and a manual
      // backup-only operation does not rewrite an unrelated or empty ledger.
      if (fromBackups && retained.length === ledger.value.entries.length) return collected
      try {
        if (retained.length > 0) {
          await writeLedger(this.home, registry, { ...ledger.value, entries: retained }, ledger.stamp)
        } else {
          await checkedPath(this.home, registry)
          const path = inside(registry, join(registry, `${sessionId}.json`))
          if (identity(await lstat(path, { bigint: true })) !== ledger.stamp) throw fail('Attachment ledger changed before removal')
          await unlink(path)
          await syncDirectory(registry)
        }
      } catch (error) {
        // Unlinks already happened. A ledger/durability error must not erase the
        // actual reclaimed count; any older candidates are safe to retry.
        collected.failed.push({ id: sessionId, code: error.code ?? 'ATTACHMENTS_LEDGER_UPDATE_FAILED', reason: String(error.message ?? error) })
      }
      return collected
    })
  }

  async #collectCandidates(entries, guard, prepareLive, selection, candidateStamps, preflight, verifyBackup) {
    const result = { ...empty(), missing: 0 }
    const selected = entries.filter(entry => selection.has(keyOf(entry)))
    const known = new Set(selected.map(keyOf))
    for (const id of selection) if (!known.has(id)) result.failed.push({ id, code: 'ATTACHMENTS_NOT_REGISTERED', reason: 'Selected attachment is not present in the authorized references' })
    if (selected.length === 0) return { result, retained: entries, persist: false }
    const retained = []
    const refs = new Map()
    const stamps = new Map(candidateStamps)
    const independentStamps = new Map(candidateStamps)
    let checkLive = () => {}
    try {
      if (prepareLive) checkLive = await prepareLive()
      await scanTree(this.home, this.sessions, refs, stamps)
      await scanTree(this.home, this.backups, refs, stamps, {
        backupCandidates: new Set(selected.map(keyOf)), independentStamps,
      })
      for (const copy of this.referenceCopies) {
        const current = await directory(copy.path)
        if (copy.trashTarget?.path !== copy.path || copy.trashTarget.dev !== String(current.dev)
            || copy.trashTarget.ino !== String(current.ino)) throw fail('A retained recycled backup reference cannot be verified')
        await scanBackupEntry(copy.path, copy.path, copy.sessionId, refs, stamps,
          new Set(selected.map(keyOf)), independentStamps, { count: 0 })
      }
      await unchanged(stamps)
    } catch (error) {
      const failures = selected.map(entry => ({ id: keyOf(entry), code: error.code ?? 'ATTACHMENTS_REFERENCES_UNREADABLE', reason: String(error.message ?? error) }))
      return { result: { ...result, retained: selected.length, failed: [...result.failed, ...failures] }, retained: entries, persist: false }
    }
    for (const entry of entries) {
      const key = keyOf(entry)
      if (!selection.has(key)) { retained.push(entry); continue }
      if (refs.has(key)) {
        retained.push(entry)
        ;(result.retainedDetails ??= []).push({
          id: key, kind: entry.kind, code: 'shared-reference',
          reason: 'This upload is still referenced by another session or retained backup',
        })
        continue
      }
      if (!guard || guard.blocked(entry)) {
        retained.push(entry)
        if (guard?.early === false) {
          // A hot first activation is expected protection, not a failed unlink.
          // Keep this as a subset of deferred for older result consumers.
          result.deferred += 1
          result.restartRequired = (result.restartRequired ?? 0) + 1
        } else if (guard?.reason) {
          result.failed.push({ id: key, code: 'ATTACHMENTS_OBSERVER_UNAVAILABLE', reason: guard.reason })
        } else result.deferred += 1
        continue
      }
      const removedPaths = []
      let familyComplete = false
      try {
        const files = await objectFiles(this.home, entry)
        await unchanged(stamps)
        for (const file of files) {
          await checkedPath(this.home, dirname(file.path))
          if (preflight) await access(dirname(file.path), constants.W_OK | constants.X_OK)
          if (file.stamp !== identity(await lstat(file.path, { bigint: true }))) throw fail('Attachment changed before collection')
        }
        // No await between the final live/use checks, rechecking the independent
        // backup proof, and unlinking this entire hard-link family.
        checkLive()
        if (guard.blocked(entry)) { retained.push(entry); result.deferred += 1; continue }
        independentUnchanged(independentStamps)
        verifyBackup?.()
        if (preflight) {
          if (files.length === 0) result.missing += 1
          else result.ready = (result.ready ?? 0) + 1
          continue
        }
        for (const file of files.slice().reverse()) {
          if (typeof this.trashItem === 'function') await this.trashItem(file.path, { expected: file.info })
          else throw fail('Trash adapter unavailable. Upload retained.', 'ATTACHMENTS_TRASH_UNAVAILABLE')
          removedPaths.push(file.path)
        }
        familyComplete = true
        if (files.length > 0) { result.removed += 1; result.bytes += entry.bytes }
        else result.missing += 1
        for (const parent of new Set(files.map(file => dirname(file.path)))) await syncDirectory(parent)
      } catch (error) {
        retained.push(entry)
        const partial = !familyComplete && removedPaths.length > 0
        result.failed.push({ id: key, code: error.code ?? 'ATTACHMENTS_CLEANUP_FAILED',
          reason: `${String(error.message ?? error)}${partial ? `; ${removedPaths.length} upload path(s) were already removed before this family failed` : ''}`,
          ...(partial ? { pathsRemoved: removedPaths.length, removedPaths } : {}) })
      }
    }
    result.retained = retained.filter(entry => selection.has(keyOf(entry))).length
    return { result, retained, persist: true }
  }
}
