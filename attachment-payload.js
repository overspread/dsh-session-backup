/**
 * Self-contained backup/restore of DSH's content-addressed upload objects.
 *
 * This module deliberately does not own the live attachment backend. It only
 * reads the references present in a copied Session log and copies the public
 * object bytes into a backup payload. Restoring creates canonical objects and
 * file-name aliases without touching the user's original files.
 */
import { constants, lstatSync, unlinkSync } from 'node:fs'
import { lstat, mkdir, open, readdir, rm, link, unlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import * as zlib from 'node:zlib'
import { StringDecoder } from 'node:string_decoder'
import { pipeline } from 'node:stream/promises'

export const ATTACHMENT_BACKUP_DIRECTORY = '.attachment-files'

const HASH = /^[a-f0-9]{64}$/u
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const LOG = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/u
const MAX_LINE = 64 * 1024 * 1024
const MAX_NODES = 250000
const MAX_ENTRIES = 100000
const INTERNAL_PAYLOAD_DIRECTORIES = new Set([ATTACHMENT_BACKUP_DIRECTORY, '.generated-files', '.artifact-files'])
const ALLOWED_ENTRY_KEYS = ['id', 'kind', 'sha256', 'bytes', 'payload', 'aliases']

const sameStable = (left, right) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => left?.[key] === right?.[key])

const missing = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
const invalid = message => Object.assign(new Error(message), { code: 'ATTACHMENT_PAYLOAD_INVALID', status: 400 })
const unsafe = message => Object.assign(new Error(message), { code: 'ATTACHMENT_PAYLOAD_UNSAFE', status: 409 })
const changed = message => Object.assign(new Error(message), { code: 'ATTACHMENT_PAYLOAD_CHANGED', status: 409 })
const conflict = message => Object.assign(new Error(message), { code: 'ATTACHMENT_PAYLOAD_CONFLICT', status: 409 })
const isText = value => typeof value === 'string' && value !== '' && !/[\u0000-\u001f\u007f]/u.test(value)

function absoluteDirectory(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || !isAbsolute(value) || resolve(value) !== value) {
    throw invalid(`${label} must be an absolute normalized path`)
  }
  return value
}

function within(root, target, strict = true) {
  const rel = relative(resolve(root), resolve(target))
  if ((strict && rel === '') || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return true
}

async function statOrNull(path) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) { if (missing(error)) return null; throw error }
}

async function privateDirectory(path, { allowMissing = false, create = false, private: requirePrivate = true } = {}) {
  const target = absoluteDirectory(path, 'directory')
  const parent = dirname(target)
  if (create) {
    await ensureDirectories(parent)
    try { await mkdir(target, { mode: 0o700 }) }
    catch (error) { if (error?.code !== 'EEXIST') throw error }
  }
  const info = await statOrNull(target)
  if (info === null) {
    if (allowMissing) return false
    throw Object.assign(new Error(`Missing directory: ${target}`), { code: 'ENOENT' })
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe(`Directory is not a real directory: ${target}`)
  if (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid())) throw unsafe(`Directory is not owned by this user: ${target}`)
  if (requirePrivate && (info.mode & 0o077n) !== 0n) throw unsafe(`Directory is not private: ${target}`)
  return true
}

async function ensureDirectories(path) {
  const target = absoluteDirectory(path, 'parent directory')
  const root = resolve(target).split(sep)[0] === '' ? sep : resolve(target).slice(0, resolve(target).indexOf(sep) + 1)
  let current = root
  const parts = relative(root, target).split(sep).filter(Boolean)
  for (const part of parts) {
    current = join(current, part)
    const info = await statOrNull(current)
    if (info === null) {
      await mkdir(current, { mode: 0o700 })
      continue
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe(`Directory component is unsafe: ${current}`)
  }
}

async function checkChain(root, target, { allowMissing = false } = {}) {
  const base = absoluteDirectory(root, 'root')
  const path = absoluteDirectory(target, 'target')
  if (!within(base, path, false)) throw unsafe(`Path escapes managed root: ${path}`)
  let current = base
  const baseInfo = await statOrNull(current)
  if (baseInfo === null) {
    if (allowMissing) return false
    throw Object.assign(new Error(`Missing path component: ${current}`), { code: 'ENOENT' })
  }
  if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) throw unsafe(`Managed path component is unsafe: ${current}`)
  if (typeof process.getuid === 'function' && baseInfo.uid !== BigInt(process.getuid())) throw unsafe(`Managed root is not owned by this user: ${current}`)
  const parts = relative(base, path).split(sep).filter(Boolean)
  for (const part of parts) {
    current = join(current, part)
    const info = await statOrNull(current)
    if (info === null) {
      if (allowMissing) return false
      throw Object.assign(new Error(`Missing path component: ${current}`), { code: 'ENOENT' })
    }
    if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe(`Managed path component is unsafe: ${current}`)
    if (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid())) throw unsafe(`Managed path component is not owned by this user: ${current}`)
  }
  return true
}

