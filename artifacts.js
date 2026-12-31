/** Session-owned temporary files. Only save() allocates deletion-owned paths. */
import { constants, lstatSync, unlinkSync } from 'node:fs'
import { access, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const RESERVED_SEGMENT = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i
const ID = /^[a-f0-9]{32}$/
const HASH = /^[a-f0-9]{64}$/
export const ARTIFACT_BACKUP_DIRECTORY = '.artifact-files'
const INTEGER = /^\d+$/
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const queues = new Map()
let admissions = Promise.resolve()
const STAT_FIELDS = ['dev', 'ino', 'size', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'mode']
const emptyResult = () => ({ removed: 0, bytes: 0, retained: 0, failed: [] })

function fail(message, code = 'ARTIFACTS_UNSAFE') {
  const error = new Error(message)
  error.code = code
  if (code === 'ARTIFACTS_CONFLICT') error.status = 409
  return error
}

function sessionIdOf(value) {
  if (typeof value !== 'string' || !SESSION_ID.test(value) || value.endsWith('.') || RESERVED_SEGMENT.test(value)) {
    throw fail('Invalid session id', 'ARTIFACTS_INVALID')
  }
  return value
}

function nameOf(value) {
  if (typeof value !== 'string' || value === '' || value === '.' || value === '..'
    || /[\u0000-\u001f\u007f/\\:*?"<>|]/u.test(value) || /[. ]$/u.test(value)
    || Buffer.byteLength(value, 'utf8') > 180) throw fail('Invalid artifact filename', 'ARTIFACTS_INVALID')
  return value
}

function inside(root, path) {
  const relation = relative(root, path)
  if (relation === '' || relation === '..' || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw fail('Artifact path escapes its managed root')
  }
  return path
}

const snapshot = info => Object.fromEntries(STAT_FIELDS.map(key => [key, String(info[key])]))
const same = (expected, info) => STAT_FIELDS.every(key => expected[key] === String(info[key]))
const missing = error => error?.code === 'ENOENT'
const owned = info => typeof process.getuid !== 'function' || info.uid === BigInt(process.getuid())

async function directory(path, privateDirectory = true) {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory() || info.isSymbolicLink() || !owned(info)
    || (privateDirectory && (info.mode & 0o077n) !== 0n) || await realpath(path) !== path) {
    throw fail('Managed directory is symlinked, non-private, or not owned by this user')
  }
}

async function syncDirectory(path) {
  if (process.platform === 'win32') return
  const handle = await open(path, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

async function childDirectory(parent, name, create) {
  const path = inside(parent, join(parent, name))
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 })
      await syncDirectory(parent)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
    }
  }
  await directory(path)
  return path
}

/** Canonicalize only the caller-supplied home; managed descendants never follow links. */
async function homeOf(path, create) {
  try {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail('Artifact home must be a directory, not a symlink')
    const home = await realpath(path)
    await directory(home, false)
    return home
  } catch (error) {
    if (!missing(error)) throw error
    if (!create) return null
    const parentPath = dirname(path)
    if (parentPath === path) throw error
    // Existing ancestors such as macOS /var may have a canonical spelling.
    let parent
    try { parent = await realpath(parentPath) }
    catch (parentError) {
      if (!missing(parentError)) throw parentError
      parent = await homeOf(parentPath, true)
    }
    const home = join(parent, basename(path))
    await childDirectory(parent, basename(path), true)
    return home
  }
}

async function serialized(home, run) {
  const previous = queues.get(home) ?? Promise.resolve()
  const operation = previous.then(run)
  const settled = operation.catch(() => {})
  queues.set(home, settled)
  try { return await operation }
  finally { if (queues.get(home) === settled) queues.delete(home) }
}

async function layout(home, create, checkObjects = true) {
  await directory(home, false)
  const root = await childDirectory(home, 'session-artifacts', create)
  const registry = await childDirectory(root, 'registry', create)
  // A read-only inventory can still describe registered objects when their
  // separate subtree has gone missing or become unsafe. Verify it per item.
  const objects = checkObjects ? await childDirectory(root, 'objects', create) : inside(root, join(root, 'objects'))
  return { home, root, registry, objects }
}

async function checkLayout(paths) {
  await directory(paths.home, false)
  await directory(paths.root)
  await directory(paths.registry)
}

function regular(info) {
  if (!info.isFile() || info.isSymbolicLink()) throw fail('Registered file is not a regular file')
  if (info.nlink !== 1n) throw fail('Registered file has hard links')
  if (!owned(info) || (info.mode & 0o077n) !== 0n) throw fail('Registered file is not private and user-owned')
}

async function readLedger(paths, sessionId) {
  await checkLayout(paths)
  const path = inside(paths.registry, join(paths.registry, `${sessionId}.json`))
  let handle
  try {
    const before = await lstat(path, { bigint: true })
    regular(before)
    if (before.size > 16n * 1024n * 1024n) throw fail('Artifact ledger is too large')
    handle = await open(path, constants.O_RDONLY | NOFOLLOW)
    const info = await handle.stat({ bigint: true })
    regular(info)
    if (!same(snapshot(before), info)) throw fail('Artifact ledger changed while opening it')
    const value = JSON.parse(await handle.readFile('utf8'))
    if (!same(snapshot(info), await handle.stat({ bigint: true }))) throw fail('Artifact ledger changed while reading it')
    if (value?.version !== 1 || value.sessionId !== sessionId || typeof value.pending !== 'boolean' || !Array.isArray(value.entries)) {
      throw fail('Invalid artifact ledger')
    }
    const ids = new Set()
    for (const entry of value.entries) {
      if (typeof entry?.id !== 'string' || !ID.test(entry.id) || ids.has(entry.id) || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
        || typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256) || !STAT_FIELDS.every(key => typeof entry.stat?.[key] === 'string' && INTEGER.test(entry.stat[key]))
        || entry.stat.size !== String(entry.bytes)) throw fail('Invalid artifact ledger entry')
      nameOf(entry.name)
      ids.add(entry.id)
    }
    return { value, stat: snapshot(info) }
  } catch (error) {
    if (missing(error)) return null
    throw error
  } finally { await handle?.close() }
}

async function expectLedger(paths, sessionId, expected) {
  await checkLayout(paths)
  const path = inside(paths.registry, join(paths.registry, `${sessionId}.json`))
  try {
    const info = await lstat(path, { bigint: true })
    regular(info)
    if (expected === null || !same(expected, info)) throw fail('Artifact ledger was replaced or modified')
  } catch (error) {
    if (!missing(error) || expected !== null) throw error
  }
  return path
}

async function writeLedger(paths, value, expected, onPublished) {
  await checkLayout(paths)
  const temporary = inside(paths.registry, join(paths.registry, `.${value.sessionId}-${randomBytes(16).toString('hex')}.tmp`))
  const body = `${JSON.stringify(value)}\n`
  if (Buffer.byteLength(body) > 16 * 1024 * 1024) throw fail('Artifact ledger is too large')
  const sha256 = createHash('sha256').update(body).digest('hex')
  let handle
  let written
  let published = false
  try {
    handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | NOFOLLOW, 0o600)
    await handle.writeFile(body)
    await handle.sync()
    written = snapshot(await handle.stat({ bigint: true }))
    await handle.close()
    handle = undefined
    const path = await expectLedger(paths, value.sessionId, expected)
    const staging = await lstat(temporary, { bigint: true })
    regular(staging)
    if (!same(written, staging)) throw fail('Artifact ledger staging file was replaced')
    await rename(temporary, path)
    published = true
    // Publication already made these entries visible. A later durability error
    // must not let save() remove an object this ledger now owns.
    onPublished?.()
    await syncDirectory(paths.registry)
    return { value, stat: snapshot(await lstat(path, { bigint: true })) }
  } finally {
    await handle?.close()
    if (!published) {
      // This exact exclusive staging file belongs to this operation. A replaced
      // or symlinked registry must not redirect even staging-file housekeeping.
      try {
        await checkLayout(paths)
        const info = await lstat(temporary, { bigint: true })
        regular(info)
        if (written === undefined || !same(written, info)) throw fail('Changed staging file retained')
        const check = await open(temporary, constants.O_RDONLY | NOFOLLOW)
        try {
          if (!same(written, await check.stat({ bigint: true })) || await digest(check) !== sha256) throw fail('Changed staging file retained')
        } finally { await check.close() }
        await checkLayout(paths)
        if (!same(written, await lstat(temporary, { bigint: true }))) throw fail('Changed staging file retained')
        await unlink(temporary)
      } catch { /* A failed write may leave an unregistered staging file. */ }
    }
  }
}

async function digest(handle) {
  const hash = createHash('sha256')
  const buffer = Buffer.alloc(64 * 1024)
  let position = 0
  for (;;) {
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
    if (bytesRead === 0) return hash.digest('hex')
    hash.update(buffer.subarray(0, bytesRead))
    position += bytesRead
  }
}

async function objectPath(paths, sessionId, entry) {
  await checkLayout(paths)
  await directory(paths.objects)
  const session = inside(paths.objects, join(paths.objects, sessionId))
  await directory(session)
  return inside(session, join(session, `${entry.id}-${entry.name}`))
}

/** Share the full no-follow identity/content proof between listing and removal. */
async function verifiedEntry(paths, sessionId, entry, use = path => path) {
  let handle
  try {
    const path = await objectPath(paths, sessionId, entry)
    const info = await lstat(path, { bigint: true })
    regular(info)
    if (!same(entry.stat, info)) throw fail('Registered file was modified or replaced')
    handle = await open(path, constants.O_RDONLY | NOFOLLOW)
    const opened = await handle.stat({ bigint: true })
    regular(opened)
    if (!same(entry.stat, opened) || await digest(handle) !== entry.sha256) throw fail('Registered file identity or content changed')
    regular(await handle.stat({ bigint: true }))
    if (!same(entry.stat, await handle.stat({ bigint: true }))) throw fail('Registered file changed during verification')
    await objectPath(paths, sessionId, entry)
    const last = await lstat(path, { bigint: true })
    regular(last)
    if (!same(entry.stat, last)) throw fail('Registered file changed before removal')
    return await use(path)
  } finally { await handle?.close() }
}