async function chooseAttachmentRoot(home, _storagesRoot, { create = false } = {}) {
  void create
  const base = absoluteDirectory(home, 'home')
  // DSH's local attachment provider fixes this layout to <home>/attachments/v1.
  // The second argument is intentionally ignored: index.js also uses the name
  // `storagesRoot` for the unrelated projection-cache root.
  return join(base, 'attachments', 'v1')
}

function canonicalPath(root, entry) {
  return join(root, entry.kind === 'image' ? 'objects' : 'file-objects', entry.sha256.slice(0, 2), entry.sha256)
}
function aliasesDirectory(root, entry) {
  return join(root, 'files', entry.sha256.slice(0, 2), entry.sha256)
}

function utf8Prefix(value, maxBytes) {
  let bytes = 0
  let prefix = ''
  for (const character of value) {
    const size = Buffer.byteLength(character)
    if (bytes + size > maxBytes) break
    prefix += character
    bytes += size
  }
  return prefix
}

const WINDOWS_DEVICE_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu
function isWindowsDeviceName(name) {
  const dot = name.indexOf('.')
  const stem = (dot < 0 ? name : name.slice(0, dot)).replace(/[. ]+$/u, '')
  return WINDOWS_DEVICE_NAME.test(stem)
}

function fileLeafName(value) {
  if (value === undefined) return 'file'
  const raw = String(value)
  let clean = raw.slice(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1)
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim()
    .replace(/[. ]+$/u, '')
  if (isWindowsDeviceName(clean)) clean = `_${clean}`
  clean = utf8Prefix(clean, 255).replace(/[. ]+$/u, '')
  return clean === '' || clean === '.' || clean === '..' ? 'file' : clean
}

function validName(name) {
  return typeof name === 'string' && isText(name) && name === fileLeafName(name)
}

function encodedName(name) {
  return createHash('sha256').update(name, 'utf8').digest('hex')
}

function payloadName(entry) {
  return `${entry.kind}-${entry.sha256}`
}
function attachmentId(kind, sha256) { return `${kind}:${sha256}` }

function classify(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (typeof value.attachmentId !== 'string' || !value.attachmentId.startsWith('sha256:')) return undefined
  const sha256 = value.attachmentId.slice(7)
  if (!HASH.test(sha256) || !Number.isSafeInteger(value.bytes) || value.bytes < 0) return undefined
  const image = typeof value.mediaType === 'string' && value.mediaType.startsWith('image/')
    && Number.isSafeInteger(value.width) && value.width > 0
    && Number.isSafeInteger(value.height) && value.height > 0
  if (image) return { kind: 'image', sha256, bytes: value.bytes, name: undefined }
  if (validName(value.name)) return { kind: 'file', sha256, bytes: value.bytes, name: value.name }
  return undefined
}

function collectValue(value, target) {
  if (!value || typeof value !== 'object' || Array.isArray(value) && value.length === 0) {
    // Arrays are traversed below; primitive values have no references.
    if (!value || typeof value !== 'object') return
  }
  if (Array.isArray(value)) {
    for (const child of value) collectValue(child, target)
    return
  }
  const ref = classify(value)
  if (ref !== undefined) {
    const key = attachmentId(ref.kind, ref.sha256)
    let item = target.get(key)
    if (item === undefined) {
      item = { kind: ref.kind, sha256: ref.sha256, bytes: ref.bytes, names: new Set() }
      target.set(key, item)
    } else if (item.bytes !== ref.bytes) throw changed(`Attachment ${key} has conflicting byte counts`)
    if (ref.name !== undefined) item.names.add(ref.name)
  }
  for (const child of Object.values(value)) collectValue(child, target)
}