/**
 * Check identity and bytes through a non-following descriptor, then hand the entry to Trash.
 * `rollback` is only for discarding copies created by the current unpublished operation.
 */
async function removeEntry(paths, sessionId, entry, { verifyBackup, checkReferences, trashItem, rollback = false } = {}) {
  let verified = false
  try {
    return await verifiedEntry(paths, sessionId, entry, async path => {
      verified = true
      // Every asynchronous path/content check has finished. Keep the reference
      // guard, backup proof, final identity check, and unlink in one Host turn.
      checkReferences?.()
      verifyBackup?.()
      const last = lstatSync(path, { bigint: true })
      regular(last)
      if (!same(entry.stat, last)) throw fail('Registered file changed before removal')
      if (typeof trashItem === 'function') await trashItem(path, { expected: last })
      else if (rollback === true) unlinkSync(path)
      else throw fail('A Trash adapter is required to remove registered files; the file was retained', 'ARTIFACTS_TRASH_UNAVAILABLE')
      try { await syncDirectory(dirname(path)) }
      catch (error) { error.artifactUnlinked = true; throw error }
      return true
    })
  } catch (error) {
    // A guard may itself report ENOENT for an unavailable reference/backup.
    // Only absence during object verification proves a prior unlink happened.
    if (missing(error) && !verified) return false
    throw error
  }
}

const payloadOf = id => `${ARTIFACT_BACKUP_DIRECTORY}/${id}`
const backupMetadata = entry => ({ id: entry.id, name: entry.name, bytes: entry.bytes, sha256: entry.sha256, payload: payloadOf(entry.id) })
const matchingArtifact = (left, right) => ['id', 'name', 'bytes', 'sha256'].every(key => left[key] === right[key])

/** Manifest paths are assertions, never input to path construction. */
function backupManifest(payload) {
  if (payload === undefined) return null
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload) || payload.version !== 1
    || !Array.isArray(payload.entries) || Object.keys(payload).some(key => !['version', 'entries', 'skipped'].includes(key))) {
    throw fail('Invalid artifact backup manifest', 'ARTIFACTS_INVALID')
  }
  const ids = new Set()
  const entries = Array.from(payload.entries, entry => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).length !== 5 || Object.keys(entry).some(key => !['id', 'name', 'bytes', 'sha256', 'payload'].includes(key))
      || typeof entry.id !== 'string' || !ID.test(entry.id) || ids.has(entry.id)
      || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)
      || entry.payload !== payloadOf(entry.id)) throw fail('Invalid artifact backup entry', 'ARTIFACTS_INVALID')
    nameOf(entry.name)
    ids.add(entry.id)
    return backupMetadata(entry)
  })
  if (payload.skipped !== undefined) {
    if (!Array.isArray(payload.skipped)) throw fail('Invalid skipped artifact list', 'ARTIFACTS_INVALID')
    for (const entry of payload.skipped) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).length !== 3 || Object.keys(entry).some(key => !['id', 'name', 'reason'].includes(key))
        || typeof entry.id !== 'string' || !ID.test(entry.id) || ids.has(entry.id)
        || typeof entry.reason !== 'string' || entry.reason === '') throw fail('Invalid skipped artifact entry', 'ARTIFACTS_INVALID')
      nameOf(entry.name)
      ids.add(entry.id)
    }
  }
  return { version: 1, entries }
}

async function backupRoot(path) {
  if (typeof path !== 'string' || path.trim() === '') throw fail('An artifact backup directory is required', 'ARTIFACTS_INVALID')
  const root = resolve(path)
  await directory(root, false)
  return root
}

async function backupPath(root, entry) {
  await directory(root, false)
  const files = await childDirectory(root, ARTIFACT_BACKUP_DIRECTORY, false)
  return inside(files, join(files, entry.id))
}

/** A descriptor proves both content and stable identity across a complete copy. */
async function verifiedFile(path, entry, checkPath, use) {
  let handle
  try {
    await checkPath()
    const before = await lstat(path, { bigint: true })
    regular(before)
    const expected = entry.stat ?? snapshot(before)
    if (!same(expected, before) || before.size !== BigInt(entry.bytes)) throw fail('Artifact copy identity or size changed')
    handle = await open(path, constants.O_RDONLY | NOFOLLOW)
    const opened = await handle.stat({ bigint: true })
    regular(opened)
    if (!same(expected, opened) || await digest(handle) !== entry.sha256) throw fail('Artifact copy identity or content changed')
    const result = use === undefined ? undefined : await use(handle)
    if (use !== undefined && await digest(handle) !== entry.sha256) throw fail('Artifact source changed during copying')
    const after = await handle.stat({ bigint: true })
    regular(after)
    if (!same(expected, after)) throw fail('Artifact copy changed during verification')
    await checkPath()
    const last = await lstat(path, { bigint: true })
    regular(last)
    if (!same(expected, last)) throw fail('Artifact copy was replaced during verification')
    return result
  } finally { await handle?.close() }
}

async function removeCopiedFile(path, entry, checkPath) {
  await verifiedFile(path, entry, checkPath)
  await checkPath()
  if (!same(entry.stat, await lstat(path, { bigint: true }))) throw fail('Changed artifact copy retained')
  await unlink(path)
  await syncDirectory(dirname(path))
}