async function scanLog(path, refs) {
  const before = await statOrNull(path)
  if (before === null) throw Object.assign(new Error(`Missing session log: ${path}`), { code: 'ENOENT' })
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n) throw unsafe(`Unsafe session log: ${path}`)
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    const opened = await handle.stat({ bigint: true })
    if (!sameStable(opened, before)) throw changed(`Session log changed while opening: ${path}`)
    const decoder = new StringDecoder('utf8')
    let pending = ''
    const consume = text => {
      pending += text
      let cut
      while ((cut = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, cut)
        pending = pending.slice(cut + 1)
        if (line.length > MAX_LINE) throw invalid('Session log record is too large')
        if (line.trim() === '') continue
        let value
        try { value = JSON.parse(line) } catch (error) { throw invalid(`Invalid Session log JSON: ${String(error?.message ?? error)}`) }
        collectValue(value, refs)
      }
      if (pending.length > MAX_LINE) throw invalid('Session log record is too large')
    }
    const sink = async source => { for await (const bytes of source) consume(decoder.write(bytes)); consume(decoder.end()) }
    const source = handle.createReadStream({ autoClose: false })
    if (path.endsWith('.zstd')) {
      if (typeof zlib.createZstdDecompress !== 'function') throw invalid('This Node runtime cannot inspect zstd Session logs')
      await pipeline(source, zlib.createZstdDecompress(), sink)
    } else await pipeline(source, sink)
    if (pending.trim() !== '') throw invalid(`Session log has an incomplete final record: ${path}`)
    const after = await handle.stat({ bigint: true })
    const final = await lstat(path, { bigint: true })
    if (!sameStable(after, before) || !sameStable(final, before)) throw changed(`Session log changed while reading: ${path}`)
  } finally { await handle.close() }
}

async function scanSessionTree(sessionDirectory) {
  const root = absoluteDirectory(sessionDirectory, 'sessionDirectory')
  await checkChain(root, root)
  const refs = new Map()
  const pending = [root]
  let visited = 0
  while (pending.length > 0) {
    const directory = pending.pop()
    await checkChain(root, directory)
    const info = await lstat(directory, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe(`Unsafe Session directory: ${directory}`)
    const entries = await readdir(directory, { withFileTypes: true })
    if (++visited > MAX_NODES) throw invalid('Session directory tree is too large')
    for (const entry of entries) {
      if (INTERNAL_PAYLOAD_DIRECTORIES.has(entry.name)) continue
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) throw unsafe(`Linked Session entry: ${path}`)
      if (entry.isDirectory()) pending.push(path)
      else if (entry.isFile() && LOG.test(entry.name)) await scanLog(path, refs)
    }
  }
  if (refs.size > MAX_ENTRIES) throw invalid('Session references too many attachments')
  return refs
}

function regular(info, label, { allowLinks = false } = {}) {
  if (!info || !info.isFile() || info.isSymbolicLink() || (!allowLinks && info.nlink !== 1n)) throw unsafe(`${label} is not a private regular file`)
  if (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid())) throw unsafe(`${label} is not owned by this user`)
  if ((info.mode & 0o077n) !== 0n) throw unsafe(`${label} is not private`)
}

async function hashFile(path, expectedBytes = undefined, expectedHash = undefined, { allowLinks = false } = {}) {
  const before = await statOrNull(path)
  if (before === null) return null
  regular(before, `Attachment ${path}`, { allowLinks })
  if (expectedBytes !== undefined && before.size !== BigInt(expectedBytes)) throw changed(`Attachment size changed: ${path}`)
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    const opened = await handle.stat({ bigint: true })
    regular(opened, `Attachment ${path}`, { allowLinks })
    if (!sameStable(opened, before)) throw changed(`Attachment changed while opening: ${path}`)
    const digest = createHash('sha256')
    let bytes = 0
    for await (const chunk of handle.createReadStream({ autoClose: false })) { digest.update(chunk); bytes += chunk.length }
    const sha256 = digest.digest('hex')
    const after = await handle.stat({ bigint: true })
    const final = await lstat(path, { bigint: true })
    if (!sameStable(after, before) || !sameStable(final, before)) throw changed(`Attachment changed while reading: ${path}`)
    if (expectedBytes !== undefined && bytes !== expectedBytes) throw changed(`Attachment byte count changed: ${path}`)
    if (expectedHash !== undefined && sha256 !== expectedHash) throw changed(`Attachment hash changed: ${path}`)
    return { bytes, sha256, dev: before.dev, ino: before.ino, size: before.size, mode: before.mode }
  } finally { await handle.close() }
}

async function copyVerified(source, destination, expectedBytes, expectedHash) {
  const content = await readFileVerified(source, expectedBytes, expectedHash)
  await ensureDirectories(dirname(destination))
  const existing = await statOrNull(destination)
  if (existing !== null) throw conflict(`Backup payload already exists: ${destination}`)
  await writeFile(destination, content, { mode: 0o600, flag: 'wx' })
  try {
    await hashFile(destination, expectedBytes, expectedHash)
  } catch (error) {
    await unlink(destination).catch(() => {})
    throw error
  }
}

async function readFileVerified(path, expectedBytes, expectedHash, { allowLinks = true } = {}) {
  const before = await statOrNull(path)
  if (before === null) throw Object.assign(new Error(`Missing attachment: ${path}`), { code: 'ENOENT' })
  regular(before, `Attachment ${path}`, { allowLinks })
  if (before.size !== BigInt(expectedBytes)) throw changed(`Attachment size differs: ${path}`)
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    const opened = await handle.stat({ bigint: true })
    regular(opened, `Attachment ${path}`, { allowLinks })
    if (!sameStable(opened, before)) throw changed(`Attachment changed while opening: ${path}`)
    const bytes = await handle.readFile()
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const after = await handle.stat({ bigint: true })
    const final = await lstat(path, { bigint: true })
    if (!sameStable(after, before) || !sameStable(final, before)) throw changed(`Attachment changed while reading: ${path}`)
    if (bytes.length !== expectedBytes || sha256 !== expectedHash) throw changed(`Attachment content differs: ${path}`)
    return bytes
  } finally { await handle.close() }
}

function manifestEntry(ref) {
  const names = [...ref.names].sort()
  return {
    id: attachmentId(ref.kind, ref.sha256), kind: ref.kind, sha256: ref.sha256, bytes: ref.bytes,
    payload: `${ATTACHMENT_BACKUP_DIRECTORY}/${payloadName(ref)}`,
    aliases: names.map(name => ({ name, payload: `${ATTACHMENT_BACKUP_DIRECTORY}/${payloadName(ref)}--${encodedName(name)}` })),
  }
}

function validateManifestShape(manifest) {
  if (manifest === undefined) return { legacy: true, entries: [] }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)
    || manifest.version !== 1 || !Array.isArray(manifest.entries)
    || Object.keys(manifest).some(key => !['version', 'entries'].includes(key))) throw invalid('Invalid attachment-files manifest')
  if (manifest.entries.length > MAX_ENTRIES) throw invalid('Attachment-files manifest has too many entries')
  const ids = new Set()
  const payloads = new Set()
  const entries = []
  for (const entry of manifest.entries) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)
      || Object.keys(entry).length !== ALLOWED_ENTRY_KEYS.length || ALLOWED_ENTRY_KEYS.some(key => !Object.hasOwn(entry, key))
      || !['image', 'file'].includes(entry.kind) || typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)
      || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0 || entry.id !== attachmentId(entry.kind, entry.sha256)
      || ids.has(entry.id) || !Array.isArray(entry.aliases)) throw invalid('Invalid attachment-files entry')
    if (entry.kind === 'image' && entry.aliases.length !== 0) throw invalid('Image attachment cannot carry file aliases')
    const expectedPayload = `${ATTACHMENT_BACKUP_DIRECTORY}/${payloadName(entry)}`
    if (entry.payload !== expectedPayload || payloads.has(entry.payload)) throw invalid('Invalid attachment payload path')
    ids.add(entry.id); payloads.add(entry.payload)
    const aliases = []
    const names = new Set()
    for (const alias of entry.aliases) {
      if (alias === null || typeof alias !== 'object' || Array.isArray(alias)
        || Object.keys(alias).length !== 2 || typeof alias.name !== 'string' || typeof alias.payload !== 'string'
        || !validName(alias.name) || names.has(alias.name)) throw invalid('Invalid attachment alias')
      const expected = `${ATTACHMENT_BACKUP_DIRECTORY}/${payloadName(entry)}--${encodedName(alias.name)}`
      if (alias.payload !== expected || payloads.has(alias.payload)) throw invalid('Invalid attachment alias payload path')
      names.add(alias.name); payloads.add(alias.payload); aliases.push({ name: alias.name, payload: alias.payload })
    }
    entries.push({ id: entry.id, kind: entry.kind, sha256: entry.sha256, bytes: entry.bytes, payload: entry.payload, aliases })
  }
  return { legacy: false, entries, payloads }
}