async function copyVerifiedFile(source, entry, checkSource, target, checkTarget) {
  let handle
  let created
  try {
    await verifiedFile(source, entry, checkSource, async input => {
      await checkTarget()
      handle = await open(target, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | NOFOLLOW, 0o600)
      created = { ...backupMetadata(entry), stat: snapshot(await handle.stat({ bigint: true })) }
      const buffer = Buffer.alloc(64 * 1024)
      let position = 0
      const hash = createHash('sha256')
      for (;;) {
        const { bytesRead } = await input.read(buffer, 0, buffer.length, position)
        if (bytesRead === 0) break
        if (position + bytesRead > entry.bytes) throw fail('Artifact source grew during copying')
        hash.update(buffer.subarray(0, bytesRead))
        let written = 0
        while (written < bytesRead) {
          const result = await handle.write(buffer, written, bytesRead - written, position + written)
          if (result.bytesWritten === 0) throw fail('Artifact copy write made no progress')
          written += result.bytesWritten
        }
        position += bytesRead
      }
      if (position !== entry.bytes || hash.digest('hex') !== entry.sha256) throw fail('Artifact source changed during copying')
      await handle.sync()
      const info = await handle.stat({ bigint: true })
      regular(info)
      created.stat = snapshot(info)
      if (await digest(handle) !== entry.sha256 || !same(created.stat, await handle.stat({ bigint: true }))) throw fail('New artifact copy changed')
      await handle.close()
      handle = undefined
      await checkTarget()
      if (!same(created.stat, await lstat(target, { bigint: true }))) throw fail('New artifact copy was replaced')
      await syncDirectory(dirname(target))
    })
    return created
  } catch (error) {
    if (handle !== undefined) {
      try {
        const info = await handle.stat({ bigint: true })
        regular(info)
        created = { ...backupMetadata(entry), bytes: Number(info.size), sha256: await digest(handle), stat: snapshot(info) }
      } catch { created = undefined }
      await handle.close()
      handle = undefined
    }
    if (created !== undefined) {
      try { await removeCopiedFile(target, created, checkTarget) }
      catch (rollback) { throw new AggregateError([error, rollback], 'Artifact copy failed and its changed destination was retained') }
    }
    throw error
  } finally { await handle?.close() }
}

async function validateArtifactBackup(root, manifest) {
  await directory(root, false)
  let files
  try { files = await childDirectory(root, ARTIFACT_BACKUP_DIRECTORY, false) }
  catch (error) { if (missing(error) && manifest.entries.length === 0) return; throw error }
  const members = (await readdir(files)).sort()
  const expected = manifest.entries.map(entry => entry.id).sort()
  if (members.length !== expected.length || !members.every((name, index) => name === expected[index])) throw fail('Artifact backup contains unexpected or missing payload members')
  for (const entry of manifest.entries) {
    await verifiedFile(await backupPath(root, entry), entry, () => backupPath(root, entry))
  }
  await directory(root, false)
  await directory(files)
  const after = (await readdir(files)).sort()
  if (after.length !== expected.length || !after.every((name, index) => name === expected[index])) throw fail('Artifact backup members changed during validation')
}

/**
 * In-process operations serialize by canonical home, including separate store
 * instances. Other processes must not concurrently write this store. Private
 * directories and repeated no-follow/identity checks reject unsafe paths; Node
 * has no portable fd-relative unlink, so a hostile same-user rename racing the
 * final check and unlink is outside this guarantee.
 */
export class SessionArtifactStore {
  constructor(home) {
    if (typeof home !== 'string' || home.trim() === '') throw fail('An artifact home is required', 'ARTIFACTS_INVALID')
    this.home = resolve(home)
  }

  async run(create, absent, run, checkObjects = true) {
    // Reserve canonical queues in call order: asynchronous home checks must not
    // let cleanup overtake a save. Release admission once queued, so independent
    // homes can still perform their file operations concurrently.
    const admitted = admissions.then(async () => {
      const home = await homeOf(this.home, create)
      return { operation: home === null ? Promise.resolve().then(absent) : serialized(home, async () => {
        let paths
        try { paths = await layout(home, create, checkObjects) }
        catch (error) { if (!create && missing(error)) return absent(); throw error }
        return await run(paths)
      }) }
    })
    admissions = admitted.then(() => undefined, () => undefined)
    const { operation } = await admitted
    return await operation
  }

  async save(sessionId, name, data) {
    sessionIdOf(sessionId)
    nameOf(name)
    const bytes = typeof data === 'string' ? Buffer.from(data)
      : data instanceof Uint8Array ? Buffer.from(data)
        : data instanceof ArrayBuffer ? Buffer.from(new Uint8Array(data)) : null
    if (bytes === null) throw fail('Artifact data must be text or binary bytes', 'ARTIFACTS_INVALID')
    return await this.run(true, () => undefined, async paths => {
      const ledger = await readLedger(paths, sessionId)
      if (ledger?.value.pending) throw fail('Artifact cleanup is pending for this session', 'ARTIFACTS_PENDING')
      const session = await childDirectory(paths.objects, sessionId, true)
      const id = randomBytes(16).toString('hex')
      const path = inside(session, join(session, `${id}-${name}`))
      let handle
      let entry
      let published = false
      try {
        await objectPath(paths, sessionId, { id, name })
        handle = await open(path, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | NOFOLLOW, 0o600)
        await handle.writeFile(bytes)
        await handle.sync()
        const info = await handle.stat({ bigint: true })
        regular(info)
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        if (await digest(handle) !== sha256 || !same(snapshot(info), await handle.stat({ bigint: true }))) throw fail('New artifact changed during save')
        entry = { id, name, bytes: bytes.length, sha256, stat: snapshot(info) }
        await handle.close()
        handle = undefined
        await objectPath(paths, sessionId, entry)
        if (!same(entry.stat, await lstat(path, { bigint: true }))) throw fail('New artifact was replaced during save')
        await syncDirectory(session)
        await writeLedger(paths, {
          version: 1, sessionId, pending: false, entries: [...(ledger?.value.entries ?? []), entry],
        }, ledger?.stat ?? null, () => { published = true })
        return { id, sessionId, path, bytes: bytes.length }
      } catch (error) {
        await handle?.close()
        handle = undefined
        if (entry !== undefined && !published) {
          try { await removeEntry(paths, sessionId, entry, { rollback: true }) } catch { /* Preserve changed/unregistered files. */ }
        }
        throw error
      } finally { await handle?.close() }
    })
  }

  /** Preserve registered ids and carry forward older verified copies after cleanup. */
  async captureBackup(sessionId, backupDir, { previousBackups = [] } = {}) {
    sessionIdOf(sessionId)
    if (!Array.isArray(previousBackups)) throw fail('Previous artifact backups must be an array', 'ARTIFACTS_INVALID')
    const previous = previousBackups.map(backup => {
      if (backup === null || typeof backup !== 'object' || typeof backup.path !== 'string') throw fail('Invalid previous artifact backup', 'ARTIFACTS_INVALID')
      return { path: backup.path, manifest: backupManifest(backup.artifactFiles) }
    })
    const capture = async paths => {
      const root = await backupRoot(backupDir)
      const ledger = paths === null ? null : await readLedger(paths, sessionId)
      const candidates = new Map((ledger?.value.entries ?? []).map(entry => [entry.id, { entry, registered: true, backups: [] }]))
      for (const backup of previous) {
        for (const entry of backup.manifest?.entries ?? []) {
          let candidate = candidates.get(entry.id)
          if (candidate === undefined) {
            candidate = { entry, registered: false, backups: [] }
            candidates.set(entry.id, candidate)
          }
          if (!matchingArtifact(candidate.entry, entry)) throw fail('Previous artifact backup conflicts with the registered id', 'ARTIFACTS_CONFLICT')
          candidate.backups.push(backup)
        }
      }
      const result = { version: 1, entries: [], skipped: [] }
      const copies = []
      const sources = []
      const validated = new Map()
      try {
        for (const { entry, registered, backups } of candidates.values()) {
          let source
          let checkSource
          let fromRegistered = false
          if (registered) {
            try {
              source = await objectPath(paths, sessionId, entry)
              await lstat(source, { bigint: true })
              checkSource = () => objectPath(paths, sessionId, entry)
              fromRegistered = true
            } catch (error) {
              if (!missing(error)) throw error
              source = undefined
            }
          }
          if (source === undefined && backups.length > 0) {
            const previous = backups[0]
            let previousRoot = validated.get(previous)
            if (previousRoot === undefined) {
              previousRoot = await backupRoot(previous.path)
              await validateArtifactBackup(previousRoot, previous.manifest)
              validated.set(previous, previousRoot)
            }
            source = await backupPath(previousRoot, entry)
            checkSource = () => backupPath(previousRoot, entry)
          }
          if (source === undefined) {
            result.skipped.push({ id: entry.id, name: entry.name, reason: 'Registered artifact is missing and has no previous backup copy' })
            continue
          }
          await directory(root, false)
          await childDirectory(root, ARTIFACT_BACKUP_DIRECTORY, true)
          const target = await backupPath(root, entry)
          const expected = fromRegistered ? entry : { ...backupMetadata(entry), stat: snapshot(await lstat(source, { bigint: true })) }
          const copied = await copyVerifiedFile(source, expected, checkSource, target, () => backupPath(root, entry))
          sources.push({ path: source, entry: expected, check: checkSource })
          copies.push({ path: target, entry: copied })
          result.entries.push(backupMetadata(entry))
        }
        for (const source of sources) await verifiedFile(source.path, source.entry, source.check)
        if (paths !== null) await expectLedger(paths, sessionId, ledger?.stat ?? null)
        await validateArtifactBackup(root, result)
        return result
      } catch (error) {
        const errors = [error]
        for (const copy of copies.reverse()) {
          try { await removeCopiedFile(copy.path, copy.entry, () => backupPath(root, copy.entry)) }
          catch (rollback) { errors.push(rollback) }
        }
        if (errors.length > 1) throw new AggregateError(errors, 'Artifact backup failed and changed copies were retained')
        throw error
      }
    }
    return await this.run(false, () => capture(null), capture, false)
  }