function assertReferenceCoverage(refs, state) {
  const expected = new Map(state.entries.map(entry => [entry.id, entry]))
  if (refs.size !== expected.size) throw invalid('Attachment manifest does not match Session log references')
  for (const [id, ref] of refs) {
    const entry = expected.get(id)
    if (entry === undefined || entry.bytes !== ref.bytes) throw invalid(`Attachment manifest does not cover ${id}`)
    const names = [...ref.names].sort()
    const aliases = entry.aliases.map(alias => alias.name).sort()
    if (names.length !== aliases.length || names.some((name, index) => name !== aliases[index])) {
      throw invalid(`Attachment manifest aliases do not match Session log references for ${id}`)
    }
  }
}

async function validatePayloadMembers(backupDirectory, state) {
  const root = absoluteDirectory(backupDirectory, 'backupDirectory')
  const payloadRoot = join(root, ATTACHMENT_BACKUP_DIRECTORY)
  if (state.entries.length === 0) {
    const info = await statOrNull(payloadRoot)
    if (info !== null) {
      if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe('Attachment payload directory is unsafe')
      const members = await readdir(payloadRoot)
      if (members.length !== 0) throw invalid('Empty attachment manifest has payload members')
    }
    return
  }
  await checkChain(root, payloadRoot)
  const members = await readdir(payloadRoot, { withFileTypes: true })
  const expected = new Set([...state.payloads].map(value => basename(value)))
  if (members.length !== expected.size || members.some(member => !expected.has(member.name) || member.isSymbolicLink() || !member.isFile())) {
    throw invalid('Attachment payload contains unexpected or missing members')
  }
  for (const entry of state.entries) {
    if (await hashFile(join(root, entry.payload), entry.bytes, entry.sha256) === null) throw invalid(`Missing attachment payload: ${entry.payload}`)
    for (const alias of entry.aliases) {
      if (await hashFile(join(root, alias.payload), entry.bytes, entry.sha256) === null) throw invalid(`Missing attachment alias payload: ${alias.payload}`)
    }
  }
}

/** Capture referenced public attachment objects into a backup payload. */
export function captureAttachmentPayload(sessionDirectory, backupDirectory, options = {}) {
  return captureTrashAttachments(sessionDirectory, backupDirectory, options, [])
}

// Only the trash transaction supplies omissions, never a backup manifest or
// a client-provided list. Match each one to the copied log before filtering.
function excludeReviewedUploads(refs, omitted) {
  for (const { id, bytes, reason } of omitted) {
    const ref = refs.get(id)
    if (!ref || ref.bytes !== bytes || reason !== 'missing-upload') throw changed('Missing upload review differs from the session log')
    refs.delete(id)
  }
}