  async validateBackup(sessionId, backupDir, payload) {
    sessionIdOf(sessionId)
    const manifest = backupManifest(payload)
    if (manifest === null) return
    await validateArtifactBackup(await backupRoot(backupDir), manifest)
  }

  /** Restore only after every source, ledger entry, and destination passed preflight. */
  async restoreBackup(sessionId, backupDir, payload, options = {}) {
    sessionIdOf(sessionId)
    if (options === null || typeof options !== 'object' || Array.isArray(options)) throw fail('Artifact restore options must be an object', 'ARTIFACTS_INVALID')
    const prepareRollback = options.prepareRollback
    if (prepareRollback !== undefined && typeof prepareRollback !== 'function') throw fail('prepareRollback must be a function', 'ARTIFACTS_INVALID')
    const manifest = backupManifest(payload)
    if (manifest === null) return { restored: 0, existing: 0, rollback: async () => {} }
    const root = await backupRoot(backupDir)
    await validateArtifactBackup(root, manifest)
    if (manifest.entries.length === 0) return { restored: 0, existing: 0, rollback: async () => {} }
    return await this.run(true, () => undefined, async paths => {
      const previous = await readLedger(paths, sessionId)
      const originals = new Map((previous?.value.entries ?? []).map(entry => [entry.id, entry]))
      const backedUp = new Map(manifest.entries.map(entry => [entry.id, entry]))
      const missingOriginals = new Set()
      for (const entry of originals.values()) {
        const backup = backedUp.get(entry.id)
        if (backup !== undefined && !matchingArtifact(entry, backup)) throw fail('An existing artifact id conflicts with the backup', 'ARTIFACTS_CONFLICT')
        try { await verifiedEntry(paths, sessionId, entry) }
        catch (error) {
          // Cleanup may have unlinked the object before ledger publication
          // failed. Only its exact verified backup can replace this stale stat.
          if (!missing(error) || backup === undefined) throw error
          missingOriginals.add(entry.id)
        }
      }
      const session = inside(paths.objects, join(paths.objects, sessionId))
      try { await directory(session) } catch (error) { if (!missing(error)) throw error }
      const additions = []
      let existing = 0
      for (const entry of manifest.entries) {
        const current = originals.get(entry.id)
        if (current !== undefined) {
          if (missingOriginals.has(entry.id)) additions.push(entry)
          else existing += 1
        } else {
          const target = inside(session, join(session, `${entry.id}-${entry.name}`))
          try {
            await lstat(target, { bigint: true })
            throw fail('An unregistered artifact already occupies the restore path', 'ARTIFACTS_CONFLICT')
          } catch (error) { if (!missing(error)) throw error }
          additions.push(entry)
        }
      }
      await expectLedger(paths, sessionId, previous?.stat ?? null)
      const state = { created: [], completed: new Set(), next: undefined, published: false, ledger: undefined, baseline: previous?.stat ?? null, active: true }
      const rollbackNow = async currentPaths => {
        if (!state.active) return
        let current
        if (state.published) {
          current = await readLedger(currentPaths, sessionId)
          if (current === null || JSON.stringify(current.value) !== JSON.stringify(state.next)
            || (state.ledger !== undefined && !same(state.ledger.stat, current.stat))) throw fail('Restored artifact ledger changed; rollback refused', 'ARTIFACTS_CONFLICT')
        } else await expectLedger(currentPaths, sessionId, state.baseline)
        // Keep the original creation count, but do not re-prepare or verify
        // objects a partially completed rollback has already removed.
        const pending = state.created.filter(entry => !state.completed.has(entry.id))
        const rollbackChecks = new Map()
        if (prepareRollback !== undefined) {
          for (const entry of pending) {
            // Prepare at rollback time: another Session may have adopted an
            // already published object while the outer restore was running.
            const ticket = await prepareRollback(await objectPath(currentPaths, sessionId, entry))
            if (ticket === null || typeof ticket !== 'object' || Array.isArray(ticket)) throw fail('Invalid artifact rollback protection ticket', 'ARTIFACTS_INVALID')
            if (ticket.reason !== undefined) throw fail(`Restored artifact retained during rollback: ${String(ticket.reason?.reason ?? ticket.reason)}`, 'ARTIFACTS_CONFLICT')
            if (typeof ticket.check !== 'function') throw fail('Artifact rollback references could not be verified; restored files retained', 'ARTIFACTS_CONFLICT')
            rollbackChecks.set(entry.id, ticket.check)
          }
        }
        for (const entry of pending) await verifiedEntry(currentPaths, sessionId, entry)
        // Refuse before reverting the ledger if any preparation or subsequent
        // asynchronous identity check invalidated an earlier reference proof.
        for (const check of rollbackChecks.values()) check()
        const errors = []
        if (state.published) {
          try {
            if (previous === null) {
              await unlink(await expectLedger(currentPaths, sessionId, current.stat))
              state.baseline = null
              await syncDirectory(currentPaths.registry)
            } else state.baseline = (await writeLedger(currentPaths, previous.value, current.stat)).stat
          } catch (error) {
            // A failed directory fsync can follow a successful unlink/rename.
            // Prove publication was undone before removing now-unregistered copies.
            const reverted = await readLedger(currentPaths, sessionId)
            if (previous === null ? reverted !== null : reverted === null || JSON.stringify(reverted.value) !== JSON.stringify(previous.value)) throw error
            state.baseline = reverted?.stat ?? null
            errors.push(error)
          }
          state.published = false
        }
        for (const entry of [...pending].reverse()) {
          try {
            await removeEntry(currentPaths, sessionId, entry, { rollback: true, checkReferences: rollbackChecks.get(entry.id) })
            state.completed.add(entry.id)
          } catch (error) {
            if (error.artifactUnlinked === true) state.completed.add(entry.id)
            errors.push(error)
          }
        }
        state.active = state.completed.size < state.created.length
        if (errors.length > 0) throw new AggregateError(errors, 'Artifact restore rollback reported an error')
      }
      try {
        if (additions.length > 0) await childDirectory(paths.objects, sessionId, true)
        for (const entry of additions) {
          const source = await backupPath(root, entry)
          const target = await objectPath(paths, sessionId, entry)
          const copied = await copyVerifiedFile(source, entry, () => backupPath(root, entry), target, () => objectPath(paths, sessionId, entry))
          state.created.push({ id: entry.id, name: entry.name, bytes: entry.bytes, sha256: entry.sha256, stat: copied.stat })
        }
        const nextEntries = new Map(originals)
        for (const entry of state.created) nextEntries.set(entry.id, entry)
        for (const entry of nextEntries.values()) await verifiedEntry(paths, sessionId, entry)
        if (state.created.length > 0 || previous?.value.pending) {
          state.next = { version: 1, sessionId, pending: false, entries: [...nextEntries.values()] }
          state.ledger = await writeLedger(paths, state.next, previous?.stat ?? null, () => { state.published = true })
        }
        return {
          restored: state.created.length, existing,
          rollback: async () => {
            if (!state.active) return
            await this.run(false, () => { throw fail('Artifact store disappeared before rollback') }, rollbackNow)
          },
        }
      } catch (error) {
        try { await rollbackNow(paths) }
        catch (rollback) { throw new AggregateError([error, rollback], 'Artifact restore failed and rollback could not complete') }
        throw error
      }
    })
  }

  async has(sessionId) {
    sessionIdOf(sessionId)
    return await this.run(false, () => false, async paths => (await readLedger(paths, sessionId))?.value.entries.length > 0)
  }

  /** Revoke an older cleanup intent left in a legacy ledger. */
  async cancelPending(sessionId) {
    sessionIdOf(sessionId)
    return await this.run(false, () => undefined, async paths => {
      const ledger = await readLedger(paths, sessionId)
      if (ledger !== null && ledger.value.pending) {
        await writeLedger(paths, { ...ledger.value, pending: false }, ledger.stat)
      }
    })
  }

  /** Ledger-only logical totals; neither object validation nor discovery expands ownership. */
  async inventory({ onError } = {}) {
    if (onError !== undefined && typeof onError !== 'function') {
      throw fail('onError must be a function', 'ARTIFACTS_INVALID')
    }
    return await this.run(false, () => [], async paths => {
      const result = []
      for (const file of (await readdir(paths.registry)).sort()) {
        if (!file.endsWith('.json')) continue
        const sessionId = file.slice(0, -5)
        try { sessionIdOf(sessionId) } catch { continue }
        try {
          const ledger = await readLedger(paths, sessionId)
          if (ledger === null) continue
          const bytes = ledger.value.entries.reduce((total, entry) => total + entry.bytes, 0)
          if (!Number.isSafeInteger(bytes)) throw fail('Artifact inventory byte total is too large')
          result.push({ sessionId, pending: ledger.value.pending, count: ledger.value.entries.length, bytes })
        } catch (error) {
          if (onError === undefined) throw error
          onError({ sessionId, code: error?.code ?? 'ARTIFACTS_INVALID', reason: String(error?.message ?? error) })
        }
      }
      return result
    }, false)
  }

  async planSessionTrash(sessionId) {
    sessionIdOf(sessionId)
    return await this.run(false, () => [], async paths => {
      const ledger = await readLedger(paths, sessionId)
      if (ledger === null) return []
      const result = []
      for (const entry of ledger.value.entries) {
        result.push(await verifiedEntry(paths, sessionId, entry, async path => ({
          id: entry.id, path, info: await lstat(path, { bigint: true }),
        })))
      }
      await expectLedger(paths, sessionId, ledger.stat)
      return result
    }, false)
  }