export async function captureTrashAttachments(sessionDirectory, backupDirectory, { home, storagesRoot }, omitted) {
  const session = absoluteDirectory(sessionDirectory, 'sessionDirectory')
  const backup = absoluteDirectory(backupDirectory, 'backupDirectory')
  const base = absoluteDirectory(home, 'home')
  await checkChain(base, session)
  await checkChain(base, backup)
  const refs = await scanSessionTree(session)
  excludeReviewedUploads(refs, omitted)
  const root = await chooseAttachmentRoot(base, storagesRoot)
  const entries = [...refs.values()].map(manifestEntry).sort((left, right) => left.id.localeCompare(right.id))
  const manifest = { version: 1, entries }
  if (entries.length === 0) return manifest
  await privateDirectory(root, { private: false })
  for (const entry of entries) {
    const canonical = canonicalPath(root, entry)
    await checkChain(root, dirname(canonical))
    const canonicalInfo = await hashFile(canonical, entry.bytes, entry.sha256, { allowLinks: true })
    if (canonicalInfo === null) throw changed(`Missing attachment canonical object: ${canonical}`)
    if (entry.kind === 'file') {
      for (const alias of entry.aliases) {
        const source = join(aliasesDirectory(root, entry), alias.name)
        await checkChain(root, dirname(source))
        const aliasInfo = await hashFile(source, entry.bytes, entry.sha256, { allowLinks: true })
        if (aliasInfo === null) throw changed(`Missing attachment alias: ${source}`)
        if (aliasInfo.dev !== canonicalInfo.dev || aliasInfo.ino !== canonicalInfo.ino) throw changed(`Attachment alias is not linked to its canonical object: ${source}`)
      }
    }
  }
  const payloadRoot = join(backup, ATTACHMENT_BACKUP_DIRECTORY)
  const existing = await statOrNull(payloadRoot)
  if (existing !== null) throw conflict('Attachment payload directory already exists')
  await mkdir(payloadRoot, { mode: 0o700 })
  try {
    for (const entry of entries) {
      await copyVerified(canonicalPath(root, entry), join(backup, entry.payload), entry.bytes, entry.sha256)
      for (const alias of entry.aliases) await copyVerified(join(aliasesDirectory(root, entry), alias.name), join(backup, alias.payload), entry.bytes, entry.sha256)
    }
    await validateTrashAttachments(backup, manifest, omitted)
    return manifest
  } catch (error) {
    await rm(payloadRoot, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/** Validate only the backup's manifest and payload bytes; public objects are not read. */
export function validateAttachmentPayload(backupDirectory, manifest) {
  return validateTrashAttachments(backupDirectory, manifest, [])
}

export async function validateTrashAttachments(backupDirectory, manifest, omitted) {
  const state = validateManifestShape(manifest)
  if (state.legacy) return { legacy: true, entries: [] }
  await validatePayloadMembers(backupDirectory, state)
  const refs = await scanSessionTree(absoluteDirectory(backupDirectory, 'backupDirectory'))
  excludeReviewedUploads(refs, omitted)
  assertReferenceCoverage(refs, state)
  return { legacy: false, entries: state.entries }
}

async function ensureManagedRoot(root) {
  await ensureDirectories(root)
  const info = await statOrNull(root)
  if (info === null) throw Object.assign(new Error(`Missing attachment root: ${root}`), { code: 'ENOENT' })
  if (!info.isDirectory() || info.isSymbolicLink()) throw unsafe(`Attachment root is unsafe: ${root}`)
  if (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid())) throw unsafe(`Attachment root is not owned by this user: ${root}`)
  return root
}

async function ensureParent(root, path) {
  if (!within(root, path, false)) throw unsafe(`Attachment path escapes root: ${path}`)
  await ensureDirectories(dirname(path))
  await checkChain(root, dirname(path))
}

async function existingFile(path, bytes, sha256) {
  const info = await statOrNull(path)
  if (info === null) return null
  const result = await hashFile(path, bytes, sha256, { allowLinks: true })
  return { path, ...result }
}

async function removeCreated(created, canRollback, home) {
  const failures = []
  for (const item of [...created].reverse()) {
    try {
      await checkChain(home, dirname(item.path))
      const current = await statOrNull(item.path)
      if (current === null) throw changed(`Created attachment disappeared before rollback: ${item.path}`)
      if (current.dev !== item.dev || current.ino !== item.ino || current.size !== item.size) throw changed(`Created attachment identity changed before rollback: ${item.path}`)
      if (await hashFile(item.path, item.bytes, item.sha256, { allowLinks: true }) === null) throw changed(`Created attachment disappeared before rollback: ${item.path}`)
      // Keep the final path, identity, and admission checks in one synchronous
      // section: a moved parent must never redirect rollback through a symlink.
      let parent = home
      const parents = [parent]
      for (const part of relative(home, dirname(item.path)).split(sep).filter(Boolean)) {
        parent = join(parent, part)
        parents.push(parent)
      }
      for (const path of parents) {
        const info = lstatSync(path, { bigint: true })
        if (!info.isDirectory() || info.isSymbolicLink()
            || (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid()))) {
          throw unsafe(`Managed rollback parent changed: ${path}`)
        }
      }
      if (!sameStable(lstatSync(item.path, { bigint: true }), current)) throw changed(`Created attachment changed before rollback: ${item.path}`)
      if (canRollback !== undefined && canRollback(item.entry) !== true) throw conflict(`Attachment rollback was refused for ${item.entry.kind}:${item.entry.sha256}`)
      unlinkSync(item.path)
    } catch (error) { failures.push(error) }
  }
  if (failures.length > 0) throw new AggregateError(failures, 'Attachment restore rollback could not remove every newly created object')
}

/** Restore canonical objects and file aliases, with an idempotent rollback handle. */
export async function restoreAttachmentPayload(backupDirectory, manifest, { home, storagesRoot, canRollback } = {}) {
  const checked = await validateAttachmentPayload(backupDirectory, manifest)
  if (checked.legacy) return { restored: 0, existing: 0, rollback: async () => {}, legacy: true }
  const state = { legacy: false, entries: checked.entries }
  if (state.entries.length === 0) return { restored: 0, existing: 0, rollback: async () => {} }
  const base = absoluteDirectory(home, 'home')
  const root = await chooseAttachmentRoot(base, storagesRoot, { create: true })
  await ensureManagedRoot(root)
  const plan = []
  for (const entry of state.entries) {
    const canonical = canonicalPath(root, entry)
    await ensureParent(root, canonical)
    const canonicalCurrent = await existingFile(canonical, entry.bytes, entry.sha256)
    const aliases = []
    if (entry.kind === 'file') {
      const dir = aliasesDirectory(root, entry)
      await ensureParent(root, join(dir, 'placeholder'))
      const existingAliases = []
      for (const alias of entry.aliases) {
        const path = join(dir, alias.name)
        if (!within(root, path, true)) throw unsafe(`Attachment alias escapes root: ${path}`)
        const current = await existingFile(path, entry.bytes, entry.sha256)
        if (current !== null) existingAliases.push({ alias, current })
        aliases.push({ alias, path, current })
      }
      const existingInodes = existingAliases.map(({ current }) => `${current.dev}:${current.ino}`)
      if (new Set(existingInodes).size > 1) throw conflict(`File attachment aliases disagree: ${entry.id}`)
      if (canonicalCurrent !== null && existingAliases.some(({ current }) => current.dev !== canonicalCurrent.dev || current.ino !== canonicalCurrent.ino)) {
        throw conflict(`File attachment canonical object and alias disagree: ${entry.id}`)
      }
    }
    plan.push({ entry, canonical, canonicalCurrent, aliases })
  }
  const created = []
  let active = true
  const rollback = async () => {
    if (!active) return
    await removeCreated(created, canRollback, base)
    active = false
  }
  try {
    let restored = 0
    let existing = 0
    for (const item of plan) {
      const { entry, canonical } = item
      let canonicalInfo = item.canonicalCurrent
      let madeForEntry = false
      if (canonicalInfo === null && entry.kind === 'file') {
        const sourceAlias = item.aliases.find(alias => alias.current !== null)
        if (sourceAlias !== undefined) {
          await link(sourceAlias.path, canonical)
          const info = await lstat(canonical, { bigint: true })
          created.push({ path: canonical, dev: info.dev, ino: info.ino, size: info.size, bytes: entry.bytes, sha256: entry.sha256, entry: { kind: entry.kind, sha256: entry.sha256, bytes: entry.bytes } })
          canonicalInfo = { ...sourceAlias.current, dev: info.dev, ino: info.ino }
          madeForEntry = true
        }
      }
      if (canonicalInfo === null) {
        await copyVerified(join(absoluteDirectory(backupDirectory, 'backupDirectory'), entry.payload), canonical, entry.bytes, entry.sha256)
        const info = await lstat(canonical, { bigint: true })
        created.push({ path: canonical, dev: info.dev, ino: info.ino, size: info.size, bytes: entry.bytes, sha256: entry.sha256, entry: { kind: entry.kind, sha256: entry.sha256, bytes: entry.bytes } })
        canonicalInfo = await existingFile(canonical, entry.bytes, entry.sha256)
        madeForEntry = true
      }
      for (const alias of item.aliases) {
        if (alias.current !== null) continue
        await ensureParent(root, alias.path)
        await link(canonical, alias.path)
        const info = await lstat(alias.path, { bigint: true })
        created.push({ path: alias.path, dev: info.dev, ino: info.ino, size: info.size, bytes: entry.bytes, sha256: entry.sha256, entry: { kind: entry.kind, sha256: entry.sha256, bytes: entry.bytes } })
        madeForEntry = true
      }
      if (madeForEntry) restored += 1
      else existing += 1
    }
    return { restored, existing, rollback }
  } catch (error) {
    try { await rollback() } catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Attachment restore failed and rollback could not complete') }
    throw error
  }
}