  /** Renew the ctime changed by a journaled rename of this exact object. */
  async refreshSessionTrashIdentity(sessionId, moves) {
    sessionIdOf(sessionId)
    if (moves.length === 0) return
    await this.run(false, () => { throw fail('Artifact ledger is missing') }, async paths => {
      const ledger = await readLedger(paths, sessionId)
      const candidates = new Map(moves.map(move => [move.artifactId, move]))
      const stable = STAT_FIELDS.filter(key => key !== 'ctimeNs')
      let changed = false
      for (const entry of ledger?.value.entries ?? []) {
        const candidate = candidates.get(entry.id)
        if (!candidate) continue
        const path = await objectPath(paths, sessionId, entry)
        if (path !== candidate.path || !stable.filter(key => key !== 'birthtimeNs').every(key => entry.stat[key] === candidate.stamp[key])) {
          throw fail('Artifact ledger no longer matches the moved object')
        }
        const info = await lstat(path, { bigint: true })
        if (!stable.every(key => entry.stat[key] === String(info[key]))) throw fail('Restored artifact identity changed')
        const updated = snapshot(info)
        await verifiedEntry(paths, sessionId, { ...entry, stat: updated })
        changed ||= !same(entry.stat, info)
        entry.stat = updated
        candidates.delete(entry.id)
      }
      if (candidates.size) throw fail('Restored artifact was not found in its ledger')
      if (changed) await writeLedger(paths, ledger.value, ledger.stat)
    }, false)
  }

  /** Only recorded objects are inspected; an optional id avoids hashing unrelated entries. */
  async files(sessionId, { id } = {}) {
    sessionIdOf(sessionId)
    if (id !== undefined && typeof id !== 'string') throw fail('Artifact id must be a string', 'ARTIFACTS_INVALID')
    return await this.run(false, () => [], async paths => {
      const ledger = await readLedger(paths, sessionId)
      if (ledger === null) return []
      const result = []
      for (const entry of ledger.value.entries) {
        if (id !== undefined && entry.id !== id) continue
        const canonical = inside(paths.objects, join(paths.objects, sessionId, `${entry.id}-${entry.name}`))
        const item = {
          id: entry.id, name: entry.name, kind: 'artifact', bytes: entry.bytes,
          sha256: entry.sha256, paths: [canonical], available: false,
          status: ledger.value.pending ? 'pending' : 'registered',
        }
        try {
          item.paths = [await verifiedEntry(paths, sessionId, entry)]
          item.available = true
        } catch (error) {
          item.status = missing(error) ? 'missing' : 'unsafe'
          item.reason = String(error?.message ?? error)
        }
        result.push(item)
      }
      return result
    }, false)
  }

  /**
   * Remove only explicitly selected registered objects without changing the
   * ledger's cleanup-pending intent. Unselected entries and unsafe selections
   * remain untouched; a missing file only clears its stale selected entry.
   */
  async removeSelected(sessionId, ids, options = {}) {
    sessionIdOf(sessionId)
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !ID.test(id)) || new Set(ids).size !== ids.length) {
      throw fail('Artifact ids must be unique registered ids', 'ARTIFACTS_INVALID')
    }
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw fail('Artifact removal options must be an object', 'ARTIFACTS_INVALID')
    }
    const preflight = options.preflight ?? false
    if (typeof preflight !== 'boolean') throw fail('preflight must be a boolean', 'ARTIFACTS_INVALID')
    const checkReferences = options.checkReferences
    if (checkReferences !== undefined && typeof checkReferences !== 'function') throw fail('checkReferences must be a function', 'ARTIFACTS_INVALID')
    const requested = new Set(ids)
    return await this.run(false, emptyResult, async paths => {
      const ledger = await readLedger(paths, sessionId)
      if (ledger === null) {
        return { ...emptyResult(), failed: ids.map(id => ({ id, reason: 'Selected artifact is no longer registered' })) }
      }
      const entries = new Map(ledger.value.entries.map(entry => [entry.id, entry]))
      const result = { ...emptyResult(), missing: 0 }
      const retained = new Set()
      let changed = false
      for (const id of ids) {
        const entry = entries.get(id)
        if (!entry) {
          result.failed.push({ id, reason: 'Selected artifact is no longer registered' })
          continue
        }
        try {
          if (preflight) {
            try {
              await verifiedEntry(paths, sessionId, entry, path => access(dirname(path), constants.W_OK | constants.X_OK))
              result.ready = (result.ready ?? 0) + 1
            } catch (error) {
              if (!missing(error)) throw error
              result.missing += 1
            }
            continue
          }
          if (await removeEntry(paths, sessionId, entry, { verifyBackup: options.verifyBackup, checkReferences, trashItem: options.trashItem })) {
            result.removed += 1
            result.bytes += entry.bytes
          } else result.missing += 1
          changed = true
        } catch (error) {
          if (error.artifactUnlinked === true) {
            result.removed += 1
            result.bytes += entry.bytes
            changed = true
          } else retained.add(id)
          result.failed.push({ id, reason: String(error?.message ?? error) })
        }
      }
      result.retained = retained.size
      if (changed) {
        const remaining = ledger.value.entries.filter(entry => !requested.has(entry.id) || retained.has(entry.id))
        try {
          if (remaining.length === 0) {
            await unlink(await expectLedger(paths, sessionId, ledger.stat))
            await syncDirectory(paths.registry)
          } else await writeLedger(paths, { ...ledger.value, entries: remaining }, ledger.stat)
        } catch (error) {
          result.failed.push({ id: sessionId, code: error?.code ?? 'ARTIFACTS_LEDGER_UPDATE_FAILED', reason: String(error?.message ?? error) })
        }
      }
      return result
    }, false)
  }

}
