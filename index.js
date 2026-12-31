/**
 * Session backup + permanent deletion — Host face.
 *
 * Owns the on-disk backup store (`$DSH_HOME/backups/sessions/<sessionId>/<stamp>-<title>/`),
 * the registered temporary-artifact and upload-candidate ledgers, and their Web GUI routes.
 * Every operation is a plain filesystem routine taking explicit roots, so the
 * tests drive them against a temp directory without booting a profile.
 *
 * A backup includes the session directory and verified payload copies of
 * generated files, registered objects, and content-addressed upload attachments.
 * `backup.json` records their integrity and original locations; old backups
 * without upload payloads retain their original reference-only semantics.
 * Identical contents reuse a stored copy. A delete refreshes the latest backup after stopping
 * work, so a manual backup followed by deletion retains one up-to-date copy.
 *
 * The delete engine (below, `deleteSessionCascade`) reproduces the harness's
 * permanent-deletion cascade as a self-contained plugin, so a profile whose
 * kernel has no `session/deleteSession` (upstream ≥ 0.2.1-alpha.5, rc line)
 * applies an activity gate, backup preflight, optional authorized stop,
 * write-lease probe and strict final backup before purging reminders and
 * removing the durable log. Derived-cache cleanup follows as best effort;
 * cache failures are returned as warnings and can be retried. Cascade steps are probed through
 * `ctx.get()` and feature-detected at call time, so the same file runs on
 * both the local alpha.3 build (richer service APIs) and upstream rc.2.
 */
import { constants, lstatSync, readdirSync, rmSync, rmdirSync } from 'node:fs'
import { copyFile, cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SessionArtifactStore, ARTIFACT_BACKUP_DIRECTORY } from './artifacts.js'
import { AttachmentCleanupStore, attachmentRefs, observeAttachmentUse, missingSessionUpload, planSessionUpload, readSessionUploadReferences, withAttachmentReferences } from './attachments.js'
import { ATTACHMENT_BACKUP_DIRECTORY, captureAttachmentPayload, validateAttachmentPayload, captureTrashAttachments, validateTrashAttachments, restoreAttachmentPayload } from './attachment-payload.js'
import { DeliveredFileStore } from './delivered-files.js'
import { observeGeneratedWrites } from './generated-observer.js'
import { GENERATED_DIRECTORY, captureGeneratedFiles, captureTrashOutputs, trashSourceAbsent, validateGeneratedFiles, restoreGeneratedFiles, writeGeneratedRestoreReceipt, cleanupGeneratedFiles, recordGeneratedRetention, describeGeneratedFiles, inputFileReferences, readGeneratedReferences } from './generated-files.js'
import { OperationStore, serializeOperationError } from './operations.js'
import { BackupPreviewStore } from './backup-previews.js'
import { assertBackupTrashSupported, trashBackupDirectory, trashUserItem } from './backup-trash.js'

import { SessionTrashStore, checkTrashPaths, trashPathPlan, trashStamp } from './session-trash.js'
import { assertTrashFilesystemIdle, trashFilesystem } from './trash-filesystem.js'

export const name = 'session-backup'

/** Validate the plugin's settings without adding a runtime dependency. */
export const Config = {
  '~standard': {
    version: 1,
    vendor: 'dsh-session-backup',
    validate(value = {}) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { issues: [{ message: 'Session backup configuration must be an object' }] }
      }
      if (value.home !== undefined && (typeof value.home !== 'string' || value.home.trim() === '')) {
        return { issues: [{ message: 'home must be a nonempty path', path: ['home'] }] }
      }
      return { value: { ...value } }
    },
  },
}

/**
 * Hard dependency: the connection service owns the Web fetch registry.
 * `sessionQuery`, `sessions`, and `workspaceRegistry` are read through
 * `ctx.get()` instead, so a profile without them degrades (backups still
 * happen, titles fall back to the directory stamp, restore skips the
 * re-attachment) rather than refusing to activate.
 */
export const inject = ['connection', 'tools']

/** Absolute registration path; the browser addresses the same route document-relative. */
const API_PATH = '/api/session.backup'
const CLEANUP_FILE_SOURCES = Object.freeze(['artifacts', 'attachments', 'delivered'])
const cleanupRowsFingerprint = (rows, source) => {
  const snapshot = rows.map(row => ({
    source, id: row.id, name: row.name, kind: row.kind, bytes: row.bytes, sha256: row.sha256,
    paths: Array.isArray(row.paths) ? [...row.paths].sort() : [], available: row.available, revision: row.revision,
    status: row.status, readOnly: row.readOnly, reason: row.reason,
    sourcePath: row.sourcePath, backupPath: row.backupPath,
  })).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
}
const cleanupGroupFingerprint = revisions => {
  const empty = source => cleanupRowsFingerprint([], source)
  if (CLEANUP_FILE_SOURCES.some(source => revisions[source] === null)) return null
  return createHash('sha256').update(JSON.stringify(CLEANUP_FILE_SOURCES.map(source => [source, revisions[source] ?? empty(source)]))).digest('hex')
}
/** Manifest filename carried inside every backup directory. */
const MANIFEST_FILE = 'backup.json'
const MANIFEST_VERSION = 4
const LOG_INVENTORY_POLICY = 'session-files-v1'
const PAYLOAD_DIRECTORIES = new Set([GENERATED_DIRECTORY, ARTIFACT_BACKUP_DIRECTORY, ATTACHMENT_BACKUP_DIRECTORY])
/** Structural-library exclusions and the historical log-copy filter. */
const SKIP_NAMES = new Set(['session.lock', '.DS_Store'])
/** Session ids are uuid-ish segments; anything else never reaches a path join. */
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
/** Used when a session has no readable title (never when one does). */
const FALLBACK_TITLE = 'untitled'

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** Resolve `$DSH_HOME`, defaulting to `~/.dsh`. */
export function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return resolve(configured.trim())
  return join(homedir(), '.dsh')
}

/** `<home>/sessions` — where the Harness stores live session directories. */
export function sessionsRoot(home = dshHome()) {
  return join(home, 'sessions')
}

/** `<home>/backups/sessions` — this plugin's store. */
export function backupRoot(home = dshHome()) {
  return join(home, 'backups', 'sessions')
}

/**
 * Reject a path that is not strictly inside its root.
 * @returns the resolved target path.
 */
export function assertInside(root, target, label) {
  const rootPath = resolve(root)
  const targetPath = resolve(target)
  const relation = relative(rootPath, targetPath)
  if (relation === '' || relation === '..' || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw badRequest(`${label} must stay inside ${rootPath}`)
  }
  return targetPath
}

// ---------------------------------------------------------------------------
// Naming
// ---------------------------------------------------------------------------

/**
 * Turn a session title into one path-safe directory name fragment.
 * Separators, control characters, and trailing dots are dropped; an unusable
 * title becomes `untitled` so the directory never ends up unnamed.
 */
export function sanitizeTitle(title) {
  const source = typeof title === 'string' ? title : ''
  const cleaned = source
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '')
  const characters = [...cleaned].slice(0, 48).join('').trim()
  if (characters === '') return FALLBACK_TITLE
  return characters
}

/** Local-time `YYYYMMDD-HHMMSS` stamp — the human-sortable backup prefix. */
export function timestamp(at = new Date()) {
  const two = (value) => String(value).padStart(2, '0')
  return `${at.getFullYear()}${two(at.getMonth() + 1)}${two(at.getDate())}-${two(at.getHours())}${two(at.getMinutes())}${two(at.getSeconds())}`
}

/** ISO instant for a `YYYYMMDD-HHMMSS` stamp, or undefined when it is not one. */
export function isoFromStamp(stamp) {
  const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(stamp))
  if (match === null) return undefined
  const [, year, month, day, hours, minutes, seconds] = match
  const value = new Date(Number(year), Number(month) - 1, Number(day), Number(hours), Number(minutes), Number(seconds))
  return Number.isNaN(value.getTime()) ? undefined : value.toISOString()
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** Build an Error carrying a machine-readable `code` and an HTTP `status`.
 * `details` rides the JSON error body so the browser can upgrade its confirm
 * dialog (the activity list of a `workspace/session-active` refusal). */
export function failure(code, message, status = 500, details = undefined) {
  const error = new Error(message)
  error.code = code
  error.status = status
  if (details !== undefined) error.details = details
  return error
}

function badRequest(message) {
  return failure('session-backup/bad-request', message, 400)
}

function notFound(message) {
  return failure('session-backup/not-found', message, 404)
}

function conflict(message, details) {
  return failure('session-backup/conflict', message, 409, details)
}

/** Validate an inbound session id before it is joined into a path. */
export function assertSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_PATTERN.test(sessionId)) {
    throw badRequest(`sessionId must be a plain id matching ${SESSION_ID_PATTERN.source}`)
  }
  return sessionId
}

function assertRequestPath(path) {
  if (typeof path !== 'string' || path.trim() === '') throw badRequest('path is required')
  return path
}

/** Record a boundary before changing files; after commit, keep success visible. */
async function operationCheckpoint(options, stage, evidence = {}, committed = false) {
  if (options?.operation === undefined) return
  try { await options.operation.checkpoint(stage, evidence) }
  catch (error) {
    if (!committed) throw error
    const warning = `Operation completed but its ${stage} checkpoint could not be saved: ${String(error?.message ?? error)}`
    options.operationWarnings?.push(warning)
    options.logger?.warn?.(`session-backup: ${warning}`)
  }
}

async function fileIdentity(path) {
  const info = await entryInfo(path)
  if (info === undefined) return null
  if (!info.isDirectory() || info.isSymbolicLink()) throw unsafePath(path)
  return { path, dev: String(info.dev), ino: String(info.ino) }
}

// ---------------------------------------------------------------------------
// Filesystem primitives
// ---------------------------------------------------------------------------

async function entryInfo(path) {
  try { return await lstat(path) }
  catch (error) {
    if (error.code === 'ENOENT') return undefined
    throw error
  }
}

const pathExists = async (path) => await entryInfo(path) !== undefined
const unsafePath = (path) => failure('session-backup/unsafe-path', `symbolic links and non-directory store paths are not supported: ${path}`, 409)

/** Check every directory component below a trusted store anchor, without following links. */
async function assertDirectoryPath(root, target, allowMissing = false) {
  const base = resolve(root)
  const path = resolve(target)
  if (path !== base) assertInside(base, path, 'store path')
  let current = base
  const parts = path === base ? [] : relative(base, path).split(sep)
  for (let index = -1; index < parts.length; index += 1) {
    if (index >= 0) current = join(current, parts[index])
    const info = await entryInfo(current)
    if (info === undefined && allowMissing) return false
    if (info === undefined) throw notFound(`no directory at ${current}`)
    if (!info.isDirectory() || info.isSymbolicLink()) throw unsafePath(current)
  }
  return true
}

/** Explicit root overrides can live outside home; their parent is the caller's anchor. */
async function assertStoreDirectory(home, target, allowMissing = false) {
  const relation = relative(resolve(home), resolve(target))
  const inside = relation === '' || (relation !== '..' && !relation.startsWith(`..${sep}`) && !isAbsolute(relation))
  return assertDirectoryPath(inside ? home : dirname(target), target, allowMissing)
}

function assertLogInventoryPolicy(policy) {
  if (policy !== undefined && policy !== LOG_INVENTORY_POLICY) {
    throw failure('session-backup/unsupported-log-inventory-policy', 'The backup uses an unsupported session-file inventory policy', 400)
  }
}

function skipLogEntry(path, root, policy) {
  return policy === LOG_INVENTORY_POLICY
    ? relKey(root, path) === 'session.lock'
    : SKIP_NAMES.has(basename(path))
}

/** Finder may add metadata after publication; only originally captured files belong to the snapshot. */
function isUnrecordedFinderFile(path, root, inventory) {
  if (basename(path) !== '.DS_Store' || !Array.isArray(inventory)) return false
  const rel = relKey(root, path)
  return !inventory.some(line => typeof line === 'string' && line.slice(0, line.lastIndexOf(':')) === rel)
}

async function safeCopyEntry(path, root, policy, inventory) {
  if (skipLogEntry(path, root, policy)) return false
  const info = await lstat(path)
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw unsafePath(path)
  return !info.isFile() || !isUnrecordedFinderFile(path, root, inventory)
}

const relKey = (base, path) => relative(base, path).split(sep).join('/')

/**
 * Every regular file under `dir`, using the backup's saved filtering policy.
 * @returns `[{ path, rel, bytes, mtimeMs }]` with `/`-separated relative keys.
 */
export async function walkFiles(dir, base = dir, found = [], policy = undefined) {
  assertLogInventoryPolicy(policy)
  await assertDirectoryPath(base, dir)
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const path = join(dir, entry.name)
    if (skipLogEntry(path, base, policy)) continue
    const info = await lstat(path)
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw unsafePath(path)
    if (info.isDirectory()) {
      await walkFiles(path, base, found, policy)
      continue
    }
    found.push({ path, rel: relKey(base, path), bytes: info.size, mtimeMs: info.mtimeMs })
  }
  return found
}

/**
 * Find the on-disk directory of one session.
 * Layout is `<sessionsRoot>/<encoded cwd>/<sessionId>/`; the project segment is
 * unknown in advance, so it is probed.
 * @returns the directory, or undefined when the session is not stored.
 */
export async function locateSessionDir(sessionId, root) {
  assertSessionId(sessionId)
  if (!(await assertDirectoryPath(root, root, true))) return undefined
  const projects = await readdir(root, { withFileTypes: true })
  for (const entry of projects) {
    if (!entry.isDirectory()) continue
    const candidate = join(root, entry.name, sessionId)
    if (await assertDirectoryPath(root, candidate, true)) return candidate
  }
  return undefined
}

/**
 * Push a live session's in-memory log to disk before it is copied, so the copy
 * contains the durable prefix even while the session is running. Mirrors the
 * barrier `dsh-session-log-export` uses for ZIP export.
 */
export async function flushLiveSession(ctx, sessionId) {
  const store = ctx?.get?.('sessions')
  if (store === undefined || typeof store.get !== 'function' || typeof store.flush !== 'function') return
  let session
  try {
    session = store.get(sessionId)
  } catch {
    return
  }
  if (session === undefined || session === null) return
  // A failed flush means the on-disk prefix may be stale. Abort the backup;
  // the delete caller must never destroy the only up-to-date live copy.
  await flushStoredEvents(store, session)
}

async function flushStoredEvents(store, session) {
  if (await store.flush(session) !== true) throw new Error('No session flush listener is available')
}

/** Read the session's current title, or undefined when it cannot be read. */
export async function readSessionTitle(ctx, sessionId) {
  const query = ctx?.get?.('sessionQuery')
  if (query === undefined || typeof query.readTitle !== 'function') return undefined
  try {
    const title = (await query.readTitle(sessionId))?.title
    return typeof title === 'string' && title.trim() !== '' ? title : undefined
  } catch {
    return undefined
  }
}

/**
 * Copy one file and confirm the copy matches a stable read of its source.
 * A log being appended mid-copy reports a different size and is retried.
 */
async function copyStableFile(sourcePath, destinationPath) {
  let lastBytes = 0
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await copyFile(sourcePath, destinationPath)
    const [sourceInfo, copyInfo] = await Promise.all([stat(sourcePath), stat(destinationPath)])
    lastBytes = copyInfo.size
    if (sourceInfo.size === copyInfo.size) return { bytes: copyInfo.size, consistent: true }
  }
  return { bytes: lastBytes, consistent: false }
}

/**
 * Recursively copy a session directory, then re-verify each file's size.
 * Files the source kept writing during the copy are re-copied; any file that
 * never settles is reported instead of silently shipping a torn log.
 */
export async function copySessionDir(source, destination, { intoEmptyDirectory = false } = {}) {
  await assertDirectoryPath(source, source)
  const options = { recursive: true, errorOnExist: true, force: false,
    filter: path => safeCopyEntry(path, source, LOG_INVENTORY_POLICY) }
  if (intoEmptyDirectory) {
    if ((await readdir(destination)).length) throw conflict('Snapshot staging directory is not empty')
    for (const name of await readdir(source)) await cp(join(source, name), join(destination, name), options)
  } else await cp(source, destination, options)
  const sourceFiles = await walkFiles(source, source, [], LOG_INVENTORY_POLICY)
  const copies = new Map((await walkFiles(destination, destination, [], LOG_INVENTORY_POLICY)).map((file) => [file.rel, file]))
  const inconsistent = []
  let bytes = 0
  for (const file of sourceFiles) {
    const quick = copies.get(file.rel)
    if (quick !== undefined && quick.bytes === file.bytes) {
      bytes += quick.bytes
      continue
    }
    const settled = await copyStableFile(file.path, join(destination, file.rel))
    bytes += settled.bytes
    if (!settled.consistent) inconsistent.push(file.rel)
  }
  return { files: sourceFiles.length, bytes, inconsistent }
}

/** Pick `<stamp>-<title>`, disambiguating collisions within one session. */
async function uniqueBackupName(backups, sessionId, stamp, title) {
  const base = `${stamp}-${sanitizeTitle(title)}`
  const group = join(backups, sessionId)
  let candidate = base
  for (let suffix = 1; await pathExists(join(group, candidate)); suffix += 1) {
    candidate = `${base}-${suffix}`
  }
  return candidate
}

/** Read a backup's manifest, or undefined when it is unreadable or foreign. */
async function readManifest(dir) {
  let parsed
  try {
    const info = await lstat(join(dir, MANIFEST_FILE))
    if (!info.isFile() || info.isSymbolicLink()) return undefined
    parsed = JSON.parse(await readFile(join(dir, MANIFEST_FILE), 'utf8'))
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  if (typeof parsed.sessionId !== 'string' || typeof parsed.createdAt !== 'string') return undefined
  return parsed
}

/** Missing payload metadata must never turn a content backup into a legacy no-op. */
async function assertFilePayloadManifests(directory, manifest) {
  if ((manifest.version === 3 || manifest.version === MANIFEST_VERSION)
      && (manifest.generatedFiles === undefined || manifest.artifactFiles === undefined)) {
    throw badRequest(`A version ${manifest.version} backup must include both file-payload manifests`)
  }
  if (manifest.version === MANIFEST_VERSION && manifest.attachmentFiles === undefined) {
    throw badRequest('A version 4 backup must include its attachment-payload manifest')
  }
  for (const [key, name] of [['generatedFiles', GENERATED_DIRECTORY], ['artifactFiles', ARTIFACT_BACKUP_DIRECTORY], ['attachmentFiles', ATTACHMENT_BACKUP_DIRECTORY]]) {
    if (manifest[key] === undefined && await pathExists(join(directory, name))) {
      throw badRequest(`Backup payload directory has no corresponding ${key} manifest`)
    }
  }
}

/**
 * Content fingerprint of one directory: sorted `relative/path:sha256` lines.
 *
 * A stored copy fingerprints like its source by applying the same saved filter
 * and excluding `backup.json` here. Hashing bytes — not
 * sizes — means only identical content reuses a backup; a source that kept
 * appending mid-copy differs from its pre-copy fingerprint, and the manifest
 * written after the copy records the destination's own fingerprint, which is
 * what a later request compares against.
 * @param root - session directory or stored backup directory to fingerprint.
 * @param savedInventory - stored snapshot membership, excluding later Finder metadata only.
 * @returns sorted fingerprint lines, comparable with `every()`.
 */
async function inventoryOf(root, policy, savedInventory) {
  const files = await walkFiles(root, root, [], policy)
  const lines = []
  for (const file of files) {
    if (file.rel === MANIFEST_FILE || PAYLOAD_DIRECTORIES.has(file.rel.split(sep)[0])) continue
    if (isUnrecordedFinderFile(file.path, root, savedInventory)) continue
    const digest = createHash('sha256').update(await readFile(file.path)).digest('hex')
    lines.push(`${file.rel}:${digest}`)
  }
  return lines.sort()
}

async function verifyLogInventory(path, manifest) {
  assertLogInventoryPolicy(manifest.logInventoryPolicy)
  if (manifest.inventory === undefined) {
    if (manifest.version === MANIFEST_VERSION) throw badRequest('A version 4 backup must include its log inventory')
    return { status: 'unverified', legacy: true, reason: 'This legacy backup has no saved log fingerprints' }
  }
  if (!Array.isArray(manifest.inventory) || manifest.inventory.length === 0
      || manifest.inventory.some(line => typeof line !== 'string' || !/^.+:[a-f0-9]{64}$/.test(line))
      || new Set(manifest.inventory).size !== manifest.inventory.length) throw badRequest('The backup log inventory is invalid')
  const current = await inventoryOf(path, manifest.logInventoryPolicy, manifest.inventory)
  if (JSON.stringify(current) !== JSON.stringify(manifest.inventory)) throw conflict('The backup log contents do not match their saved fingerprints')
  return { status: 'healthy', count: manifest.inventory.length }
}

/** Validate a stored copy without restoring, consuming, or altering any file. */
export async function verifyBackup(path, options = {}) {
  const home = options.home ?? dshHome()
  const backups = options.backupRoot ?? backupRoot(home)
  const group = backupGroupForPath(backups, path)
  return withBackupGroup(group, async () => {
    const target = assertInside(backups, path, 'backup path')
    await assertStoreDirectory(home, backups)
    await assertDirectoryPath(backups, target)
    await walkFiles(target)
    const manifest = await readManifest(target)
    if (manifest === undefined) throw badRequest('The backup has no usable manifest')
    if (manifest.sessionId !== basename(group)) throw badRequest('The backup manifest has a different session id')
    const checks = {}
    const errors = []
    const check = async (part, run) => {
      try { checks[part] = await run() ?? { status: 'healthy' } }
      catch (error) {
        const reason = String(error?.message ?? error)
        checks[part] = { status: 'invalid', reason }
        errors.push({ part, reason })
      }
    }
    await check('logs', () => verifyLogInventory(target, manifest))
    const store = new SessionArtifactStore(home)
    for (const [part, key, required, validate] of [
      ['generated', 'generatedFiles', manifest.version === 3 || manifest.version === MANIFEST_VERSION, () => validateGeneratedFiles(target, manifest.generatedFiles, { home })],
      ['artifacts', 'artifactFiles', manifest.version === 3 || manifest.version === MANIFEST_VERSION, () => store.validateBackup(manifest.sessionId, target, manifest.artifactFiles)],
      ['attachments', 'attachmentFiles', manifest.version === MANIFEST_VERSION, () => validateAttachmentPayload(target, manifest.attachmentFiles)],
    ]) {
      await check(part, async () => {
        if (manifest[key] === undefined) {
          const payloadDirectory = { generated: GENERATED_DIRECTORY, artifacts: ARTIFACT_BACKUP_DIRECTORY, attachments: ATTACHMENT_BACKUP_DIRECTORY }[part]
          if (required || await pathExists(join(target, payloadDirectory))) throw badRequest(`The backup is missing its ${key} manifest`)
          return { status: 'unverified', legacy: true, reason: 'This legacy backup has no content snapshot for this category' }
        }
        await validate()
        // Validate even empty categories before classifying them: an empty
        // manifest must not hide unexpected payloads or missing log references.
        const payload = manifest[key]
        const count = payload.entries.length + (part === 'generated' ? payload.directories?.length ?? 0 : 0)
        const skipped = payload.skipped?.length ?? 0
        return { status: skipped > 0 ? 'limited' : count > 0 ? 'healthy' : 'absent', count, skipped }
      })
    }
    return { path: target, sessionId: manifest.sessionId, verifiedAt: new Date().toISOString(),
      status: errors.length > 0 ? 'invalid' : Object.values(checks).some(check => ['unverified', 'limited'].includes(check.status)) ? 'limited' : 'healthy', checks, errors }
  })
}

/** Retain matching history, including damaged entries that must not be replaced. */
async function storedBackups(group, sessionId, source) {
  let entries
  try {
    entries = await readdir(group, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const copies = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const path = assertInside(group, join(group, entry.name), 'stored backup')
    const manifest = await readManifest(path)
    if (manifest !== undefined && (manifest.sessionId !== sessionId
        || typeof manifest.sourcePath === 'string' && manifest.sourcePath !== source)) continue
    copies.push({ ...manifest, dirName: entry.name, path })
  }
  // Unknown dates sort first: an unreadable manifest cannot authorize replacing
  // an older, healthy entry under the assumption that it is the newest one.
  return copies.sort((left, right) => (right.createdAt ?? '\uffff').localeCompare(left.createdAt ?? '\uffff')
    || right.dirName.localeCompare(left.dirName))
}

/** A bad history category is a warning until the new copy actually needs it. */
async function inspectBackupHistory(copies, sessionId, home, artifactStore) {
  const warnings = []
  const problems = new Map()
  for (const copy of copies) {
    const failed = new Set()
    problems.set(copy, failed)
    const check = async (part, run) => {
      try { await run() }
      catch (error) {
        failed.add(part)
        warnings.push(`Damaged backup history [${part}] ${copy.path}: ${String(error?.message ?? error)}; the history entry was retained`)
      }
    }
    await check('metadata', async () => {
      const metadata = await readManifest(copy.path)
      if (metadata?.sessionId !== sessionId) throw badRequest('The backup has no usable manifest')
      if (![1, 2, 3, MANIFEST_VERSION].includes(metadata.version)) throw badRequest('The backup has an unsupported manifest version')
      if (typeof metadata.sourcePath !== 'string' || metadata.sourcePath !== copy.sourcePath) throw badRequest('The backup has no stable source path')
      if (metadata.consistent !== true) throw badRequest('The backup is not marked consistent')
      await assertFilePayloadManifests(copy.path, metadata)
    })
    await check('logs', async () => {
      await walkFiles(copy.path, copy.path, [], copy.logInventoryPolicy)
      await verifyLogInventory(copy.path, copy)
    })
    for (const [part, key, directory, required, validate] of [
      ['generated', 'generatedFiles', GENERATED_DIRECTORY, copy.version === 3 || copy.version === MANIFEST_VERSION, () => validateGeneratedFiles(copy.path, copy.generatedFiles, { home })],
      ['artifacts', 'artifactFiles', ARTIFACT_BACKUP_DIRECTORY, copy.version === 3 || copy.version === MANIFEST_VERSION, () => artifactStore.validateBackup(sessionId, copy.path, copy.artifactFiles)],
      ['attachments', 'attachmentFiles', ATTACHMENT_BACKUP_DIRECTORY, copy.version === MANIFEST_VERSION, () => validateAttachmentPayload(copy.path, copy.attachmentFiles)],
    ]) {
      await check(part, async () => {
        if (copy[key] === undefined && (required || await pathExists(join(copy.path, directory)))) {
          throw badRequest(`The backup is missing its ${key} manifest`)
        }
        await validate()
      })
    }
  }
  return { warnings, problems }
}

/** Filtering bad candidates must not erase declarations of their only copies. */
async function assertHistoryPayloadCoverage(copies, problems, payloads) {
  for (const [part, key, directory] of [
    ['generated', 'generatedFiles', GENERATED_DIRECTORY],
    ['artifacts', 'artifactFiles', ARTIFACT_BACKUP_DIRECTORY],
    ['attachments', 'attachmentFiles', ATTACHMENT_BACKUP_DIRECTORY],
  ]) {
    const current = payloads[key]
    const ids = new Set(current.entries.map(entry => entry.id))
    const names = new Set(current.entries.flatMap(entry => [entry.payload, ...(entry.aliases ?? []).map(alias => alias.payload)]).map(value => basename(value)))
    for (const copy of copies) {
      const prior = copy[key]
      // Generated capture keeps all declarations and already checks live source
      // safety, provenance, and fallback copies for every prior path.
      if (part !== 'generated' && problems.get(copy).has(part) && Array.isArray(prior?.entries)) {
        for (const entry of prior.entries) {
          if (typeof entry?.id === 'string' && !ids.has(entry.id)) {
            throw conflict(`Cannot create backup: prior ${part} history cannot be safely recaptured: ${entry.id} (${copy.path})`)
          }
        }
      }
      if (!problems.get(copy).has(part)) continue
      const declared = new Set((Array.isArray(prior?.entries) ? prior.entries : [])
        .filter(entry => typeof entry?.id === 'string' && typeof entry.payload === 'string'
          && (part !== 'generated' || typeof entry.path === 'string'))
        .map(entry => basename(entry.payload)))
      // Lost metadata may still leave the only file bytes in the payload
      // directory. A fresh payload with the same format identity is required.
      const payloadPath = join(copy.path, directory)
      let members
      try {
        if (!(await assertDirectoryPath(copy.path, payloadPath, true))) continue
        members = await readdir(payloadPath)
      } catch (error) {
        if (error.code === 'ENOENT') continue
        throw conflict(`Cannot create backup: prior ${part} history has unreadable payload metadata (${copy.path})`)
      }
      if (members.some(name => !names.has(name) && !declared.has(name))) {
        throw conflict(`Cannot create backup: prior ${part} history has payloads that cannot be safely recaptured (${copy.path})`)
      }
    }
  }
}

/** Serialize backup creation for one on-disk session group, including failed requests. */
const backupWrites = new Map()

/**
 * Copy or reuse one session backup. Before deletion, refresh the newest backup
 * in place when the log changed; ordinary explicit snapshots retain history.
 * A replacement is fully copied and verified before the old backup is moved.
 * @param ctx - Host context for the flush barrier and title lookup.
 * @param sessionId - session to copy.
 * @param options - roots, optional title/stamp, and beforeDelete (refresh newest).
 * @returns the manifest and path, with reused/updated describing the result.
 */
export async function createBackup(ctx, sessionId, options = {}) {
  assertSessionId(sessionId)
  const backups = options.backupRoot ?? backupRoot(options.home ?? dshHome())
  return withBackupGroup(resolve(backups, sessionId), () => withAttachmentReferences(options.home ?? dshHome(), () => createBackupNow(ctx, sessionId, options)))
}

async function withBackupGroup(key, run) {
  const previous = backupWrites.get(key) ?? Promise.resolve()
  const operation = previous.catch(() => {}).then(run)
  backupWrites.set(key, operation)
  try {
    return await operation
  } finally {
    if (backupWrites.get(key) === operation) backupWrites.delete(key)
  }
}

/** Only a direct backup entry may be restored or removed, never staging or a whole group. */
function backupGroupForPath(backups, path) {
  const target = assertInside(backups, path, 'backup path')
  const segments = relative(resolve(backups), target).split(sep)
  if (segments.length !== 2) throw badRequest('backup path must name one backup entry')
  const sessionId = assertSessionId(segments[0])
  if (deleting.has(sessionId)) throw failure('session-backup/deleting', 'the session is being deleted; retry after deletion completes', 409)
  return dirname(target)
}

async function createBackupNow(ctx, sessionId, options) {
  const home = options.home ?? dshHome()
  const sessions = options.sessionsRoot ?? sessionsRoot(home)
  const backups = options.backupRoot ?? backupRoot(home)
  await assertStoreDirectory(home, sessions)
  await assertStoreDirectory(home, backups, true)
  const source = await locateSessionDir(sessionId, sessions)
  if (source === undefined) throw notFound(`session "${sessionId}" has no directory under ${sessions}`)
  await flushLiveSession(ctx, sessionId)
  const group = assertInside(backups, join(backups, sessionId), 'backup group')
  await assertStoreDirectory(home, group, true)
  const copies = await storedBackups(group, sessionId, source)
  const artifactStore = new SessionArtifactStore(home)
  const attachmentPaths = { home }
  const { warnings, problems } = await inspectBackupHistory(copies, sessionId, home, artifactStore)
  // Payload directories belong to this format, never to a live session log.
  for (const reserved of PAYLOAD_DIRECTORIES) {
    if (await pathExists(join(source, reserved))) throw conflict(`session directory uses reserved backup path: ${reserved}`)
  }

  let replacement = options.beforeDelete === true && copies[0] !== undefined && problems.get(copies[0]).size === 0 ? copies[0] : undefined
  const supplied = typeof options.title === 'string' && options.title.trim() !== '' ? options.title : undefined
  const title = supplied ?? (await readSessionTitle(ctx, sessionId)) ?? FALLBACK_TITLE
  let dirName = replacement?.dirName ?? await uniqueBackupName(backups, sessionId, options.stamp ?? timestamp(), title)
  let destination = assertInside(group, join(group, dirName), 'backup destination')
  // Staging is outside session groups, so list/match never expose partial copies.
  const pendingRoot = join(backups, '.pending')
  await assertStoreDirectory(home, pendingRoot, true)
  await mkdir(pendingRoot, { recursive: true })
  await assertStoreDirectory(home, pendingRoot)
  const staging = assertInside(pendingRoot, await mkdtemp(join(pendingRoot, `${sessionId}-`)), 'backup staging')
  const prepared = join(staging, 'new')
  const previous = join(staging, 'previous')
  let keepPrevious = false
  try {
    await operationCheckpoint(options, 'backup-capturing', { source, staging, prepared, previous, destination })
    const copied = await copySessionDir(source, prepared)
    const inventory = await inventoryOf(prepared, LOG_INVENTORY_POLICY)
    const current = await inventoryOf(source, LOG_INVENTORY_POLICY)
    if (copied.inconsistent.length > 0 || inventory.length !== current.length
      || !inventory.every((line, index) => line === current[index])) {
      throw failure('session-backup/source-changing', 'session changed while its backup was copied; retry after the session becomes idle', 409)
    }
    const generatedFiles = await captureGeneratedFiles(source, prepared, { home, previousBackups: copies })
    const artifactFiles = await artifactStore.captureBackup(sessionId, prepared, {
      previousBackups: copies.filter(copy => !problems.get(copy).has('artifacts')),
    })
    const attachmentFiles = await captureAttachmentPayload(prepared, prepared, attachmentPaths)
    await assertHistoryPayloadCoverage(copies, problems, { generatedFiles, artifactFiles, attachmentFiles })
    const finalInventory = await inventoryOf(source, LOG_INVENTORY_POLICY)
    if (finalInventory.length !== inventory.length || !finalInventory.every((line, index) => line === inventory[index])) {
      throw failure('session-backup/source-changing', 'session changed while its file payloads were copied; retry when idle', 409)
    }
    // Reuse only when the log AND recoverable file contents/identities match.
    // A changed output must refresh its backup even if no log event changed.
    for (const copy of copies) {
      if (problems.get(copy).size > 0 || copy.version !== MANIFEST_VERSION || copy.logInventoryPolicy !== LOG_INVENTORY_POLICY
          || JSON.stringify(copy.generatedFiles) !== JSON.stringify(generatedFiles)
          || JSON.stringify(copy.artifactFiles) !== JSON.stringify(artifactFiles)
          || JSON.stringify(copy.attachmentFiles) !== JSON.stringify(attachmentFiles)) continue
      try {
        await validateGeneratedFiles(copy.path, copy.generatedFiles, { home })
        await artifactStore.validateBackup(sessionId, copy.path, copy.artifactFiles)
        await validateAttachmentPayload(copy.path, copy.attachmentFiles)
        const stored = await inventoryOf(copy.path, copy.logInventoryPolicy, copy.inventory)
        if (JSON.stringify(stored) !== JSON.stringify(copy.inventory)) continue
        if (stored.length === inventory.length && stored.every((line, index) => line === inventory[index])) {
          await operationCheckpoint(options, 'backup-reused', { backupPath: copy.path, backupTarget: await fileIdentity(copy.path) })
          return { ...copy, reused: true, updated: false, ...(warnings.length > 0 ? { warnings } : {}) }
        }
      } catch (error) {
        warnings.push(`Damaged backup history [reuse] ${copy.path}: ${String(error?.message ?? error)}; the history entry was retained`)
      }
    }
    if (replacement !== undefined) {
      // A candidate can become damaged while the live source is captured.
      // Recheck it before deciding to retire its original directory.
      const checked = await inspectBackupHistory([replacement], sessionId, home, artifactStore)
      if (checked.problems.get(replacement).size > 0) {
        warnings.push(...checked.warnings)
        replacement = undefined
        dirName = await uniqueBackupName(backups, sessionId, options.stamp ?? timestamp(), title)
        destination = assertInside(group, join(group, dirName), 'backup destination')
      }
    }
    const payloads = [...generatedFiles.entries, ...artifactFiles.entries, ...attachmentFiles.entries]
    const manifest = {
      version: MANIFEST_VERSION,
      logInventoryPolicy: LOG_INVENTORY_POLICY,
      sessionId,
      title,
      dirName,
      createdAt: new Date().toISOString(),
      sourcePath: source,
      files: copied.files + payloads.length,
      bytes: copied.bytes + payloads.reduce((sum, file) => sum + file.bytes, 0),
      generatedFiles,
      artifactFiles,
      attachmentFiles,
      consistent: true,
      inconsistent: [],
      inventory,
    }
    await writeFile(join(prepared, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    await mkdir(group, { recursive: true })
    await operationCheckpoint(options, 'backup-publishing', { staging, prepared, previous, destination,
      preparedTarget: await fileIdentity(prepared), previousTarget: await fileIdentity(destination), sessionId })
    if (replacement !== undefined) {
      // Preserve the last good copy until the new one is published; failure rolls it back.
      await rename(destination, previous)
      keepPrevious = true
      try {
        await operationCheckpoint(options, 'backup-previous-staged', { staging, previous, destination })
        await rename(prepared, destination)
      } catch (error) {
        try {
          await rename(previous, destination)
          keepPrevious = false
        } catch (rollback) {
          throw new AggregateError([error, rollback], `backup replacement failed; original retained at ${previous}`)
        }
        throw error
      }
      keepPrevious = false
    } else {
      await rename(prepared, destination)
    }
    await operationCheckpoint(options, 'backup-published', { backupPath: destination, backupTarget: await fileIdentity(destination) }, true)
    return { ...manifest, path: destination, reused: false, updated: replacement !== undefined, ...(warnings.length > 0 ? { warnings } : {}) }
  } finally {
    if (!keepPrevious) await rm(staging, { recursive: true, force: true })
  }
}

/**
 * Compact archive summary for backup lists. Counts only declared manifest
 * entries and never reads payload bytes; `skipped` items were not archived.
 */
function backupFileSummary(manifest) {
  if (manifest === null || typeof manifest !== 'object') {
    return { state: 'unknown', files: null, directories: null, skipped: null }
  }
  const countEntries = value => Array.isArray(value) ? value.filter(item => item !== null && typeof item === 'object').length : 0
  const declared = {
    generated: Array.isArray(manifest.generatedFiles?.entries),
    artifacts: Array.isArray(manifest.artifactFiles?.entries),
    attachments: Array.isArray(manifest.attachmentFiles?.entries),
  }
  const files = (declared.generated ? countEntries(manifest.generatedFiles.entries) : 0)
    + (declared.artifacts ? countEntries(manifest.artifactFiles.entries) : 0)
    + (declared.attachments ? countEntries(manifest.attachmentFiles.entries) : 0)
  const directories = declared.generated ? countEntries(manifest.generatedFiles.directories) : 0
  const skipped = (declared.generated ? countEntries(manifest.generatedFiles.skipped) : 0)
    + (declared.artifacts ? countEntries(manifest.artifactFiles.skipped) : 0)
  if (!declared.generated || !declared.artifacts || !declared.attachments) {
    return { state: 'partial', files, directories, skipped }
  }
  if (files === 0 && directories === 0 && skipped === 0) {
    return { state: 'empty', files: 0, directories: 0, skipped: 0 }
  }
  return { state: 'complete', files, directories, skipped }
}

/** Every backup on disk, newest first. */
export async function listBackups(root) {
  const backups = []
  let groups
  try {
    groups = await readdir(root, { withFileTypes: true })
  } catch {
    return backups
  }
  for (const group of groups) {
    if (!group.isDirectory() || group.name === '.pending') continue
    let entries
    try {
      entries = await readdir(join(root, group.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const path = join(root, group.name, entry.name)
      const manifest = await readManifest(path)
      let files = []
      let warning
      try { files = await walkFiles(path, path, [], manifest?.logInventoryPolicy) }
      catch (error) {
        if (!['session-backup/unsafe-path', 'session-backup/unsupported-log-inventory-policy'].includes(error.code)) throw error
        warning = error.message
      }
      backups.push({
        path,
        sessionId: manifest?.sessionId ?? group.name,
        title: manifest?.title ?? entry.name,
        dirName: entry.name,
        createdAt: manifest?.createdAt ?? isoFromStamp(entry.name.slice(0, 15)) ?? '',
        bytes: manifest?.bytes ?? files.reduce((sum, file) => sum + file.bytes, 0),
        files: manifest?.files ?? files.length,
        version: manifest?.version,
        // Listing reports declared capability only; restore verifies payloads.
        payloads: {
          generated: Array.isArray(manifest?.generatedFiles?.entries),
          artifacts: Array.isArray(manifest?.artifactFiles?.entries),
          attachments: Array.isArray(manifest?.attachmentFiles?.entries),
        },
        // Declared archive contents for the collapsed file-details summary;
        // this is a manifest count, not a verification of payload bytes.
        fileSummary: backupFileSummary(manifest),
        consistent: warning === undefined && (manifest?.consistent ?? true),
        restorable: warning === undefined && manifest !== undefined && typeof manifest.sourcePath === 'string',
        ...(warning === undefined ? {} : { warning }),
      })
    }
  }
  return backups.sort((left, right) => right.createdAt.localeCompare(left.createdAt))
}

/**
 * Inspect the complete backup library without hiding unreadable entries. This
 * intentionally performs full content verification for every discovered
 * backup; callers should make the potentially expensive scan explicit.
 */
export async function scanBackupLibrary(options = {}) {
  const home = options.home ?? dshHome()
  const root = resolve(options.backupRoot ?? backupRoot(home))
  const scannedAt = new Date().toISOString()
  const result = {
    scannedAt, root, rootStatus: 'present', status: 'empty',
    summary: { discovered: 0, healthy: 0, limited: 0, invalid: 0, unreadable: 0, pending: 0, issues: 0 },
    backups: [], issues: [], truncated: false,
  }
  const addIssue = (path, kind, error, severity = 'limited') => {
    result.summary.issues += 1
    result.issues.push({ path, kind, severity, code: error?.code ?? 'session-backup/health-scan', reason: String(error?.message ?? error).slice(0, 2000) })
  }
  const finish = () => {
    if (result.rootStatus === 'unavailable') result.status = 'unavailable'
    else if (result.summary.invalid > 0 || result.issues.some(issue => issue.severity === 'invalid')) result.status = 'invalid'
    else if (result.summary.limited > 0 || result.summary.unreadable > 0 || result.summary.pending > 0 || result.issues.length > 0) result.status = 'limited'
    else result.status = result.summary.discovered === 0 ? 'empty' : 'healthy'
    return result
  }

  try {
    if (!(await assertStoreDirectory(home, root, true))) {
      result.rootStatus = 'absent'
      return finish()
    }
  } catch (error) {
    result.rootStatus = 'unavailable'
    addIssue(root, 'backup-root', error, 'invalid')
    return finish()
  }

  let groups
  try { groups = await readdir(root, { withFileTypes: true }) }
  catch (error) {
    result.rootStatus = 'unavailable'
    addIssue(root, 'backup-root', error, 'invalid')
    return finish()
  }

  for (const group of groups) {
    if (SKIP_NAMES.has(group.name)) continue
    const groupPath = join(root, group.name)
    if (group.name === '.pending') {
      try {
        const info = await lstat(groupPath)
        if (!info.isDirectory() || info.isSymbolicLink()) {
          result.summary.unreadable += 1
          addIssue(groupPath, 'unsafe-entry', unsafePath(groupPath), 'invalid')
          continue
        }
        const staged = (await readdir(groupPath)).filter(name => !SKIP_NAMES.has(name))
        result.summary.pending += staged.length
      } catch (error) {
        result.summary.unreadable += 1
        addIssue(groupPath, 'pending-entry', error)
      }
      continue
    }

    let groupInfo
    try {
      groupInfo = await lstat(groupPath)
      if (!groupInfo.isDirectory() || groupInfo.isSymbolicLink()) throw unsafePath(groupPath)
      await assertDirectoryPath(root, groupPath)
    } catch (error) {
      result.summary.unreadable += 1
      addIssue(groupPath, 'session-group', error, error?.code === 'session-backup/unsafe-path' ? 'invalid' : 'limited')
      continue
    }
    if (!SESSION_ID_PATTERN.test(group.name)) {
      result.summary.unreadable += 1
      addIssue(groupPath, 'session-group-name', badRequest('Backup group name is not a valid session id'))
      continue
    }

    let entries
    try { entries = await readdir(groupPath, { withFileTypes: true }) }
    catch (error) {
      result.summary.unreadable += 1
      addIssue(groupPath, 'session-group', error)
      continue
    }
    for (const entry of entries) {
      if (SKIP_NAMES.has(entry.name)) continue
      const path = join(groupPath, entry.name)
      let info
      try {
        info = await lstat(path)
        if (!info.isDirectory() || info.isSymbolicLink()) throw unsafePath(path)
        await assertDirectoryPath(root, path)
      } catch (error) {
        result.summary.unreadable += 1
        addIssue(path, 'backup-entry', error, error?.code === 'session-backup/unsafe-path' ? 'invalid' : 'limited')
        continue
      }
      result.summary.discovered += 1
      try {
        const verification = await verifyBackup(path, { ...options, home, backupRoot: root })
        result.summary[verification.status] += 1
        result.summary.issues += verification.errors.length
        result.backups.push({
          path, sessionId: verification.sessionId, status: verification.status,
          checks: verification.checks, errors: verification.errors, verifiedAt: verification.verifiedAt,
        })
      } catch (error) {
        result.summary.invalid += 1
        result.summary.issues += 1
        const issue = { part: 'backup', reason: String(error?.message ?? error).slice(0, 2000), code: error?.code ?? 'session-backup/health-scan' }
        result.backups.push({ path, sessionId: group.name, status: 'invalid', checks: {}, errors: [issue] })
      }
    }
  }
  return finish()
}

function displayLeaf(value) {
  if (typeof value !== 'string' || value.trim() === '' || /[\u0000-\u001f\u007f]/u.test(value)) return undefined
  const leaf = basename(value.replaceAll('\\', '/'))
  return leaf && leaf !== '.' && leaf !== '..' ? leaf : undefined
}

function backupContentsOf(manifest, visit, { backupPath } = {}) {
  const items = []
  const recordedPath = value => typeof value === 'string' && isAbsolute(value) && resolve(value) === value
    && !/[\u0000-\u001f\u007f]/u.test(value) ? value : undefined
  const backupDirectory = recordedPath(backupPath)
  const declared = {
    generated: Array.isArray(manifest?.generatedFiles?.entries),
    artifacts: Array.isArray(manifest?.artifactFiles?.entries),
    attachments: Array.isArray(manifest?.attachmentFiles?.entries),
  }
  const counts = { generated: 0, artifacts: 0, attachments: 0 }
  const includedCounts = { generated: 0, artifacts: 0, attachments: 0 }
  const maxItems = 500
  const push = (category, kind, item, included = true) => {
    const aliases = Array.isArray(item?.aliases)
      ? item.aliases.map(alias => displayLeaf(alias?.name)).filter(Boolean)
      : []
    const names = aliases.slice(0, 5)
    const name = displayLeaf(item?.name) ?? displayLeaf(item?.path)
    if (name !== undefined && names.length === 0) names.push(name)
    counts[category] += 1
    if (included) includedCounts[category] += 1
    if (items.length >= maxItems) return
    const sourcePaths = [...new Set([item?.path, ...(Array.isArray(item?.paths) ? item.paths : [])]
      .map(recordedPath).filter(Boolean))]
    let payloadPath
    if (included && backupDirectory && typeof item?.payload === 'string' && item.payload !== ''
      && !isAbsolute(item.payload) && !/[\u0000-\u001f\u007f]/u.test(item.payload)) {
      const candidate = resolve(backupDirectory, item.payload)
      const rel = relative(backupDirectory, candidate)
      if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) payloadPath = candidate
    }
    const description = {
      id: `${category}:${counts[category]}`,
      category,
      kind,
      names,
      moreNames: Math.max(0, aliases.length - names.length),
      bytes: Number.isSafeInteger(item?.bytes) && item.bytes >= 0 ? item.bytes : 0,
      included,
      sourcePaths,
      ...(payloadPath ? { backupPath: payloadPath } : {}),
      openable: included && kind !== 'directory' && payloadPath !== undefined
        && Number.isSafeInteger(item?.bytes) && item.bytes >= 0 && /^[a-f0-9]{64}$/u.test(item?.sha256 ?? ''),
      itemToken: createHash('sha256').update(JSON.stringify([manifest.sessionId, manifest.createdAt, category, kind, item])).digest('hex'),
    }
    items.push(description)
    visit?.(description, item)
  }
  if (declared.generated) {
    for (const item of manifest.generatedFiles.entries) if (item && typeof item === 'object') push('generated', 'file', item)
    for (const item of Array.isArray(manifest.generatedFiles.directories) ? manifest.generatedFiles.directories : []) {
      if (item && typeof item === 'object') push('generated', 'directory', item)
    }
    for (const item of Array.isArray(manifest.generatedFiles.skipped) ? manifest.generatedFiles.skipped : []) {
      if (item && typeof item === 'object') push('generated', 'file', item, false)
    }
  }
  if (declared.artifacts) {
    for (const item of manifest.artifactFiles.entries) if (item && typeof item === 'object') push('artifacts', 'artifact', item)
    for (const item of Array.isArray(manifest.artifactFiles.skipped) ? manifest.artifactFiles.skipped : []) {
      if (item && typeof item === 'object') push('artifacts', 'artifact', item, false)
    }
  }
  if (declared.attachments) {
    for (const item of manifest.attachmentFiles.entries) {
      if (item && typeof item === 'object') push('attachments', item.kind === 'image' ? 'image' : 'file', item)
    }
  }
  return { available: true, declared, counts, includedCounts, items, truncated: Object.values(counts).reduce((sum, count) => sum + count, 0) > items.length }
}

async function backupContentsManifest(path, root) {
  if (typeof path !== 'string' || path.trim() === '') throw badRequest('path is required')
  const base = resolve(root)
  const target = resolve(path)
  if (path !== target) throw badRequest('path must be absolute and normalized')
  const rel = relative(base, target)
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw notFound('Backup not found')
  const parts = rel.split(sep)
  if (parts.length !== 2) throw notFound('Backup not found')
  const [sessionId] = parts
  try { assertSessionId(sessionId) } catch { throw notFound('Backup not found') }
  await assertDirectoryPath(base, target)
  const manifest = await readManifest(target)
  if (manifest !== undefined && manifest.sessionId !== sessionId) throw notFound('Backup manifest unavailable')
  return manifest
}

/** Read only the declared file-cleanup items in one exact backup directory. */
export async function listBackupContents(path, root) {
  const manifest = await backupContentsManifest(path, root)
  if (manifest === undefined) return { available: false, declared: { generated: false, artifacts: false, attachments: false }, counts: { generated: 0, artifacts: 0, attachments: 0 }, includedCounts: { generated: 0, artifacts: 0, attachments: 0 }, items: [], truncated: false }
  return backupContentsOf(manifest, undefined, { backupPath: path })
}

function fileDesktop(ctx) {
  try {
    const value = ctx.get('desktopFiles')?.hostDesktop()
    if (value && typeof value.available === 'boolean') return value
  } catch { /* Desktop capability is optional; backup lists remain readable. */ }
  return { name: '', available: false, fileManager: null }
}

function fileDesktopOpener(ctx) {
  const files = ctx.get('desktopFiles')
  return files?.open?.bind(files)
}

/** Open or reveal the same validated archived payload without creating copies. */
function createBackupFileOpener(ctx, paths, artifacts) {
  let disposed = false
  ctx.effect(() => () => { disposed = true })
  return async (body, signal) => {
    if (disposed) throw conflict('The file opener is no longer active')
    if (body === null || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !['path', 'itemId', 'itemToken', 'action'].includes(key))
      || typeof body.itemId !== 'string' || !/^[a-f0-9]{64}$/u.test(body.itemToken ?? '') || !['open', 'reveal'].includes(body.action)) {
      throw badRequest('Invalid backup file action')
    }
    const path = assertRequestPath(body.path)
    const root = paths.backupRoot
    return withBackupGroup(backupGroupForPath(root, path), async () => {
      const manifest = await backupContentsManifest(path, root)
      if (manifest === undefined) throw conflict('The backup has no file list; refresh the backup list')
      let selected
      backupContentsOf(manifest, (description, entry) => {
        if (description.id === body.itemId) selected = { description, entry }
      }, { backupPath: path })
      if (!selected?.description.openable || selected.description.itemToken !== body.itemToken) throw conflict('The backed-up file changed or is unavailable; refresh the file list')
      const openFile = fileDesktopOpener(ctx)
      if (!fileDesktop(ctx).available || !openFile) throw conflict('Opening files is not available on this Host')
      const { description } = selected
      if (description.category === 'generated') await validateGeneratedFiles(path, manifest.generatedFiles, { home: paths.home })
      else if (description.category === 'artifacts') await artifacts.validateBackup(manifest.sessionId, path, manifest.artifactFiles)
      else await validateAttachmentPayload(path, manifest.attachmentFiles)
      if (!description.backupPath) throw conflict('The backed-up file has no safe archive path')
      if (signal?.aborted) throw conflict('The file action was canceled')
      const result = await openFile({ path: description.backupPath, ...(body.action === 'reveal' ? { action: 'reveal' } : {}) }, signal)
      if (result?.opened !== true) throw conflict('The Host did not acknowledge opening the file')
      return result
    })
  }
}

/** Reclaim previews created by older versions when their associated files are removed. */
async function cleanupPreviewCopies(paths, { backup, sessionId, attachmentIds } = {}) {
  try {
    const home = paths.home ?? dshHome()
    const store = new BackupPreviewStore(home, { backupRoot: paths.backupRoot ?? backupRoot(home) })
    const result = backup === undefined
      ? await store.removeSession(sessionId, { categories: ['attachments'], attachmentIds })
      : await store.removeBackup(backup)
    return result.removed > 0 || result.retained > 0 || result.failed.length > 0 ? result : undefined
  } catch (error) {
    return { removed: 0, bytes: 0, retained: null, failed: [{ id: backup ?? sessionId, reason: String(error?.message ?? error) }] }
  }
}

/**
 * Copy a backup back into the session store, refusing to overwrite anything.
 * @returns `{ sessionId, title, target, restoredAt }`.
 */
/**
 * Re-register a restored session with the Workspace that owns it.
 *
 * Deleting a session does two things: it removes the directory, and it drops
 * the id from its Workspace record. Copying the directory back therefore
 * restores the bytes but leaves the session invisible — the Sidebar lists
 * Workspace membership, not the raw directory tree. This puts the id back, and
 * lets the harness validate the restored log itself: `attachSession` re-reads
 * the session header from persistence and refuses unless its `cwd` resolves to
 * the Workspace's own path.
 *
 * @param registry - the `workspaceRegistry` service (`{ list, readSessionHeader }`).
 * @param sessionId - the restored session's id.
 * @returns `{ attached: true, workspaceId, placement: 'workspace' }`, or
 *   `{ attached: false, reason, placement }` where `placement` says where the
 *   restored session actually landed: `'ungrouped'` — the Sidebar's native
 *   bucket for sessions that belong to no Workspace (a deleted Workspace, no
 *   matching `cwd`, or a profile without a registry) — or `'unknown'` for the
 *   rare unreadable-header / refused-attach cases, which the caller reports as
 *   a caveat instead of failing a request that already succeeded.
 */
export async function reattachRestoredSession(registry, sessionId) {
  if (registry === undefined || typeof registry.list !== 'function') {
    return { attached: false, reason: 'this profile has no workspace registry', placement: 'ungrouped' }
  }
  let header
  try {
    header = await registry.readSessionHeader(sessionId)
  } catch (error) {
    return {
      attached: false,
      reason: `the restored log has no readable header: ${String(error?.message ?? error)}`,
      placement: 'unknown',
    }
  }
  const cwd = typeof header?.cwd === 'string' ? header.cwd : undefined
  if (cwd === undefined) {
    return { attached: false, reason: 'the restored session header carries no cwd', placement: 'ungrouped' }
  }
  const resolvedCwd = await realpath(cwd).catch(() => cwd)
  for (const workspace of registry.list()) {
    const path = Reflect.get(workspace, 'path')
    if (typeof path !== 'string') continue
    const resolved = await realpath(path).catch(() => path)
    if (path !== cwd && resolved !== cwd && resolved !== resolvedCwd) continue
    try {
      await workspace.attachSession(sessionId)
    } catch (error) {
      return { attached: false, reason: String(error?.message ?? error), placement: 'unknown' }
    }
    return { attached: true, workspaceId: Reflect.get(workspace, 'id') ?? path, placement: 'workspace' }
  }
  return { attached: false, reason: `no workspace has cwd ${cwd}`, placement: 'ungrouped' }
}

export async function restoreBackup(path, options = {}) {
  if (options.keepBackup !== undefined && typeof options.keepBackup !== 'boolean') throw badRequest('keepBackup must be a boolean')
  if (options.keepBackup === true) throw badRequest('Keeping a backup after restore is no longer supported')
  const backups = options.backupRoot ?? backupRoot(options.home ?? dshHome())
  const group = backupGroupForPath(backups, path)
  return withBackupGroup(group, () => withAttachmentReferences(options.home ?? dshHome(), () => restoreBackupNow(path, options)))
}

async function restoreBackupNow(path, options) {
  const home = options.home ?? dshHome()
  const sessions = options.sessionsRoot ?? sessionsRoot(home)
  const backups = options.backupRoot ?? backupRoot(home)
  const source = assertInside(backups, path, 'backup path')
  await assertStoreDirectory(home, backups)
  await assertDirectoryPath(backups, source)
  const manifest = await readManifest(source)
  if (manifest === undefined) throw badRequest(`backup at ${source} has no usable ${MANIFEST_FILE} manifest`)
  // Inspect the complete tree under its saved policy before creating any live-session directory.
  await walkFiles(source, source, [], manifest.logInventoryPolicy)
  await assertFilePayloadManifests(source, manifest)
  await verifyLogInventory(source, manifest)
  const sessionId = assertSessionId(manifest.sessionId)
  if (typeof manifest.sourcePath !== 'string' || manifest.sourcePath === '') {
    throw badRequest(`backup manifest at ${source} has no sourcePath`)
  }
  const destination = assertInside(sessions, manifest.sourcePath, 'manifest sourcePath')
  if (basename(destination) !== sessionId) throw badRequest('manifest sourcePath does not end in its sessionId')
  await assertStoreDirectory(home, sessions, true)
  await assertDirectoryPath(sessions, dirname(destination), true)
  if (await pathExists(destination)) throw conflict(`session "${sessionId}" already exists at ${destination}`)
  await mkdir(dirname(destination), { recursive: true })
  await assertStoreDirectory(home, sessions)
  await assertDirectoryPath(sessions, dirname(destination))
  const artifactStore = new SessionArtifactStore(home)
  const rollbackProtection = generatedProtection(options.ctx, { home, sessionsRoot: sessions, backupRoot: backups }, sessionId)
  const rollbackGuard = options.attachmentGuard
    ?? (options.ctx === undefined ? undefined : observeAttachmentUse(options.ctx, home))
  const attachmentPaths = {
    home,
    ...(options.ctx === undefined ? {} : {
      // Native admissions pin synchronously; the payload rollback calls this
      // directly before unlinking, without yielding to another admission.
      canRollback: entry => rollbackGuard !== undefined
        && observeAttachmentUse(options.ctx, home) === rollbackGuard
        && !rollbackGuard.blocked(entry),
    }),
  }
  await validateGeneratedFiles(source, manifest.generatedFiles, { home })
  await artifactStore.validateBackup(sessionId, source, manifest.artifactFiles)
  await validateAttachmentPayload(source, manifest.attachmentFiles)
  await operationCheckpoint(options, 'restore-validated', { source, destination, sessionId })
  let generatedRestore
  let artifactRestore
  let attachmentRestore
  let createdSession
  const initialSessions = corpusOwner(options.ctx?.get?.('sessions'))
  const initialPersistence = corpusOwner(options.ctx?.get?.('sessionPersistence'))
  const admissionListeners = []
  let admitted = false
  let observedAdmissions = false
  // Remember publication monotonically: a Session can accept input and be
  // detached again before catch runs, making get(id) alone an unsafe proof.
  if (typeof options.ctx?.on === 'function') {
    try {
      for (const event of ['session/created', 'session/event', 'session/disposed']) {
        const dispose = options.ctx.on(event, session => { if (session?.id === sessionId) admitted = true })
        if (typeof dispose !== 'function') throw new Error('Session admission observation is unavailable')
        admissionListeners.push(dispose)
      }
      observedAdmissions = true
    } catch { /* Without complete observation, only an empty directory is removed. */ }
  }
  try {
    await operationCheckpoint(options, 'restore-files-starting', { source, destination, sessionId })
    generatedRestore = await restoreGeneratedFiles(source, manifest.generatedFiles, { home, prepareRollback: rollbackProtection.prepare })
    artifactRestore = await artifactStore.restoreBackup(sessionId, source, manifest.artifactFiles, { prepareRollback: rollbackProtection.prepare })
    attachmentRestore = await restoreAttachmentPayload(source, manifest.attachmentFiles, attachmentPaths)
    // Reserve exclusively so a concurrent session creation cannot be overwritten.
    await mkdir(destination)
    createdSession = await lstat(destination)
    await operationCheckpoint(options, 'restore-log-created', { restoreTarget: await fileIdentity(destination), sessionId })
    for (const entry of await readdir(source, { withFileTypes: true })) {
      if (entry.name === MANIFEST_FILE || PAYLOAD_DIRECTORIES.has(entry.name)) continue
      await assertDirectoryPath(sessions, destination)
      const current = await lstat(destination)
      if (current.dev !== createdSession.dev || current.ino !== createdSession.ino) throw conflict('Restore destination changed while copying')
      await cp(join(source, entry.name), join(destination, entry.name), {
        recursive: true,
        errorOnExist: true,
        force: false,
        filter: path => safeCopyEntry(path, source, manifest.logInventoryPolicy, manifest.inventory),
      })
    }
    await verifyLogInventory(destination, manifest)
    if (generatedRestore.receipt !== undefined) {
      await writeGeneratedRestoreReceipt(destination, generatedRestore.receipt, { home })
    }
  } catch (error) {
    const failures = [error]
    if (createdSession !== undefined) {
      try {
        await assertDirectoryPath(sessions, destination)
        const current = await lstat(destination)
        if (current.dev !== createdSession.dev || current.ino !== createdSession.ino) throw conflict('Partial restore directory changed; retained for inspection')
        const liveStore = options.ctx?.get?.('sessions')
        const persistence = options.ctx?.get?.('sessionPersistence')
        if (admitted || corpusOwner(liveStore) !== initialSessions || corpusOwner(persistence) !== initialPersistence) {
          throw Object.assign(conflict('Restore target was published or its storage changed; retained for inspection'), { path: destination })
        }
        if (liveStore !== undefined && liveStore !== null) {
          if (typeof liveStore.get !== 'function' || liveStore.get(sessionId) != null) {
            throw Object.assign(conflict('Restore target is live or cannot be verified; retained for inspection'), { path: destination })
          }
        }
        // No await after the final admission and identity checks: the Host
        // cannot publish new input during this single synchronous boundary.
        const finalTarget = lstatSync(destination)
        if (finalTarget.dev !== createdSession.dev || finalTarget.ino !== createdSession.ino) {
          throw Object.assign(conflict('Partial restore directory changed; retained for inspection'), { path: destination })
        }
        if ((liveStore != null || persistence != null) && !observedAdmissions) {
          // A provider without lifecycle observation cannot prove this id was
          // never used. rmdir is atomic and never removes any contained bytes.
          rmdirSync(destination)
        } else rmSync(destination, { recursive: true })
      } catch (rollback) { failures.push(rollback) }
    }
    for (const operation of [attachmentRestore, artifactRestore, generatedRestore]) {
      try { await operation?.rollback() } catch (rollback) { failures.push(rollback) }
    }
    if (failures.length > 1) {
      const aggregate = new AggregateError(failures, 'Restore failed; some newly restored files were retained after rollback checks')
      throw aggregate
    }
    throw error
  } finally {
    for (const dispose of admissionListeners.reverse()) {
      try { dispose() } catch (error) { options.logger?.warn?.(`session-backup: restore observer cleanup failed: ${String(error)}`) }
    }
  }
  await operationCheckpoint(options, 'restore-log-complete', { restoreTarget: await fileIdentity(destination), sessionId }, true)
  // Restoration already copied the log; an unsafe/unreadable optional registry
  // cannot turn it into a generic failure before attachment and pinning. Retry
  // checks persisted Session absence, so the retained files stay protected.
  let cleanupWarning
  try {
    await new SessionArtifactStore(home).cancelPending(sessionId)
  } catch (error) {
    cleanupWarning = String(error?.message ?? error)
    options.logger?.warn?.(`session-backup: restored '${sessionId}' but its cleanup marker could not be reset: ${cleanupWarning}`)
  }
  const attachment = await reattachRestoredSession(options.registry, sessionId)
  await operationCheckpoint(options, 'restore-attached', { attachment }, true)
  // Surface the restored Session ahead of every unpinned row: the registry's
  // pin is registry-global (covers the native Ungrouped bucket too) and its
  // `pinned` frame reaches the sidebar live. Best-effort — a restore that
  // already succeeded never fails because a pin was refused (archived id).
  let pinned = false
  const registry = options.registry
  if (registry !== undefined && typeof registry.pinSession === 'function') {
    try {
      await registry.pinSession(sessionId)
      pinned = true
    } catch (error) {
      options.logger?.warn?.(`session-backup: restored but could not pin it: ${String(error)}`)
    }
  }
  // Restoring consumes the backup: the bytes are back at their live location, so
  // the copy is spent — restoring again would only be refused as a conflict
  // anyway. Removal is best-effort (a failed prune never fails a restore that
  // already succeeded) and reported through `backupConsumed`.
  let backupConsumed = false
  let backupTrashPath
  let previews
  try {
    const removed = await removeBackupNow(source, { home, backupRoot: backups, operation: options.operation, operationWarnings: options.operationWarnings, logger: options.logger, trashBackup: options.trashBackup }, { consumed: true })
    previews = removed.previews
    if (removed.trashed === true) backupTrashPath = removed.trashPath
    if (removed.warnings?.length) cleanupWarning = [cleanupWarning, ...removed.warnings].filter(Boolean).join('; ')
    backupConsumed = true
  } catch (error) {
    options.logger?.warn?.(`session-backup: restored but could not remove the backup: ${String(error)}`)
    if (options.trashBackup !== undefined) cleanupWarning = [cleanupWarning, `The session was restored, but its backup could not be moved to Trash and remains at ${source}: ${String(error?.message ?? error)}`].filter(Boolean).join('; ')
  }
  return {
    sessionId,
    title: typeof manifest.title === 'string' ? manifest.title : FALLBACK_TITLE,
    target: destination,
    restoredAt: new Date().toISOString(),
    generatedFiles: { restored: generatedRestore.restored, existing: generatedRestore.existing },
    artifactFiles: { restored: artifactRestore.restored, existing: artifactRestore.existing },
    attachmentFiles: { restored: attachmentRestore.restored, existing: attachmentRestore.existing, legacy: manifest.attachmentFiles === undefined },
    backupConsumed,
    ...(backupTrashPath === undefined ? {} : { backupTrashed: true, backupTrashPath }),
    ...(previews === undefined ? {} : { previews }),
    pinned,
    ...(cleanupWarning === undefined ? {} : { cleanupWarning }),
    ...attachment,
  }
}

/** Delete one backup and apply only this request's explicitly selected file scope. */
export async function removeBackup(path, options = {}) {
  const deletionScope = options.deletionScope === undefined ? 'session' : options.deletionScope
  if (!['session', 'generated', 'attachments', 'all'].includes(deletionScope)) {
    throw badRequest('deletionScope must be session, generated, attachments, or all')
  }
  const backups = options.backupRoot ?? backupRoot(options.home ?? dshHome())
  const group = backupGroupForPath(backups, path)
  return withBackupGroup(group, () => withAttachmentReferences(options.home ?? dshHome(), async () => {
    const home = options.home ?? dshHome()
    const paths = { ...options, home, backupRoot: backups,
      sessionsRoot: options.sessionsRoot ?? sessionsRoot(home),
      storagesRoot: options.storagesRoot ?? join(home, 'storages'),
    }
    const current = removalContext(path, deletionScope, paths)
    const failures = await performBackupRemovals([current], paths)
    if (failures.has(path)) throw failures.get(path)
    return current.partial
  }))
}

const emptySourceCleanup = () => ({ removed: 0, bytes: 0, retained: 0, failed: [] })
const selectsGenerated = current => ['generated', 'all'].includes(current.partial.deletionScope)
const selectsAttachments = current => ['attachments', 'all'].includes(current.partial.deletionScope)
const needsSourceCleanup = current => current.partial.deletionScope !== 'session'
const sourceCleanupComplete = result => result !== undefined && result.retained === 0
  && Array.isArray(result.failed) && result.failed.length === 0
  && (result.deferred ?? 0) === 0 && (result.restartRequired ?? 0) === 0 && (result.directoriesRetained ?? 0) === 0
const sharedRetentionOnly = result => result !== undefined
  && Array.isArray(result.retainedDetails) && result.retainedDetails.length > 0
  && result.retainedDetails.every(item => item.code === 'shared-reference')
  && result.retained === result.retainedDetails.length
  && result.failed?.length === 0 && (result.deferred ?? 0) === 0
  && (result.restartRequired ?? 0) === 0 && (result.directoriesRetained ?? 0) === 0
const cleanupAllowed = (result, confirmShared) => sourceCleanupComplete(result)
  || (confirmShared === true && sharedRetentionOnly(result))
const REMOVAL_PROOF_FIELDS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'nlink']
const removalStamp = info => REMOVAL_PROOF_FIELDS.map(key => String(info[key])).join(':')

function removalContext(path, deletionScope, options) {
  return { partial: { path, deletionScope }, currentOptions: options,
    sessionId: assertSessionId(basename(dirname(path))) }
}

/** Freeze the recovery copy before validating bytes; later metadata cannot bless changed payloads. */
async function backupRemovalProof(path, home) {
  const stamps = new Map()
  const ancestors = new Map()
  let parent = resolve(home)
  const ancestorStamp = info => ['dev', 'ino', 'mode', 'uid'].map(key => String(info[key])).join(':')
  for (const part of ['', ...relative(parent, dirname(path)).split(sep).filter(Boolean)]) {
    if (part) parent = join(parent, part)
    const info = await lstat(parent, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink()) throw unsafePath(parent)
    ancestors.set(parent, ancestorStamp(info))
  }
  const visit = async target => {
    if (stamps.size >= 250000) throw conflict('The selected backup is too large to verify safely')
    const info = await lstat(target, { bigint: true })
    if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())
        || (info.isFile() && info.nlink !== 1n)
        || (typeof process.getuid === 'function' && info.uid !== BigInt(process.getuid()))) throw unsafePath(target)
    stamps.set(target, removalStamp(info))
    if (info.isDirectory()) for (const name of (await readdir(target)).sort()) await visit(join(target, name))
  }
  await visit(path)
  const check = () => {
    for (const [target, expected] of ancestors) {
      let info
      try { info = lstatSync(target, { bigint: true }) }
      catch { throw conflict('The selected backup parent cannot be revalidated; source cleanup was refused') }
      if (!info.isDirectory() || info.isSymbolicLink() || ancestorStamp(info) !== expected) throw conflict('A selected backup parent changed during source cleanup')
    }
    // Parents precede children. A replaced or linked ancestor is refused before
    // any descendant is inspected, including at the synchronous unlink seam.
    for (const [target, expected] of stamps) {
      let info
      try { info = lstatSync(target, { bigint: true }) }
      catch { throw conflict('The selected backup recovery contents cannot be revalidated; the backup was not moved') }
      if (info.isSymbolicLink() || removalStamp(info) !== expected) throw conflict('The selected backup changed during source cleanup; the backup was not moved')
    }
  }
  check()
  return { check }
}

async function cleanupManifest(path, sessionId, proof) {
  const handle = await open(join(path, MANIFEST_FILE), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    proof.check()
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n || info.size > 16n * 1024n * 1024n) throw conflict('The selected backup manifest is unsafe')
    const manifest = JSON.parse(await handle.readFile('utf8'))
    if (removalStamp(await handle.stat({ bigint: true })) !== removalStamp(info)) throw conflict('The selected backup manifest changed while reading')
    proof.check()
    if (manifest?.sessionId !== sessionId || manifest.dirName !== basename(path) || manifest.consistent !== true
        || ![1, 2, 3, MANIFEST_VERSION].includes(manifest.version)) throw conflict('The selected backup manifest cannot authorize source cleanup')
    return { ...manifest, path }
  } finally { await handle.close() }
}

function incompleteBackupCleanup(current, error) {
  const reason = String(error?.message ?? error)
  const skipped = error?.details?.cleanupSkipped
  if (skipped !== undefined) current.partial.cleanupSkipped = skipped
  Object.assign(current.partial, { backupRetained: true, reason })
  return failure('session-backup/cleanup-incomplete',
    `Selected source cleanup did not complete; the backup remains at its original location. ${reason}`, 409,
    { ...current.partial })
}

/** One shared single/batch engine. Recovery payloads remain in the library through every source check. */
async function performBackupRemovals(contexts, paths, referenceCopies = paths.referenceCopies ?? [], referenceState = {}) {
  const failures = new Map()
  const confirmShared = paths.confirmShared === true
  const artifacts = new SessionArtifactStore(paths.home)
  const cleanupPaths = { ...paths, referenceCopies }
  const uploads = new AttachmentCleanupStore(paths.home, cleanupPaths)
  const fail = (current, error) => {
    if (needsSourceCleanup(current) && current.backupTarget !== undefined) error = incompleteBackupCleanup(current, error)
    else if (current.backupTarget !== undefined) {
      Object.assign(current.partial, { backupRetained: true, reason: String(error?.message ?? error) })
      error.details = { ...error.details, ...current.partial }
    }
    failures.set(current.partial.path, error)
  }
  const viable = current => !failures.has(current.partial.path)
  const approved = () => new Set(contexts.filter(viable).map(current => current.partial.path))
  const retentionCheck = async current => {
    const retention = await backupRetentionStatus(paths, current.sessionId, approved())
    if (retention !== undefined) throw conflict(retention.reason, { cleanupSkipped: { code: retention.code } })
  }
  const enforceRetention = async () => {
    // A failed selected item is a retained reference. Removing it from the
    // approved set may also protect another selected generated snapshot.
    let changed
    do {
      changed = false
      for (const current of contexts.filter(current => viable(current) && selectsGenerated(current))) {
        try { await retentionCheck(current) }
        catch (error) { fail(current, error); changed = true }
      }
    } while (changed)
  }
  const generated = async (current, preflight, ids, plannedPaths) => {
    const copy = current.copy
    const options = { preflight, plannedPaths, verifyBackup: current.proof.check, trashItem: cleanupPaths.trashItem }
    if (ids !== undefined) return await cleanupDeliveredSources(paths.ctx, current.sessionId, cleanupPaths, ids, [copy], options)
    let result = await removeBackedArtifacts(paths.ctx, current.sessionId, cleanupPaths, artifacts,
      copy.artifactFiles.entries.map(entry => entry.id), [copy], options)
    result = combineCleanup(result, await cleanupDeliveredSources(paths.ctx, current.sessionId, cleanupPaths,
      [...copy.generatedFiles.entries, ...(preflight ? copy.generatedFiles.directories ?? [] : [])].map(entry => entry.id), [copy], options))
    return result
  }
  const attachments = async (current, preflight) => {
    const observer = paths.attachmentGuard ?? observeAttachmentUse(paths.ctx, paths.home)
    return await uploads.removeSelected(current.sessionId, current.copy.attachmentFiles.entries.map(entry => entry.id), {
      includeBackups: true, preflight, guard: observer,
      prepareLive: () => prepareAttachmentLiveCheck(paths.ctx, paths, observer), verifyBackup: current.proof.check,
    })
  }
  // Revoke previous broad retry intent before this request can authorize any
  // source work. Snapshot choices never create a new queued sweep.
  for (const current of contexts) {
    const { path } = current.partial
    if (selectsGenerated(current)) current.partial.cleanup = emptySourceCleanup()
    if (selectsAttachments(current)) current.partial.attachments = { ...emptySourceCleanup(), deferred: 0 }
    try {
      await assertStoreDirectory(paths.home, paths.backupRoot)
      if (!(await assertDirectoryPath(paths.backupRoot, path, true))) throw notFound(`no backup at ${path}`)
      current.backupTarget = await fileIdentity(path)
      assertBackupTrashSupported(current.currentOptions)
      await artifacts.cancelPending(current.sessionId)
      await uploads.cancelPending(current.sessionId)
      if (needsSourceCleanup(current)) {
        current.proof = await backupRemovalProof(path, paths.home)
        current.copy = await cleanupManifest(path, current.sessionId, current.proof)
      } else current.copy = await readManifest(path)
    } catch (error) { fail(current, error) }
  }
  const plannedPaths = new Set(contexts.filter(current => viable(current) && selectsGenerated(current))
    .flatMap(current => [...(current.copy.generatedFiles?.entries ?? []), ...(current.copy.generatedFiles?.directories ?? [])].map(entry => entry.path)))
  for (const current of contexts.filter(current => viable(current) && needsSourceCleanup(current))) {
    try {
      if (referenceState.reason !== undefined) throw conflict(referenceState.reason)
      if (typeof paths.ctx?.get !== 'function') throw conflict('The Host context is unavailable; selected source cleanup cannot be verified')
      await assertDeletedSession(paths.ctx, current.sessionId, paths)
      const logs = await verifyLogInventory(current.copy.path, current.copy)
      if (logs.status !== 'healthy') throw conflict('The backup log recovery contents cannot be verified')
      current.proof.check()
      if (selectsGenerated(current)) {
        if (!Array.isArray(current.copy.generatedFiles?.entries) || !Array.isArray(current.copy.artifactFiles?.entries)) throw conflict('The selected backup has no complete generated-file manifests')
        // A selected but unknown peer cannot disappear from reference protection
        // simply because its request chooses the session-only scope.
        for (const peer of contexts.filter(viable)) {
          if (peer.copy?.sessionId !== current.sessionId) throw conflict('A selected backup manifest is unavailable; its references were retained')
        }
      }
    } catch (error) {
      const failed = { ...emptySourceCleanup(), retained: null, failed: [{ id: current.sessionId, reason: String(error?.message ?? error) }] }
      if (selectsGenerated(current)) current.partial.cleanup = failed
      if (selectsAttachments(current)) current.partial.attachments = { ...failed, deferred: 0 }
      fail(current, error); continue
    }
    // Check every selected category before any category starts deleting. Keep
    // preflight results at zero reclaimed bytes, including a later category failure.
    if (selectsGenerated(current)) {
      try {
        const skipped = [...(current.copy.generatedFiles.skipped ?? []), ...(current.copy.artifactFiles.skipped ?? [])]
        if (skipped.length > 0) throw conflict(`Selected generated contents include unverified sources: ${skipped[0].reason ?? 'unknown state'}`)
        current.partial.cleanup = await generated(current, true, undefined, plannedPaths)
      } catch (error) { current.partial.cleanup = { ...emptySourceCleanup(), retained: null, failed: [{ id: current.sessionId, reason: String(error?.message ?? error) }] } }
    }
    if (selectsAttachments(current)) {
      try {
        if (!Array.isArray(current.copy.attachmentFiles?.entries)) throw conflict('The selected backup has no attachment manifest')
        await validateAttachmentPayload(current.copy.path, current.copy.attachmentFiles)
        current.partial.attachments = await attachments(current, true)
      } catch (error) { current.partial.attachments = { ...emptySourceCleanup(), retained: null, deferred: 0, failed: [{ id: current.sessionId, reason: String(error?.message ?? error) }] } }
    }
    const results = [current.partial.cleanup, current.partial.attachments].filter(Boolean)
    const incomplete = results.find(result => !sourceCleanupComplete(result))
    const sharedOnly = results.some(result => result.retainedDetails?.length > 0)
      && results.every(result => sourceCleanupComplete(result) || sharedRetentionOnly(result))
    if (incomplete && sharedOnly && confirmShared) {
      current.partial.sharedRetained = results.flatMap(result => result.retainedDetails ?? [])
    } else if (incomplete && sharedOnly) {
      const sharedRetained = results.flatMap(result => result.retainedDetails ?? [])
      current.partial.sharedConfirmationRequired = true
      current.partial.sharedRetained = sharedRetained
      fail(current, conflict('The shared files were kept and no files or backup were deleted. Confirm to keep these shared files and delete the remaining eligible files and this backup.', { sharedConfirmationRequired: true, sharedRetained }))
    } else if (incomplete) fail(current, conflict(incomplete.failed?.[0]?.reason ?? incomplete.retainedDetails?.[0]?.reason ?? 'Selected files remain protected or deferred'))
    else if (paths.preflightOnly !== true) try {
      current.proof.check()
      await operationCheckpoint(current.currentOptions, 'remove-source-preflight-complete', { backupPath: current.partial.path, backupTarget: current.backupTarget, sessionId: current.sessionId })
    } catch (error) { fail(current, error) }
  }
  if (paths.preflightOnly === true) return failures
  await enforceRetention()
  for (const current of contexts.filter(current => viable(current) && needsSourceCleanup(current))) {
    try {
      await assertDeletedSession(paths.ctx, current.sessionId, paths)
      if (selectsGenerated(current)) await retentionCheck(current)
      current.proof.check()
      await operationCheckpoint(current.currentOptions, 'remove-source-cleanup-starting', { backupPath: current.partial.path, backupTarget: current.backupTarget, sessionId: current.sessionId })
      if (selectsGenerated(current)) {
        current.partial.cleanup = emptySourceCleanup()
        current.partial.cleanup = await generated(current, false)
        if (!cleanupAllowed(current.partial.cleanup, confirmShared)) throw conflict('Selected generated sources were retained or could not all be removed')
      }
      if (selectsAttachments(current)) {
        current.partial.attachments = { ...emptySourceCleanup(), deferred: 0 }
        current.partial.attachments = await attachments(current, false)
        if (!cleanupAllowed(current.partial.attachments, confirmShared)) throw conflict('Selected uploaded copies were retained, deferred, or could not all be removed')
      }
    } catch (error) { fail(current, error) }
  }
  await enforceRetention()
  // A parent in one selected snapshot may contain a child owned by another.
  // Only successful selected file work can authorize the final empty rmdir.
  const directories = contexts.filter(current => viable(current) && selectsGenerated(current))
    .flatMap(current => (current.copy.generatedFiles.directories ?? []).map(entry => ({ current, entry })))
    .sort((left, right) => right.entry.path.split(sep).length - left.entry.path.split(sep).length)
  for (const { current, entry } of directories) {
    if (!viable(current)) continue
    try {
      await assertDeletedSession(paths.ctx, current.sessionId, paths)
      await retentionCheck(current)
      current.partial.cleanup = combineCleanup(current.partial.cleanup, await generated(current, false, [entry.id]))
      if (!sourceCleanupComplete(current.partial.cleanup)) throw conflict('Selected generated directories could not all be removed')
    } catch (error) { fail(current, error) }
  }
  // A read-only final check detects re-created sources and provider/reference
  // changes without retrying deletion. Already cleaned counts remain untouched.
  for (const current of contexts.filter(current => viable(current) && needsSourceCleanup(current))) {
    try {
      await assertDeletedSession(paths.ctx, current.sessionId, paths)
      for (const check of [
        ...(selectsGenerated(current) ? [() => generated(current, true, undefined, new Set())] : []),
        ...(selectsAttachments(current) ? [() => attachments(current, true)] : []),
      ]) {
        const result = await check()
        if (!cleanupAllowed(result, confirmShared) || (result.ready ?? 0) !== 0) throw conflict('Selected original locations are not confirmed empty after cleanup')
      }
      current.proof.check()
      await operationCheckpoint(current.currentOptions, 'remove-source-cleanup-complete', { cleanup: current.partial.cleanup, attachments: current.partial.attachments }, true)
    } catch (error) { fail(current, error) }
  }
  await enforceRetention()
  for (const current of contexts) {
    if (!viable(current)) continue
    try {
      if (needsSourceCleanup(current) && referenceState.reason !== undefined) throw conflict(referenceState.reason)
      if (selectsGenerated(current)) await retentionCheck(current)
      if (needsSourceCleanup(current)) await assertDeletedSession(paths.ctx, current.sessionId, paths)
      const removal = await removeBackupNow(current.partial.path, current.currentOptions, {
        expectedTarget: current.backupTarget, verifyBackup: current.proof?.check,
      })
      Object.assign(current.partial, removal)
      if (current.copy?.sessionId === current.sessionId) referenceCopies.push({ ...current.copy, path: removal.trashPath, trashTarget: await fileIdentity(removal.trashPath) })
    } catch (error) {
      // A native Trash failure can have an uncertain dispatch result. Preserve
      // its honest location status instead of claiming an unverified rollback.
      let retained = false
      try { const info = await fileIdentity(current.partial.path); retained = info?.dev === current.backupTarget?.dev && info?.ino === current.backupTarget?.ino } catch { /* Unknown. */ }
      if (retained) fail(current, error)
      else {
        referenceState.reason = 'A selected backup Trash result could not be confirmed; its references cannot be revalidated, so original files were retained'
        failures.set(current.partial.path, Object.assign(error, { details: { ...error.details, ...current.partial, backupRetained: false } }))
      }
    }
  }
  // Derived caches remain best effort after a successful backup removal.
  for (const current of contexts.filter(current => viable(current) && current.partial.removedAt)) {
    if (typeof paths.ctx?.get !== 'function') continue
    try {
      await assertDeletedSession(paths.ctx, current.sessionId, paths)
      const retention = await backupRetentionStatus(paths, current.sessionId)
      if (retention !== undefined) {
        current.partial.retainedReason = retention.reason
        if (retention.code === 'retained-backup') current.partial.cleanupSkipped = { code: retention.code }
        else current.partial.warnings = [...(current.partial.warnings ?? []), retention.reason]
      } else {
        const warnings = await cascadeCaches(paths.ctx, current.sessionId, paths)
        if (warnings.length > 0) current.partial.warnings = [...(current.partial.warnings ?? []), ...warnings]
      }
    } catch (error) {
      const skipped = error?.details?.cleanupSkipped
      if (skipped) { current.partial.cleanupSkipped = skipped; current.partial.retainedReason = String(error?.message ?? error) }
      else current.partial.warnings = [...(current.partial.warnings ?? []), String(error?.message ?? error)]
    }
  }
  return failures
}

async function removeBackupNow(path, options, { consumed = false, expectedTarget, verifyBackup } = {}) {
  const home = options.home ?? dshHome()
  const backups = options.backupRoot ?? backupRoot(home)
  const target = assertInside(backups, path, 'backup path')
  await assertStoreDirectory(home, backups)
  if (!(await assertDirectoryPath(backups, target, true))) throw notFound(`no backup at ${target}`)
  if (!consumed || options.trashBackup !== undefined) assertBackupTrashSupported(options)
  const expected = expectedTarget ?? await fileIdentity(target)
  const current = await fileIdentity(target)
  if (current?.dev !== expected?.dev || current?.ino !== expected?.ino) throw conflict('The selected backup directory was replaced before removal')
  await operationCheckpoint(options, 'remove-backup-starting', { backupPath: target, backupTarget: expected, sessionId: basename(dirname(target)),
    ...(consumed ? {} : { removalMode: 'trash' }) })
  let recycled
  verifyBackup?.()
  if (consumed && options.trashBackup === undefined) await rm(target, { recursive: true, force: true })
  else {
    recycled = await (options.trashBackup ?? trashBackupDirectory)(target, { ...options, expected })
    if (typeof recycled?.trashPath !== 'string' || !isAbsolute(recycled.trashPath) || resolve(recycled.trashPath) !== recycled.trashPath) {
      throw failure('session-backup/trash-unconfirmed', 'The system Trash result could not be confirmed; inspect Trash before retrying', 409)
    }
    if (await pathExists(target)) throw conflict('The backup still exists at its original path; the Trash result was not confirmed')
    const moved = await fileIdentity(recycled.trashPath)
    if (moved?.dev !== expected.dev || moved?.ino !== expected.ino) throw conflict('The recycled backup identity does not match its original directory')
    recycled = { trashed: true, trashPath: recycled.trashPath, trashTarget: moved }
  }
  await operationCheckpoint(options, 'remove-backup-complete', { backupRemoved: true,
    ...(recycled === undefined ? {} : { backupTrashed: true, trashPath: recycled.trashPath, trashTarget: recycled.trashTarget }) }, true)
  const group = dirname(target)
  const warnings = []
  if (group !== backups) {
    await rmdir(group).catch((error) => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') {
        const warning = `The backup was removed, but its empty group could not be pruned: ${group}: ${String(error?.message ?? error)}`
        warnings.push(warning)
        options.logger?.warn?.(`session-backup: ${warning}`)
      }
    })
  }
  const previews = await cleanupPreviewCopies({ ...options, home, backupRoot: backups }, { backup: target })
  return { path: target, removedAt: new Date().toISOString(),
    ...(recycled === undefined ? {} : { trashed: true, trashPath: recycled.trashPath }), ...(previews === undefined ? {} : { previews }),
    ...(warnings.length === 0 ? {} : { warnings }) }
}

/** Keep each authorized payload available until its source cleanup has been checked. */
async function removeBackupBatch(items, options, tracked) {
  if (!Array.isArray(items) || items.length === 0) throw badRequest('items must be a nonempty backup selection')
  const paths = new Set()
  const ids = new Set()
  const groups = new Map()
  const entries = items.map(item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).some(key => !['path', 'deletionScope', 'operationId'].includes(key))
      || !['session', 'generated', 'attachments', 'all'].includes(item.deletionScope)
      || typeof item.operationId !== 'string' || !/^(?:op-)?[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(item.operationId)) {
      throw badRequest('Each batch item needs a backup path, deletionScope, and operationId')
    }
    const path = assertInside(options.backupRoot, assertRequestPath(item.path), 'backup path')
    if (path !== item.path || relative(options.backupRoot, path).split(sep).length !== 2) throw badRequest('path must name one normalized backup entry')
    const sessionId = assertSessionId(basename(dirname(path)))
    if (paths.has(path) || ids.has(item.operationId.toLowerCase())) throw badRequest('Batch paths and operation ids must be unique')
    paths.add(path)
    ids.add(item.operationId.toLowerCase())
    const entry = { path, deletionScope: item.deletionScope, operationId: item.operationId, sessionId }
    if (!groups.has(sessionId)) groups.set(sessionId, [])
    groups.get(sessionId).push(entry)
    return entry
  })
  const results = new Map()
  const recycledCopies = []
  const referenceState = {}
  if (options.confirmShared !== true && groups.size > 1) {
    const preflightFailures = new Map()
    for (const [sessionId, group] of groups) {
      try {
        await withBackupGroup(resolve(options.backupRoot, sessionId), () => withAttachmentReferences(options.home, async () => {
          const contexts = new Map(group.map(item => [item.path,
            removalContext(item.path, item.deletionScope, { ...options, preflightOnly: true })]))
          const failures = await performBackupRemovals([...contexts.values()], { ...options, preflightOnly: true }, [], {})
          for (const [path, error] of failures) preflightFailures.set(path, { current: contexts.get(path), error })
        }))
      } catch (error) {
        for (const item of group) if (!preflightFailures.has(item.path)) preflightFailures.set(item.path, { error })
      }
    }
    if ([...preflightFailures.values()].some(({ current }) => current?.partial?.sharedConfirmationRequired === true)) {
      return { items: entries.map(item => {
        const failed = preflightFailures.get(item.path)
        const error = failed?.error ?? conflict('This batch contains shared files; confirm the full shared list before any removal')
        return { path: item.path, operationId: item.operationId, success: false, error: httpOperationError(error),
          result: failed?.current ? failed.current.partial : {
            path: item.path, deletionScope: item.deletionScope, backupRetained: true,
            sharedConfirmationRequired: true, reason: 'Batch confirmation is required before any file or backup is removed',
          } }
      }) }
    }
  }
  // Completed workers are never re-entered. If a selected entry is already
  // absent, its old references cannot authorize any fresh source deletion.
  for (const item of entries) {
    try {
      if (!(await pathExists(item.path))) referenceState.reason = 'A selected backup is no longer in the library; its references cannot be revalidated, so original files were retained'
    } catch { referenceState.reason = 'A selected backup location is unknown; its references cannot be revalidated, so original files were retained' }
  }
  for (const [sessionId, group] of groups) {
    const authorization = group.map(({ path, deletionScope, operationId }) => ({ path, deletionScope, operationId }))
    try { await withBackupGroup(resolve(options.backupRoot, sessionId), () => withAttachmentReferences(options.home, async () => {
      const contexts = new Map()
      let failures = new Map()
      // Nest only the receipt lifetimes; all file operations above remain sequential.
      // A completed or refused operation never enters its worker, so continue separately.
      const track = async index => {
        if (index === group.length) {
          try { failures = await performBackupRemovals([...contexts.values()], options, recycledCopies, referenceState) }
          catch (error) { for (const [path, current] of contexts) if (!current.partial.removedAt && !failures.has(path)) failures.set(path, needsSourceCleanup(current) ? incompleteBackupCleanup(current, error) : error) }
          return
        }
        const item = group[index]
        let entered = false
        try {
          const result = await tracked('remove', item, { path: item.path, deletionScope: item.deletionScope,
            authorization: { path: item.path, deletionScope: item.deletionScope, batch: authorization } }, async operationOptions => {
            entered = true
            const current = removalContext(item.path, item.deletionScope, { ...options, ...operationOptions })
            contexts.set(item.path, current)
            await track(index + 1)
            if (failures.has(item.path)) throw failures.get(item.path)
            if (!current.partial.removedAt) throw conflict('The batch item did not establish backup removal')
            return current.partial
          })
          results.set(item.path, { path: item.path, operationId: item.operationId, success: true, result })
        } catch (error) {
          const current = contexts.get(item.path)
          const partial = current?.partial
          if (partial && current.currentOptions.operationWarnings?.length > 0) partial.recordingWarning = current.currentOptions.operationWarnings.join('; ')
          results.set(item.path, { path: item.path, operationId: item.operationId, success: false,
            error: httpOperationError(error), ...(partial ? { result: partial } : {}) })
        }
        if (!entered) await track(index + 1)
      }
      await track(0)
    })) } catch (error) {
      for (const item of group) if (!results.has(item.path)) results.set(item.path, { path: item.path, operationId: item.operationId, success: false,
        error: httpOperationError(error) })
    }
  }
  return { items: entries.map(item => results.get(item.path)) }
}

// ---------------------------------------------------------------------------
// Delete engine — the permanent-deletion cascade, self-contained
// ---------------------------------------------------------------------------

/** Lease-probe attempts and backoff: bounded so a batch stays responsive. */
const BUSY_RETRY_ATTEMPTS = 12
const BUSY_RETRY_DELAY_MS = 200
/** Transient lease/handle errors get a few quick retries before refusal. */
const REMOVE_RETRY_ATTEMPTS = 2
const REMOVE_RETRY_DELAY_MS = 50
/** One settle poll between activity checks while a stop lands. */
const STOP_SETTLE_POLL_MS = 300
/** Ceiling for waiting out a stop: turn cancellation, job abort and handle
 * closure each add their own async tail; past this the lease probe decides. */
const STOP_SETTLE_MAX_MS = 15000
/** Ids this process destroyed, so a repeat NotFound answers idempotently. */
const removed = new Set()
/** One delete per id at a time: a double-confirmed dialog shares the first outcome. */
const deleting = new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const notFoundError = (sessionId) =>
  failure('session/not-found', `session "${sessionId}" not found`, 404, { sessionId })
const busyError = (sessionId, activity) =>
  failure('workspace/session-active', `cannot delete session '${sessionId}': the session is active`, 409, { sessionId, activity })
const internalError = (sessionId, what, cause) =>
  Object.defineProperty(failure('gateway/internal', `cannot delete session '${sessionId}': ${what}`, 500,
    { sessionId, cause: serializeOperationError(cause).message }), 'cause', { value: cause, configurable: true, writable: true })

/** Persistence error names used by both the alpha.3 and rc.2 jsonl backends. */
const isNotFoundErr = (e) => serializeOperationError(e).name === 'SessionPersistenceNotFoundError'
async function sessionSnapshot(persistence, sessionId) {
  try { return await persistence.stat(sessionId) }
  catch (error) {
    if (isNotFoundErr(error)) return undefined
    throw error
  }
}
const isBusyErr = (e) =>
  ['SessionPersistenceActiveError', 'SessionAlreadyOwnedError'].includes(serializeOperationError(e).name)

/**
 * The activity gate, asked exactly like the kernel's archive gate: the
 * `workspace/session-activity` waterfall with an empty default, so every
 * shipped provider (turn / job / subagent / schedule) answers.
 * @returns the active items. After a failed stop, no answer counts as unknown.
 */
async function askActivity(ctx, sessionId, { requireAnswer = false } = {}) {
  const fallback = requireAnswer ? [{ kind: 'unknown' }] : []
  if (typeof ctx.waterfall !== 'function') return fallback
  try {
    const event = 'workspace/session-activity'
    const empty = []
    // Idle Cordis providers may forward next() unchanged. Distinguish that
    // case from a waterfall with no listeners after a failed stop.
    const canEnumerate = requireAnswer && typeof ctx.events?.dispatch === 'function'
    if (canEnumerate && ![...ctx.events.dispatch('waterfall', [event, { sessionId }])].length) return fallback
    const activity = await ctx.waterfall(event, { sessionId }, () => Promise.resolve(empty))
    if (requireAnswer && !canEnumerate && activity === empty) return fallback
    return Array.isArray(activity) ? activity : fallback
  } catch {
    // A provider that throws must not become a silent delete: treat as active.
    return [{ kind: 'unknown' }]
  }
}

/** A failed stop may proceed only after an explicit idle confirmation. */
async function stopSessionActivity(ctx, sessionId) {
  if (typeof ctx.parallel === 'function') {
    try {
      await ctx.parallel('workspace/session-stop', { sessionIds: [sessionId] })
    } catch (error) {
      ctx.logger?.warn?.(`session-backup: session-stop providers failed for '${sessionId}': ${String(error)}`)
      const activity = await askActivity(ctx, sessionId, { requireAnswer: true })
      if (activity.length > 0) throw busyError(sessionId, activity)
      return 'A stop provider failed, but the session was confirmed idle.'
    }
  }
}

async function purgeSchedule(ctx, sessionId) {
  const schedule = ctx.get('schedule')
  if (schedule === undefined || schedule === null) return
  try {
    if (typeof schedule.catalog !== 'function' || typeof schedule.edit !== 'function') {
      throw new Error('The schedule service does not support removing session tasks')
    }
    const sessionTasks = async () => {
      // Modern list() is Host-wide and paginated; catalog() includes every task.
      const rows = await schedule.catalog()
      if (!Array.isArray(rows)) throw new Error('The schedule service returned an invalid task catalog')
      const ids = new Set()
      for (const row of rows) {
        const target = row?.target
        if (typeof row?.id !== 'string' || row.id === '' || ids.has(row.id)
          || !['session', 'new_once', 'new'].includes(target?.kind)
          || (target.kind !== 'new' && (typeof target.sessionId !== 'string' || target.sessionId === ''))
          || (row.updatedAt != null && typeof row.updatedAt !== 'string')) {
          throw new Error('The schedule service returned an invalid task entry')
        }
        ids.add(row.id)
      }
      // Historical involvement and prior deliveries do not determine the target.
      return rows.filter(row => row.target.kind !== 'new' && row.target.sessionId === sessionId)
    }
    for (const row of await sessionTasks()) {
      const result = await schedule.edit({ id: row.id, action: 'delete', expectedUpdatedAt: row.updatedAt ?? null })
      if (result?.id !== row.id || (result.deleted !== true && result.code !== 'schedule_not_found')) {
        throw new Error(result?.code === 'schedule_conflict'
          ? 'A scheduled reminder changed during removal; retry deletion'
          : 'The schedule service did not confirm task removal')
      }
    }
    if ((await sessionTasks()).length > 0) throw new Error('Scheduled reminders remain after removal')
  } catch (error) {
    throw internalError(sessionId, 'its scheduled reminders could not be removed', error)
  }
}

/** Best-effort: a live Agent's factory-owned disposer, when this kernel has one. */
async function disposeLiveAgent(ctx, sessionId) {
  const agents = ctx.get('agents')
  if (typeof agents?.disposeAgent !== 'function') return
  try {
    await agents.disposeAgent(sessionId)
  } catch (error) {
    ctx.logger?.warn?.(`session-backup: disposing live agent for '${sessionId}' failed: ${String(error)}`)
  }
}

/**
 * Only an authorized stop cancels the bare Agent. Idle-only admission checks
 * synchronously guard detachment, which starts write-handle retirement.
 *
 * On rc.2 the agent teardown is a capability: only the creator's AgentHandle
 * holds `dispose()`, and `ctx.agents.get()` returns a bare Agent — a plugin can
 * never reach that handle by id. The detach seam is the entry itself: both
 * kernels keep the store map as a TS-`private` (not `#private`) field whose
 * entries carry `detach()`, the same seam `dsh-delete-session` rides, and it
 * fires `session/disposed` — the event whose (fire-and-forget) handler closes
 * the persistence write handle. Everything is feature-detected: a kernel that
 * hides the store keeps stop-authorized lease retries; idle-only deletion must
 * prove synchronous detachment for every loaded Session.
 * @returns `true` when an entered entry was detached.
 */
async function quiesceAndDetach(ctx, sessionId, { stopActivity = false, checkIdle, orphaned = false } = {}) {
  checkIdle?.()
  const agents = ctx.get('agents')
  const agent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  if (stopActivity && agent !== undefined && agent !== null) {
    try {
      if (typeof agent.cancel === 'function') agent.cancel({ kind: 'user' })
    } catch {
      // the agent may already be settling
    }
    if (typeof agent.whenIdle === 'function') {
      let timeout
      try {
        await Promise.race([agent.whenIdle(), new Promise(resolve => { timeout = setTimeout(resolve, 10000) })])
      } catch {
        // a rejected whenIdle still leaves the detach below authoritative
      } finally { clearTimeout(timeout) }
    }
  }
  let detached = false
  const sessions = ctx.get('sessions')
  if (sessions !== undefined && sessions !== null) {
    // Cancel/whenIdle can append after the preflight. Disposal closes writers
    // asynchronously, so surface any drain failure while retry is still safe.
    const live = sessions.get?.(sessionId)
    // A residual entry with no stored log may have no writer to flush.
    if (live != null && (!orphaned || typeof sessions.flush === 'function')) {
      const seq = live.seq
      try {
        await flushStoredEvents(sessions, live)
      } catch (error) {
        throw internalError(sessionId, 'its final events could not be saved. The session was not deleted', error)
      }
      if (sessions.get(sessionId) !== live || live.seq !== seq) throw busyError(sessionId, [{ kind: 'unknown' }])
    }
    try {
      const store = Reflect.get(sessions, 'store')
      if (store !== undefined && store !== null && typeof store.get === 'function') {
        const entry = store.get(sessionId)
        if (entry !== undefined && entry !== null && typeof entry.detach === 'function') {
          // An idle admission check and detach share one synchronous boundary.
          // Store-owned Sessions refuse further appends after detachment.
          checkIdle?.()
          if (live != null && (entry.session !== live || entry.appending || entry.detachRequested)) {
            throw busyError(sessionId, [{ kind: 'unknown' }])
          }
          if (!stopActivity && agent != null && (entry.session !== agent.session
            || entry.announcement !== 'complete' || entry.appending || entry.detachRequested)) {
            throw busyError(sessionId, [{ kind: 'unknown' }])
          }
          entry.detach()
          detached = true
        }
      }
    } catch (error) {
      if (error?.code === 'workspace/session-active') throw error
      if (!stopActivity && sessions.get?.(sessionId) != null) throw busyError(sessionId, [{ kind: 'unknown' }])
      ctx.logger?.warn?.(`session-backup: detaching session '${sessionId}' failed: ${String(error)}`)
    }
  }
  if (!stopActivity && sessions?.get?.(sessionId) != null) throw busyError(sessionId, [{ kind: 'unknown' }])
  try {
    // Hosts without a retirement registry rely on the lease probe below.
    await ctx.get('sessionPersistence')?.retirements?.get?.(sessionId)
  } catch (error) {
    throw internalError(sessionId, 'its session writer failed to close. The session log was not deleted', error)
  }
  checkIdle?.()
  return detached
}

/** An idle-only request may release ownership, but never cancel admitted work. */
function idleInboxEmpty(agent) {
  return Array.isArray(agent?.inbox?.nextTurn) && Array.isArray(agent.inbox.nextStep)
    && agent.inbox.nextTurn.length === 0 && agent.inbox.nextStep.length === 0
}

function idleDeletionGuard(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  const agents = ctx.get('agents')
  const originalAgent = agents?.get?.(sessionId)
  // A failed removal can leave a detached Session on its still-entered Agent.
  // Its maintenance reservation and sequence remain authoritative on a retry.
  const original = sessions?.get?.(sessionId) ?? originalAgent?.session
  const originalEntry = sessions == null ? undefined : Reflect.get(sessions, 'store')?.get?.(sessionId)
  const version = Number.isSafeInteger(original?.seq) ? original.seq : undefined
  const changed = () => busyError(sessionId, [{ kind: 'unknown' }])
  const check = () => {
    const currentSessions = ctx.get('sessions')
    const current = currentSessions?.get?.(sessionId)
    const agent = ctx.get('agents')?.get?.(sessionId)
    const entry = current == null ? undefined : Reflect.get(currentSessions, 'store')?.get?.(sessionId)
    if ((version !== undefined && (corpusOwner(currentSessions) !== corpusOwner(sessions) || original.seq !== version))
      || (current != null && current !== original)
      || (current != null && (version === undefined || entry !== originalEntry || entry?.session !== original
        || typeof entry?.detach !== 'function' || entry.announcement !== 'complete' || entry.appending || entry.detachRequested))
      || (agent == null) !== (originalAgent == null)
      || (agent != null && originalAgent != null && corpusOwner(agent) !== corpusOwner(originalAgent))
      || (agent != null && (version === undefined || agent.session !== original || !idleInboxEmpty(agent)))
      || agent?.status === 'running') throw changed()
  }
  return { check, recheck: async () => {
    const activity = await askActivity(ctx, sessionId)
    if (activity.length > 0) throw busyError(sessionId, activity)
    check()
  } }
}

/**
 * Flush every write handle, then prove exclusive ownership of the id's write
 * lease: a successful `open(id,'write')` means no other writer lives, and the
 * handle stays open across final backup and filesystem removal. Busy is
 * retried (a detach's lease retirement lands asynchronously) and, once
 * exhausted, refused as active with an empty activity list — exactly the
 * kernel's empty-activity lease refusal.
 */
async function acquireDeletionLease(ctx, sessionId, admission = {}) {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined || persistence === null) return
  if (typeof persistence.flush === 'function') {
    try {
      await persistence.flush()
    } catch {
      // This barrier covers unrelated sessions too. The target has its own
      // required flush before detach and must pass the lease probe below.
    }
  }
  if (typeof persistence.open !== 'function') return
  let triedDetach = false
  for (let attempt = 1; attempt <= BUSY_RETRY_ATTEMPTS; attempt += 1) {
    admission.checkIdle?.()
    let handle
    try {
      handle = await persistence.open(sessionId, 'write')
    } catch (error) {
      if (isNotFoundErr(error)) throw notFoundError(sessionId)
      if (!isBusyErr(error)) throw error
      if (!triedDetach) {
        // A busy lease with an empty activity list is this process's own store
        // entry (rc.2 keeps the handle for an opened Session): detach once and
        // let the retry window observe the retirement, instead of refusing a
        // delete the user already confirmed. A writer in another process has no
        // detachable entry — quiesceAndDetach is a no-op and the window still
        // refuses honestly.
        triedDetach = true
        await quiesceAndDetach(ctx, sessionId, admission)
      }
      if (attempt < BUSY_RETRY_ATTEMPTS) await sleep(BUSY_RETRY_DELAY_MS)
      continue
    }
    return handle
  }
  throw busyError(sessionId, [])
}

/** Remove the durable log. Prefers the kernel's `remove()` (alpha.3); falls
 * back to a located directory + `rm` with a post-verify (rc.2, which ships
 * no remove). NotFound answers from this process's removal record so a repeat
 * delete is the idempotent success the UI expects. */
async function removeStored(ctx, sessionId, paths, checkIdle) {
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined || persistence === null) throw notFoundError(sessionId)
  if (typeof persistence.remove === 'function') {
    for (let attempt = 0; attempt <= REMOVE_RETRY_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await sleep(REMOVE_RETRY_DELAY_MS)
      checkIdle?.()
      try {
        await persistence.remove(sessionId)
        return
      } catch (error) {
        if (isNotFoundErr(error)) {
          if (removed.has(sessionId)) return
          throw notFoundError(sessionId)
        }
        if (isBusyErr(error)) continue
        throw error
      }
    }
    throw busyError(sessionId, [])
  }
  // No remove(): stat proves existence, the probe above proved exclusivity.
  const snapshot = typeof persistence.stat === 'function' ? await sessionSnapshot(persistence, sessionId) : undefined
  if (snapshot === undefined || snapshot === null) {
    if (removed.has(sessionId)) return
    throw notFoundError(sessionId)
  }
  const dir = await locateSessionDir(sessionId, paths.sessionsRoot)
  if (dir === undefined) throw internalError(sessionId, 'its log directory could not be located', new Error('no directory'))
  checkIdle?.()
  await rm(dir, { recursive: true, force: true })
  const after = typeof persistence.stat === 'function' ? await sessionSnapshot(persistence, sessionId) : undefined
  if (after !== undefined && after !== null) {
    throw internalError(sessionId, 'its log directory survived removal', new Error(`still visible at ${dir}`))
  }
}

/**
 * Best-effort derived-cache cascade after the log is gone. Every step is
 * optional and fail-soft — a residual cache row cannot resurrect a destroyed
 * Session, and the attachment blob store is content-addressed/shared, so it is
 * never touched (spec A5). Workspace accounting runs last so a failed step
 * above cannot leave a detached id behind.
 * @returns the steps that failed, for the caller's log line.
 */
async function cascadeCaches(ctx, sessionId, paths, { preserveDerived = false } = {}) {
  const failed = []
  const warn = (step, error) => {
    failed.push(step)
    ctx.logger?.warn?.(`session-backup: deleting ${step} for '${sessionId}' failed: ${String(error)}`)
  }
  // Recoverable caches follow the backup lifecycle; sidebar membership below
  // still disappears when the live session is deleted.
  if (!preserveDerived && await backupRetentionReason(paths, sessionId) === undefined) {
  // spill: the alpha.3 store owns removeSession; rc.2's store exposes only its
  // root, whose per-session directory is `session-<sha256(id) first 12>`.
  try {
    const spill = ctx.get('spillStore')
    if (spill !== undefined && spill !== null) {
      if (typeof spill.removeSession === 'function') await spill.removeSession(sessionId)
      else if (typeof spill.root === 'string' && spill.root !== '') {
        const hash = createHash('sha256').update(sessionId).digest('hex').slice(0, 12)
        await rm(join(spill.root, `session-${hash}`), { recursive: true, force: true })
      }
    }
  } catch (error) {
    warn('spill cache', error)
  }
  // projection cache: the alpha.3 service invalidates; rc.2 stores one JSON
  // file per session under <storages>/session_projcache/sessions/.
  try {
    const projection = ctx.get('sessionProjectionCache')
    if (projection !== undefined && projection !== null && typeof projection.invalidate === 'function') {
      await projection.invalidate(sessionId)
    } else {
      await rm(join(paths.storagesRoot, 'session_projcache', 'sessions', `${sessionId}.json`), { force: true })
    }
  } catch (error) {
    warn('projection checkpoint', error)
  }
  }
  // workspace accounting: alpha.3 has unaccountSession (clears archived +
  // pinned + every entity's sessionIds in one chain); rc.2 needs the three
  // public calls per workspace.
  try {
    const registry = ctx.get('workspaceRegistry')
    if (registry !== undefined && registry !== null) {
      if (preserveDerived && typeof registry.forgetDeletedSessions === 'function' && typeof registry.enqueueOperation === 'function') {
        const result = await registry.enqueueOperation(() => registry.forgetDeletedSessions([sessionId]))
        if (!result?.gone?.includes(sessionId)) throw conflict('The host did not clear the deleted session from its workspace')
      } else if (typeof registry.unaccountSession === 'function') {
        await registry.unaccountSession(sessionId)
      } else if (typeof registry.list === 'function') {
        for (const workspace of registry.list()) {
          try {
            if (typeof workspace.unarchiveSession === 'function') await workspace.unarchiveSession(sessionId)
            if (typeof workspace.unpinSession === 'function') await workspace.unpinSession(sessionId)
            if (typeof workspace.detachSession === 'function') await workspace.detachSession(sessionId)
          } catch (error) {
            warn(`workspace accounting (${Reflect.get(workspace, 'id') ?? 'unknown'})`, error)
          }
        }
      }
    }
  } catch (error) {
    warn('workspace accounting', error)
  }
  return failed
}

const TRASH_CONFIRM_MS = 5 * 60_000

function deletionPlacement(ctx, sessionId) {
  const registry = ctx.get('workspaceRegistry')
  const workspace = registry?.list?.().find(row => row.sessionIds?.includes(sessionId))
  const order = workspace?.sessionIds ?? []
  const index = order.indexOf(sessionId)
  const pins = registry?.pinnedSessionIds ?? []
  const pinIndex = pins.indexOf(sessionId)
  return { workspaceId: workspace?.id ?? null, index, before: order.slice(index + 1),
    pinned: pinIndex !== -1, pinIndex,
    ...(pinIndex === -1 ? {} : { pinPredecessors: pins.slice(0, pinIndex), pinSuccessors: pins.slice(pinIndex + 1) }),
    archived: registry?.archivedSessionIds?.includes(sessionId) === true }
}

async function restoreTrashPins(registry, sessions) {
  const rows = sessions.filter(row => row.placement.pinned).sort((a, b) => b.placement.pinIndex - a.placement.pinIndex)
  if (!rows.length) return
  if (typeof registry.enqueueOperation === 'function' && typeof registry.requireState === 'function' && typeof registry.setState === 'function') {
    // The JSONL host serializes global state writes with its other pin and archive operations.
    // Keep current pins in their live order, including any added while the batch was in trash.
    await registry.enqueueOperation(async () => {
      const state = registry.requireState()
      const pins = [...state.pinnedSessionIds]
      for (const { sessionId, placement } of rows) {
        if (pins.includes(sessionId)) continue
        if (state.archivedSessionIds.includes(sessionId)) throw conflict('The session was archived during restore: ' + sessionId)
        const successor = placement.pinSuccessors?.find(id => pins.includes(id))
        const predecessor = placement.pinPredecessors?.slice().reverse().find(id => pins.includes(id))
        const index = successor !== undefined ? pins.indexOf(successor)
          : predecessor !== undefined ? pins.indexOf(predecessor) + 1
            : Array.isArray(placement.pinSuccessors) ? pins.length : Math.max(0, placement.pinIndex)
        pins.splice(index, 0, sessionId)
      }
      if (pins.length !== state.pinnedSessionIds.length) await registry.setState({ ...state, pinnedSessionIds: pins })
    })
    return
  }
  for (const { sessionId } of rows) {
    if (!registry.pinnedSessionIds?.includes(sessionId)) await registry.pinSession(sessionId)
  }
}

// The Workspace deletion contract includes managed descendants only. A
// fork or rewind can carry parentSession without sharing its lifecycle.
const ownedChild = header => header?.origin === 'subagent' || header?.origin === 'side'
const groupChanged = () => failure('session-backup/trash-list-changed', 'Session group changed. Review the selection again.', 409)
const lineage = header => [header.id, header.origin, header.parentSession, header.createdAt]

// The final synchronous check runs before the first rename and again before
// moving logs. Protect new children even for a records-only deletion, which
// deliberately skips the external file reference scan.
async function trashGroupGuard(ctx, paths) {
  const root = paths.sessionsRoot
  const persistence = ctx.get('sessionPersistence')
  const loaded = () => ctx.get('sessions')?.list?.() ?? []
  const projects = [root, ...(await readdir(root, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => join(root, e.name))]
  const stamp = info => {
    if (!info.isDirectory() || info.isSymbolicLink()) throw groupChanged()
    return [info.dev, info.ino, info.ctimeNs, info.mtimeNs].join(':')
  }
  const before = await Promise.all(projects.map(async path => stamp(await lstat(path, { bigint: true }))))
  const liveChildren = () => loaded().filter(row => ownedChild(row.header)).map(row => lineage(row.header)).sort()
  const live = liveChildren()
  return () => {
    if (corpusOwner(persistence) !== corpusOwner(ctx.get('sessionPersistence')) || projects.some((path, i) => stamp(lstatSync(path, { bigint: true })) !== before[i])
      || !equalTrashPlan(live, liveChildren())) throw groupChanged()
  }
}

async function sessionTrashGroup(ctx, paths, roots) {
  const persistence = ctx.get('sessionPersistence')
  if (typeof persistence?.list !== 'function' || typeof persistence.config?.root !== 'string'
    || resolve(persistence.config.root) !== resolve(paths.sessionsRoot)) throw conflict('Cannot verify the session group')
  const check = await trashGroupGuard(ctx, paths)
  const headers = new Map()
  const register = (header, live = false) => {
    const id = assertSessionId(header?.id)
    const previous = headers.get(id)
    if (previous && (!live || !equalTrashPlan(lineage(previous), lineage(header)))) throw groupChanged()
    headers.set(id, header)
  }
  for (const row of await persistence.list()) register(row.header)
  for (const row of ctx.get('sessions')?.list?.() ?? []) if (row.header) register(row.header, true)
  const byParent = new Map()
  for (const header of headers.values()) {
    if (!ownedChild(header) || !header.parentSession) continue
    if (!byParent.has(header.parentSession)) byParent.set(header.parentSession, [])
    byParent.get(header.parentSession).push(header.id)
  }
  const included = new Set(roots)
  const order = []
  for (const id of roots) {
    let header = headers.get(id)
    if (!header) throw notFoundError(id)
    const ancestors = new Set([id])
    let covered = false
    while (ownedChild(header) && headers.has(header.parentSession)) {
      if (ancestors.has(header.parentSession)) throw groupChanged()
      ancestors.add(header.parentSession)
      if (included.has(header.parentSession)) covered = true
      header = headers.get(header.parentSession)
    }
    if (!covered) order.push(id)
  }
  const children = []
  const seen = new Set(order)
  for (let i = 0; i < order.length; i++) {
    const parent = order[i]
    for (const id of (byParent.get(parent) ?? []).sort()) {
      if (seen.has(id)) throw groupChanged()
      seen.add(id)
      order.push(id)
      children.push({ sessionId: id, parentSessionId: parent, origin: headers.get(id).origin })
    }
  }
  if (roots.some(id => !seen.has(id))) throw groupChanged()
  const sessionIds = [...seen].sort()
  const version = children.length ? changedVersion(roots, sessionIds.map(id => lineage(headers.get(id)))) : undefined
  check()
  return { sessionIds, order, children, version, headers, check }
}

async function describeTrashGroup(ctx, paths, body) {
  const { sessionIds: roots } = scopedDeletionRequest({ sessionIds: body?.sessionIds })
  const group = await sessionTrashGroup(ctx, paths, roots)
  const children = []
  const titles = new Map()
  for (const child of group.children) {
    const directory = await locateSessionDir(child.sessionId, paths.sessionsRoot)
    if (!directory) throw groupChanged()
    let label, title
    const refs = await readGeneratedReferences(directory, { home: paths.home, strict: true, onRecord(row) {
      if (row.type === 'subagent/descriptor' && typeof row.data?.label === 'string') label = row.data.label.slice(0, 200)
      if (row.type === 'session/title' && typeof row.data?.title === 'string') title = row.data.title.slice(0, 200)
    } })
    if (refs.sessionId !== child.sessionId) throw groupChanged()
    title = await readSessionTitle(ctx, child.sessionId) ?? title
    titles.set(child.sessionId, title)
    if (roots.length > 1 && !titles.has(child.parentSessionId)) titles.set(child.parentSessionId, await readSessionTitle(ctx, child.parentSessionId))
    children.push({ ...child, label, title, parentTitle: titles.get(child.parentSessionId) })
  }
  group.check()
  return { sessionIds: group.sessionIds, children, version: group.version, supportsSharedReview: true }
}

function scopedDeletionRequest(body) {
  if (!Array.isArray(body?.sessionIds) || body.sessionIds.length === 0 || body.sessionIds.length > 100) {
    throw badRequest('sessionIds must contain between 1 and 100 session IDs')
  }
  const sessionIds = [...new Set(body.sessionIds.map(assertSessionId))].sort()
  if (sessionIds.length !== body.sessionIds.length) throw badRequest('Session IDs must be unique')
  sessionDeletionScope(body.deletionScope)
  if (body.stopActivity !== undefined && typeof body.stopActivity !== 'boolean') throw badRequest('stopActivity must be a boolean')
  if (body.stopActivity === true && sessionIds.length !== 1) throw badRequest('Confirm stopping activity one session at a time')
  const scope = body.deletionScope ?? 'session'
  const { keepChangedVersion, generatedIds, reviewVersion, acknowledgedMissingVersion } = body
  const validId = id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)
  if (generatedIds !== undefined && (!['generated', 'all'].includes(scope) || !Array.isArray(generatedIds)
      || !generatedIds.length || !generatedIds.every(validId) || new Set(generatedIds).size !== generatedIds.length
      || !validId(body.versions?.generated))) throw badRequest('Invalid generated file selection')
  if (reviewVersion !== undefined && (!generatedIds || !validId(reviewVersion))) throw badRequest('Invalid generated file review')
  if (keepChangedVersion !== undefined && (!['session', 'attachments'].includes(scope)
      || typeof keepChangedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(keepChangedVersion))) {
    throw badRequest('A reviewed snapshot requires keeping generated files in place')
  }
  if (acknowledgedMissingVersion !== undefined && (!validId(acknowledgedMissingVersion)
      || acknowledgedMissingVersion !== (reviewVersion ?? keepChangedVersion))) throw badRequest('Invalid missing file acknowledgement')
  return { sessionIds, scope, stopActivity: body.stopActivity === true, keepChangedVersion, generatedIds, reviewVersion, acknowledgedMissingVersion }
}

const equalTrashPlan = (left, right) => JSON.stringify(left) === JSON.stringify(right)

const trashSelectionId = path => createHash('sha256').update(path).digest('hex')

function trashSourceIssue(sessionId, { path, name, reason }) {
  let code = 'unverified'
  if (reason === 'Missing generated source has no verified history') code = 'unavailable'
  else if (/^(Generated source|Registered artifact) is missing/.test(reason)) code = 'missing'
  else if (reason.startsWith('Write/create content')) code = 'content'
  else if (reason.startsWith('Write/create provenance') || reason.startsWith('Created-directory identity')) code = 'identity'
  else if (/outside its eligible|inside DSH_HOME/.test(reason)) code = 'outside'
  else if (/user input|user attachment/.test(reason)) code = 'input'
  return { category: 'generated', sessionId, path: path || name || '', code }
}

function incompleteTrashSnapshot(id, skipped) {
  const files = skipped.slice(0, 40).map(row => trashSourceIssue(id, row))
  return failure('session-backup/trash-coverage', 'Session snapshot is incomplete', 409, { files, count: skipped.length, reloadInventory: true,
    ...(skipped.every(row => row.reviewable || row.reason.startsWith('Write/create content')) && { reviewChanges: true }) })
}

function changedVersion(sessionIds, rows) {
  return createHash('sha256').update(JSON.stringify([sessionIds, rows])).digest('hex')
}

const missingCopies = rows => rows.filter(row => row.history === 'unavailable').map(({ path, reason }) => ({ path, reason }))

const uploadOmissions = rows => rows.map(({ id, path, name, bytes, reason, category }) => ({ id, path, name, bytes, reason, category }))

const changedIssue = ({ path, history }) => ({ path, reviewable: true, reason: history === 'unavailable'
  ? 'Missing generated source has no verified history' : history === 'missing'
  ? 'Generated source is missing; a version is recorded in the session log' : history === 'outside'
    ? 'Generated path is outside its eligible event-time work root; a version is recorded in the session log'
    : 'Write/create content does not match the current file content' })

// Listing and deletion enumerate the same live objects. Backup history and
// references from other sessions are deliberately not part of this inventory.
function sessionTrashSources(paths, scope, { inspection = false, reviewVersion, filesystem } = {}) {
  const issueTargets = new Map()
  const reviewedPlans = new Map()
  const issues = []
  const changed = []
  const attachments = []
  const generated = []
  const uploads = new Map()
  const objects = new Map()
  const artifacts = new SessionArtifactStore(paths.home)
  const collect = async (id, directory, missingUploads = []) => {
    const selected = scope === 'attachments' || scope === 'all'
    // Retained uploads must also be represented in the snapshot. Only
    // selected live objects enter the move journal and admission guard.
    for (const [key, upload] of await readSessionUploadReferences(paths.home, directory)) {
      const missing = await missingSessionUpload(paths.home, key, upload)
      if (missing) {
        missingUploads.push(missing)
        changed.push({ sessionId: id, ...missing })
        issues.push({ sessionId: id, path: missing.path, category: 'attachments', code: 'unavailable', name: missing.name, bytes: missing.bytes })
        if (inspection) issueTargets.set(missing.path, trashRevealParent(missing.path) ? 'parent'
          : trashUploadFolder(paths.home, missing.path) ? 'upload-folder' : null)
        continue
      }
      if (selected && !uploads.has(key)) {
        uploads.set(key, upload)
        for (const file of await planSessionUpload(paths.home, key, upload)) {
          attachments.push({ id: key, path: file.path })
          objects.set(file.path, trashPathPlan(file.path, 'attachments', trashStamp(file.info)))
        }
      }
    }
    if (scope === 'generated' || scope === 'all') {
      const { generatedFiles: output, changes, plans, changedPlans, revealable } = filesystem
        ? await filesystem('capture', [directory, null, { home: paths.home, allowMissingReview: true }, 'generated'])
        : await inspectTrashOutputs(directory, null, { home: paths.home, allowMissingReview: true }, 'generated')
      const skipped = [...output.skipped, ...changes.map(changedIssue)]
      if (!inspection && (output.skipped.length || (changes.length && !reviewVersion))) throw incompleteTrashSnapshot(id, skipped)
      for (const row of skipped) {
        issues.push(trashSourceIssue(id, row))
        if (!inspection) continue
        const target = revealable.has(row.path) ? trashIssueTarget(row.path)
          : row.reviewable && trashRevealParent(row.path) ? 'parent' : null
        if (!issueTargets.has(row.path)) issueTargets.set(row.path, target)
        else if (issueTargets.get(row.path) !== target) issueTargets.set(row.path, null)
      }
      for (const plan of changedPlans) {
        const previous = reviewedPlans.get(plan.path)
        if (previous && !equalTrashPlan(previous, plan)) throw conflict('Changed source differs across sessions')
        reviewedPlans.set(plan.path, plan)
      }
      for (const row of changes) changed.push({ sessionId: id, ...row })
      for (const { id, plan } of plans) {
        generated.push({ id, path: plan.path })
        if (objects.has(plan.path) && !equalTrashPlan(objects.get(plan.path), plan)) throw conflict('Conflicting generated ownership: ' + plan.path)
        objects.set(plan.path, plan)
      }
      for (const file of await artifacts.planSessionTrash(id)) {
        generated.push({ id: file.id, path: file.path })
        objects.set(file.path, { ...trashPathPlan(file.path, 'generated', trashStamp(file.info)), artifactId: file.id, sessionId: id })
      }
      return changes
    }
    return []
  }
  return { collect, attachments, generated, uploads, objects, issues, changed, issueTargets, reviewedPlans }
}

function trashFileVersions(moves) {
  return Object.fromEntries(['attachments', 'generated'].map(category => {
    const rows = moves.filter(item => item.category === category).map(item => [item.path, item.stamp])
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    return [category, createHash('sha256').update(JSON.stringify(rows)).digest('hex')]
  }))
}

export async function inspectTrashOutputs(directory, snapshot, options, category) {
  const result = await captureTrashOutputs(directory, snapshot, options)
  // Workers may have been updated before a running Web host. Such hosts
  // cannot authorize a snapshot that omits a missing file.
  if (!options.allowMissingReview && missingCopies(result.changes).length) throw conflict('Reload Session Backup to review missing files')
  const entries = category === 'retained' ? result.changes.filter(row => !row.history)
    : [...result.generatedFiles.entries, ...result.generatedFiles.directories]
  const changedPlans = category === 'generated' ? result.changes.filter(row => !row.history)
    .map(row => trashPathPlan(row.path, 'generated', row.stamp)) : []
  return { ...result, changedPlans, plans: entries.map(entry => ({ id: entry.id, plan: trashPathPlan(entry.path, category, entry.stamp) })) }
}

export async function inspectSessionTrashFiles(paths, body, targetRequest) {
  // The public routes limit the number of explicitly selected roots. The
  // worker also receives descendants, so its input can legitimately exceed 100.
  if (!Array.isArray(body?.sessionIds) || !body.sessionIds.length) throw badRequest('Session IDs required')
  const sessionIds = body.sessionIds.map(assertSessionId).sort()
  if (new Set(sessionIds).size !== sessionIds.length) throw badRequest('Session IDs must be unique')
  const sources = sessionTrashSources(paths, 'all', { inspection: true })
  for (const id of sessionIds) {
    const directory = await locateSessionDir(id, paths.sessionsRoot)
    if (!directory) throw notFoundError(id)
    const refs = await readGeneratedReferences(directory, { home: paths.home, strict: true })
    if (refs.sessionId !== id) throw conflict('Session log identity does not match ' + id)
    await sources.collect(id, directory)
  }
  // A path can occur in several selected sessions. If any one of them
  // cannot verify it, do not also present it as ready to move.
  const uncertain = new Set(sources.issues.map(row => row.path))
  const moves = [...sources.objects.values()].filter(move => move.category !== 'generated' || !uncertain.has(move.path))
  checkTrashPaths(moves)
  const files = []
  // A content-addressed object and its named hard links represent one upload.
  const uploads = new Map()
  for (const { id, path } of sources.attachments) {
    if (!uploads.has(id)) uploads.set(id, [])
    uploads.get(id).push(path)
  }
  for (const [id, paths] of uploads) {
    const upload = sources.uploads.get(id)
    const names = paths.map(path => basename(path)).filter(name => name !== upload.sha256)
    files.push({ category: 'attachments', name: names.join(' · ') || upload.sha256, paths, bytes: upload.bytes })
  }
  for (const move of moves) {
    if (move.category !== 'generated') continue
    const name = basename(move.path)
    files.push({ category: 'generated', selectId: trashSelectionId(move.path), name: move.artifactId ? name.slice(move.artifactId.length + 1) : name,
      paths: [move.path], directory: move.directory, bytes: move.directory ? null : Number(move.stamp.size) })
  }
  const { issues, changed, issueTargets } = sources
  if (targetRequest) {
    const { path, target } = targetRequest
    const move = moves.find(file => file.path === path)
    if (move && target === 'item') { checkTrashPaths([move]); return path }
    if (issueTargets.get(path) !== target) return null
    if (target === 'parent') return trashRevealParent(path)
    if (target === 'upload-folder') return trashUploadFolder(paths.home, path)
    return trashIssueTarget(path) === 'item' ? path : null
  }
  const review = changed.length && changed.length === issues.length ? {
    version: changedVersion(sessionIds, changed),
    files: changed.map(({ sessionId, path, bytes, originalBytes, history, reason, category, name }) => ({ sessionId, path, bytes, originalBytes, history, reason,
      ...(category === 'attachments' && { category, name }),
      ...(history ? { revealParent: issueTargets.get(path) === 'parent' } : { selectId: trashSelectionId(path) }) })),
  } : undefined
  // Older clients must never interpret omissions as fully recoverable history.
  const loss = review?.files.some(file => file.history === 'unavailable')
  return { files, versions: trashFileVersions(moves), issues, ...(loss ? { lossReview: review } : { review }), issueTargets: issues.map(row => issueTargets.get(row.path)) }
}

// Runs in the filesystem worker after the session and root checks.
function trashIssueTarget(path) {
  if (trashSourceAbsent(path)) return trashRevealParent(path) ? 'parent' : null
  try {
    const plan = trashPathPlan(path, 'generated')
    if ((!plan.directory && plan.stamp.nlink !== '1') || (process.getuid && plan.stamp.uid !== String(process.getuid()))) return null
    checkTrashPaths([plan])
    return 'item'
  } catch { return null }
}

// Historical versions have no live file. Allow only their direct, real parent
// directory, and only while the source is still absent.
function trashRevealParent(path) {
  const parent = dirname(path)
  if (parent === dirname(parent) || !trashSourceAbsent(path)) return null
  try { return trashPathPlan(parent, 'generated').directory ? parent : null }
  catch { return null }
}

// If the two-digit bucket is absent, only reveal the verified managed
// container. Never walk up to an arbitrary ancestor of a requested path.
function trashUploadFolder(home, path) {
  const folder = dirname(dirname(path))
  if (!['objects', 'file-objects'].some(bucket => folder === join(home, 'attachments', 'v1', bucket))
    || !trashSourceAbsent(dirname(path))) return null
  try { return trashPathPlan(folder, 'attachments').directory ? folder : null }
  catch { return null }
}

async function revealSessionTrashPath(ctx, paths, body, signal, filesystem, checkGroup) {
  if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => !['sessionIds', 'path', 'target'].includes(key))
      || !['item', 'parent', 'upload-folder'].includes(body.target)) throw badRequest('Invalid session file action')
  const path = assertRequestPath(body.path)
  if (path.includes('\0') || !isAbsolute(path) || resolve(path) !== path) throw badRequest('Invalid session file path')
  const openFile = fileDesktopOpener(ctx)
  if (!fileDesktop(ctx).available || !openFile) throw conflict('Opening files is not available on this Host')
  const target = await filesystem('inventory', [{ home: paths.home, sessionsRoot: paths.sessionsRoot }, body, { path, target: body.target }])
  if (!target) throw conflict('The file or its folder is no longer available here; refresh the file comparison')
  checkGroup()
  if (signal.aborted) throw conflict('The file action was canceled')
  const result = await openFile(body.target !== 'item' ? { path: target } : { path: target, action: 'reveal' }, signal)
  if (result?.opened !== true) throw conflict('The Host did not acknowledge opening the path')
  return result
}

export function inspectTrashMovePaths(home, moves, logs, retained, absent) {
  const anchorDevice = lstatSync(home, { bigint: true }).dev
  if ([...moves, ...logs].some(move => move.stamp.dev !== String(anchorDevice))) {
    throw conflict('Session trash and all selected sources must be on the same volume')
  }
  const paths = new Set(moves.map(move => move.path))
  for (const move of moves) {
    if (move.directory && readdirSync(move.path).some(name => !paths.has(join(move.path, name)))) {
      throw conflict('A generated directory contains files that do not belong to this selection', { path: move.path })
    }
  }
  checkTrashPaths([...moves, ...retained])
  for (const path of absent) {
    if (!trashSourceAbsent(path)) throw failure('session-backup/trash-list-changed', 'A historical source is no longer absent', 409)
  }
}

async function collectSessionTrashPlan(ctx, paths, request, { checkSnapshot = false, filesystem, previewGroup } = {}) {
  const { sessionIds, scope, stopActivity, keepChangedVersion, generatedIds, reviewVersion } = request
  const persistence = ctx.get('sessionPersistence')
  if (typeof persistence?.stat !== 'function' || typeof persistence.config?.root !== 'string'
      || resolve(persistence.config.root) !== resolve(paths.sessionsRoot)
      || (typeof persistence.reserveDeletion !== 'function' && typeof persistence.open !== 'function')) {
    throw conflict('Session trash requires a matching JSONL persistence backend with write reservations')
  }
  const group = previewGroup ?? await sessionTrashGroup(ctx, paths, request.roots)
  if (group.version !== request.groupVersion || !equalTrashPlan(group.sessionIds, sessionIds)) throw groupChanged()
  const logs = []
  const retainedChecks = []
  const absentChecks = new Set()
  const { attachments, generated, uploads, objects, collect, reviewedPlans } = sessionTrashSources(paths, scope, { filesystem, reviewVersion })
  for (const id of sessionIds) {
    const activity = await askActivity(ctx, id)
    if (!stopActivity && activity.length) throw busyError(id, activity)
    const live = ctx.get('sessions')?.get?.(id)
    const seq = live?.seq
    if (live != null && !Number.isSafeInteger(seq)) throw conflict('Loaded session version is unavailable')
    await flushLiveSession(ctx, id)
    const directory = await locateSessionDir(id, paths.sessionsRoot)
    const snapshot = await sessionSnapshot(persistence, id)
    if (!directory || !snapshot) throw notFoundError(id)
    if (!snapshot.header || !equalTrashPlan(lineage(snapshot.header), lineage(group.headers.get(id)))) throw groupChanged()
    const log = trashPathPlan(directory, 'session')
    const inventory = await inventoryOf(directory, LOG_INVENTORY_POLICY)
    const refs = await readGeneratedReferences(directory, { home: paths.home, strict: true, onRecord(row) {
      if (row.type === 'session' && (row.parentSession !== snapshot.header.parentSession || row.origin !== snapshot.header.origin)) throw groupChanged()
    } })
    if (refs.sessionId !== id || (snapshot.header?.id !== undefined && snapshot.header.id !== id)) throw conflict('Session log identity does not match ' + id)
    // Unselected outputs still need a complete snapshot. Catch known gaps
    // before staging any copies, without including these paths in reference checks.
    let reviewed = []
    if ((checkSnapshot || keepChangedVersion) && (scope === 'session' || scope === 'attachments')) {
      const { generatedFiles, changes, plans } = await filesystem('capture', [directory, null, { home: paths.home, allowMissingReview: true }, 'retained'])
      if (generatedFiles.skipped.length || (changes.length && !keepChangedVersion)) {
        throw incompleteTrashSnapshot(id, [...generatedFiles.skipped, ...changes.map(changedIssue)])
      }
      reviewed = changes
      retainedChecks.push(...plans.map(row => row.plan))
    }
    if (live != null && (ctx.get('sessions')?.get?.(id) !== live || live.seq !== seq)) throw conflict('Session changed during delete preview: ' + id)
    const missingUploads = []
    const changes = await collect(id, directory, missingUploads)
    if (missingUploads.length && !request.acknowledgedMissingVersion) {
      throw failure('session-backup/trash-coverage', 'Missing uploads need review', 409, { reloadInventory: true })
    }
    for (const upload of missingUploads) {
      absentChecks.add(upload.path)
      if (upload.absentAliases) absentChecks.add(upload.absentAliases)
      if (upload.emptyAliases) {
        const plan = trashPathPlan(upload.emptyAliases, 'retained')
        if (!plan.directory || readdirSync(plan.path).length) throw conflict('An upload alias reappeared')
        retainedChecks.push(plan)
      }
      if (scope === 'attachments' || scope === 'all') attachments.push({ id: upload.id, path: upload.path })
    }
    if (changes.length) reviewed = changes
    logs.push({ id, log, inventory, reviewed, missingUploads, revision: snapshot.revision ?? null, seq: seq ?? null, placement: deletionPlacement(ctx, id) })
  }
  if (keepChangedVersion || reviewVersion) {
    const changed = logs.flatMap(row => [...row.missingUploads, ...row.reviewed].map(file => ({ sessionId: row.id, ...file })))
    if (!changed.length || changedVersion(sessionIds, changed) !== (keepChangedVersion ?? reviewVersion)) {
      throw failure('session-backup/trash-list-changed', 'Changed files need a new review', 409)
    }
  }
  const missing = logs.flatMap(row => [...uploadOmissions(row.missingUploads), ...missingCopies(row.reviewed)].map(file => ({ sessionId: row.id, ...file })))
  if (Boolean(missing.length) !== Boolean(request.acknowledgedMissingVersion)) {
    throw failure('session-backup/trash-list-changed', 'Review the missing files that cannot be restored', 409)
  }
  // Compare the whole inventory but admit only explicitly selected paths
  // to the reference check and move journal. A shared path is moved once.
  const confirmChanges = []
  const selection = generatedIds && new Set(generatedIds)
  for (const row of logs) for (const file of row.reviewed) {
    if (file.history) absentChecks.add(file.path)
    objects.delete(file.path)
  }
  const versions = trashFileVersions([...objects.values()])
  for (const [path, plan] of reviewedPlans) {
    const id = trashSelectionId(path)
    if (selection?.has(id)) {
      objects.set(path, plan)
      generated.push({ id, path })
      confirmChanges.push({ id, path })
    } else retainedChecks.push(plan)
  }
  if (selection) {
    for (const [path, plan] of objects) {
      if (plan.category === 'generated' && !selection.delete(trashSelectionId(path))) {
        objects.delete(path)
        retainedChecks.push(plan)
      }
    }
    if (selection.size) throw failure('session-backup/trash-list-changed', 'Selected generated files are no longer available', 409)
  }
  const unique = rows => [...new Map(rows.map(row => [row.path, row])).values()]
  const proof = await prepareSessionTrashReferences(ctx, paths, { sessionIds, attachments: unique(attachments),
    generated: unique(generated.filter(row => objects.has(row.path))) })
  // Bind approval to every file/reader pair, including the parent of hidden readers.
  // A new or removed reference invalidates the review at every execution pass.
  const sharedVersion = proof.conflicts.length ? changedVersion(sessionIds,
    proof.conflicts.map(row => JSON.stringify([row.category, row.path, row.id, row.sessionId,
      row.parentSessionId, group.headers.get(row.sessionId)?.origin, row.reason])).sort()) : undefined
  if (request.reviewShared && !previewGroup && request.sharedVersion !== sharedVersion) {
    throw failure('session-backup/trash-list-changed', 'File references changed. Review the selection again.', 409)
  }
  let confirmShared
  if (sharedVersion && (!request.reviewShared || previewGroup)) {
    const conflicts = request.reviewShared ? proof.conflicts : proof.conflicts.slice(0, 40)
    const titles = new Map()
    for (const { sessionId, parentSessionId } of conflicts) {
      for (const id of [sessionId, parentSessionId]) {
        if (id && !titles.has(id)) titles.set(id, await readSessionTitle(ctx, id))
      }
    }
    const details = {
      conflicts: conflicts.map(row => ({ ...row, title: titles.get(row.sessionId), parentTitle: titles.get(row.parentSessionId),
        ...(ownedChild(group.headers.get(row.sessionId)) && { origin: group.headers.get(row.sessionId).origin }) })), conflictCount: proof.conflicts.length,
    }
    if (!request.reviewShared) throw failure('session-backup/trash-shared', 'Other active sessions reference selected files', 409, details)
    confirmShared = { ...details, version: sharedVersion }
  }
  const moves = [...objects.values()].sort((a, b) => b.path.length - a.path.length || a.path.localeCompare(b.path))
  await filesystem('verify', [paths.home, moves, logs.map(row => row.log), retainedChecks, [...absentChecks]])
  const check = () => {
    group.check()
    proof.check()
    if (uploads.size) {
      const guard = paths.attachmentGuard?.()
      for (const upload of uploads.values()) {
        if (!guard || guard.blocked(upload)) throw conflict(guard?.reason || 'An upload is in use or its admission cannot be verified')
      }
    }
  }
  check()
  return { logs, moves, check, versions, confirmChanges, confirmShared, missing, retainedChecks, absentChecks: [...absentChecks] }
}

function trashPlanFingerprint(plan, { stopActivity = false, final = false } = {}) {
  return { moves: plan.moves, logs: plan.logs.map(row => ({
    id: row.id, path: row.log.path, dev: row.log.stamp.dev, ino: row.log.stamp.ino,
    ...(final && stopActivity ? {} : { inventory: row.inventory }),
    ...(final ? {} : { revision: row.revision, seq: row.seq, placement: row.placement }),
  })) }
}

export async function saveSessionTrashSnapshot(paths, transaction, row) {
  const { id, log, inventory, placement, reviewed, missingUploads = [] } = row
  const snapshot = join(transaction.path, 'snapshots', id)
  const path = reviewed.length ? join(snapshot, 'session') : snapshot
  if (reviewed.length) await mkdir(path, { mode: 0o700 })
  for (const name of [MANIFEST_FILE, ...PAYLOAD_DIRECTORIES]) {
    if (await pathExists(join(log.path, name))) throw conflict('Session log uses a reserved snapshot path: ' + name)
  }
  const copied = await copySessionDir(log.path, path, { intoEmptyDirectory: true })
  const { generatedFiles, changes } = await captureTrashOutputs(log.path, snapshot, { home: paths.home, reviewed })
  if (!equalTrashPlan(changes, reviewed)) throw conflict('Reviewed files changed during snapshot creation')
  const omitted = missingCopies(changes)
  const retained = changes.filter(row => row.history !== 'unavailable')
  if (retained.length) await writeFile(join(snapshot, 'retained.json'), JSON.stringify(retained), { flag: 'wx', mode: 0o600 })
  const artifacts = new SessionArtifactStore(paths.home)
  const artifactFiles = await artifacts.captureBackup(id, path)
  const omittedAttachments = uploadOmissions(missingUploads)
  if (omittedAttachments.length) {
    const refs = await readSessionUploadReferences(paths.home, log.path)
    for (const upload of missingUploads) {
      const ref = refs.get(upload.id)
      if (!ref || !equalTrashPlan(upload, await missingSessionUpload(paths.home, upload.id, ref))) {
        throw conflict('Reviewed upload changed during snapshot creation')
      }
    }
  }
  const attachmentFiles = await captureTrashAttachments(path, path, { home: paths.home }, omittedAttachments)
  const skipped = [...generatedFiles.skipped, ...artifactFiles.skipped]
  if (skipped.length) throw incompleteTrashSnapshot(id, skipped)
  const current = await inventoryOf(log.path, LOG_INVENTORY_POLICY)
  if (copied.inconsistent.length || !equalTrashPlan(current, inventory)) throw conflict('Session changed while creating the trash snapshot: ' + id)
  const manifest = { version: MANIFEST_VERSION, logInventoryPolicy: LOG_INVENTORY_POLICY, sessionId: id, title: row.title,
    createdAt: new Date().toISOString(), sourcePath: log.path, inventory, placement,
    generatedFiles, artifactFiles, attachmentFiles, consistent: true, inconsistent: [],
    ...(omittedAttachments.length && { omittedAttachments }),
    ...(omitted.length && { omittedGeneratedFiles: omitted }) }
  await writeFile(join(path, MANIFEST_FILE), JSON.stringify(manifest), { flag: 'wx', mode: 0o600 })
  await verifyLogInventory(path, manifest)
  await validateGeneratedFiles(path, generatedFiles, { home: paths.home })
  await artifacts.validateBackup(id, path, artifactFiles)
  await validateTrashAttachments(path, attachmentFiles, omittedAttachments)
  return trashPathPlan(snapshot, 'snapshot')
}

async function reserveTrashSession(ctx, id, admission) {
  const persistence = ctx.get('sessionPersistence')
  if (typeof persistence.reserveDeletion !== 'function') {
    const handle = await acquireDeletionLease(ctx, id, admission)
    if (!handle) throw conflict('Could not reserve the session log: ' + id)
    return () => handle.close()
  }
  for (let attempt = 0; attempt < BUSY_RETRY_ATTEMPTS; attempt++) {
    admission.checkIdle?.()
    try {
      const reservation = await persistence.reserveDeletion(id)
      return () => reservation.release()
    } catch (error) {
      if (!isBusyErr(error)) throw error
      if (attempt + 1 < BUSY_RETRY_ATTEMPTS) await sleep(BUSY_RETRY_DELAY_MS)
    }
  }
  throw busyError(id, [])
}

async function withIdleTrashAgents(ctx, ids, stopActivity, run) {
  const enter = async index => {
    if (index === ids.length) return run()
    const id = ids[index]
    const agent = ctx.get('agents')?.get?.(id)
    if (agent == null) {
      if (ctx.get('sessions')?.get?.(id) != null) throw busyError(id, [{ kind: 'unknown' }])
      return enter(index + 1)
    }
    if (typeof agent.runMaintenance !== 'function' || !idleInboxEmpty(agent) || agent.status === 'running') throw busyError(id, [{ kind: 'unknown' }])
    let entered = false
    try { return await agent.runMaintenance(() => { entered = true; return enter(index + 1) }) }
    catch (error) { if (!entered) throw busyError(id, [{ kind: 'unknown' }]); throw error }
  }
  return stopActivity ? run() : enter(0)
}

export function createSessionTrashService(ctx, paths, { now = Date.now, move, filesystem = trashFilesystem(paths.home) } = {}) {
  const store = new SessionTrashStore(join(paths.home, 'session-trash'), { now, move })
  const diskPaths = { home: paths.home, sessionsRoot: paths.sessionsRoot }
  const plans = new Map()
  let working = false
  const exclusive = async run => {
    if (working) throw conflict('Another session trash operation is in progress')
    assertTrashFilesystemIdle(paths.home)
    working = true
    try { return await run() } finally { working = false }
  }
  const list = async () => {
    const damaged = []
    const entries = store.list(id => damaged.push(id)).filter(item => item.state !== 'preparing' || item.warnings?.length)
    const interrupted = entries.filter(item => item.state === 'preparing')
    if (!interrupted.length) return { entries, damaged }
    // Review in the bounded filesystem worker. A failed review must not hide
    // the normal trash list or enable a deletion by ID alone.
    try {
      const reviews = await filesystem('reviewInterrupted', [store.root, interrupted.map(item => item.id)])
      interrupted.forEach((item, i) => { if (reviews[i]) item.interrupted = reviews[i] })
    } catch (error) { ctx.logger?.warn?.('session-backup: interrupted snapshot review failed: ' + String(error)) }
    return { entries, damaged, desktop: fileDesktop(ctx) }
  }
  const revealInterrupted = async (body, signal) => {
    const openFile = fileDesktopOpener(ctx)
    if (!fileDesktop(ctx).available || !openFile) throw conflict('Opening files is not available on this Host')
    const [review] = await filesystem('reviewInterrupted', [store.root, [body?.id]])
    if (!review || review.version !== body?.interruptedVersion || signal.aborted) throw conflict('Refresh the interrupted snapshot list')
    return openFile({ action: 'reveal', path: review.file }, signal)
  }
  const artifactIdentity = async record => {
    const artifacts = new SessionArtifactStore(paths.home)
    for (const row of record.sessions) await artifacts.refreshSessionTrashIdentity(row.sessionId,
      record.moves.filter(move => move.sessionId === row.sessionId && move.artifactId))
  }
  const cleanHost = async record => {
    const warnings = []
    const persistence = ctx.get('sessionPersistence')
    const registry = ctx.get('workspaceRegistry')
    const notify = []
    for (const { sessionId } of record.sessions) {
      try { await assertDeletedSession(ctx, sessionId, paths) }
      catch (error) { warnings.push(String(error.message ?? error)); continue }
      removed.add(sessionId)
      for (const action of [() => purgeSchedule(ctx, sessionId), () => new SessionArtifactStore(paths.home).cancelPending(sessionId),
        () => new AttachmentCleanupStore(paths.home, paths).cancelPending(sessionId)]) {
        try { await action() } catch (error) { warnings.push(String(error.message ?? error)) }
      }
      warnings.push(...await cascadeCaches(ctx, sessionId, paths, { preserveDerived: true }))
      try {
        // The current JSONL backend exposes this hook on the concrete service.
        // Its normal delete() also uses it to invalidate cached header reads.
        const moved = record.sessions.find(row => row.sessionId === sessionId)
        if (typeof persistence?.deletionOwner?.forgetDeleted === 'function') persistence.deletionOwner.forgetDeleted(sessionId, moved.original)
        else if (typeof persistence?.notifyFlushed === 'function') persistence.notifyFlushed(sessionId)
        // Older registries may expose the header index without an accounting helper.
        if (typeof registry?.forgetDeletedSessions !== 'function' || typeof registry?.enqueueOperation !== 'function') {
          registry?.headers?.delete?.(sessionId)
        }
        emitRemoved(ctx, sessionId)
        notify.push(sessionId)
      } catch (error) { warnings.push(String(error.message ?? error)) }
    }
    if (notify.length) {
      try { await ctx.parallel?.('workspace/session-deleted', { sessionIds: notify }) }
      catch (error) { warnings.push(String(error.message ?? error)) }
    }
    return store.update(record.id, { cleanupComplete: warnings.length === 0, warnings })
  }
  const reportRecovery = (id, error) => ctx.logger?.warn?.('session-backup: session trash recovery failed for ' + id + ': ' + String(error))
  const rememberRecoveryFailure = (id, error) => {
    reportRecovery(id, error)
    try {
      const { record } = store.lookup(id)
      const message = String(error.message ?? error)
      if (record.state === 'preparing' && record.warnings?.[0] !== message) store.update(id, { warnings: [message] })
    } catch (diagnostic) { reportRecovery(id, diagnostic) }
  }
  const cleanPreparing = async record => {
    if (record.moves.length) {
      await artifactIdentity(record)
      store.update(record.id, { moves: [] })
    }
    store.purge(record.id)
  }
  const sweep = () => exclusive(async () => {
    for (const item of store.list(reportRecovery)) {
      try {
        let { record } = store.lookup(item.id)
        if (record.state === 'moving' || record.state === 'restoring') {
          if (move) store.reconcile(item.id)
          else await filesystem('reconcile', [store.root, now(), item.id], { mutation: true, id: item.id })
          record = store.lookup(item.id).record
        }
        if (record.state === 'preparing') {
          // A failed review must not be retried every 15 minutes as a deletion.
          // Keep incomplete log copies for the explicit review path.
          if (!record.moves.length && record.warnings?.length && record.snapshots?.some(row => row.tree?.length === 0)) continue
          await cleanPreparing(record)
          continue
        }
        if (record.state === 'restored' && record.restoreComplete !== true) continue
        if (record.state === 'deleted' && !record.cleanupComplete) {
          if (!(await cleanHost(record)).cleanupComplete) continue
        }
        store.purge(item.id)
      } catch (error) { rememberRecoveryFailure(item.id, error) }
    }
  })
  const preview = async body => {
    assertTrashFilesystemIdle(paths.home)
    const request = scopedDeletionRequest(body)
    request.reviewShared = body.reviewShared === true
    request.roots = request.sessionIds
    const group = await sessionTrashGroup(ctx, paths, request.roots)
    if (body.groupVersion !== group.version) throw groupChanged()
    request.sessionIds = group.sessionIds
    request.groupVersion = group.version
    request.order = group.order
    request.children = group.children
    for (const [key, plan] of plans) if (now() >= plan.expiresAt) plans.delete(key)
    const plan = await collectSessionTrashPlan(ctx, paths, request, { checkSnapshot: true, filesystem, previewGroup: group })
    if (body.versions !== undefined && request.scope !== 'session') {
      const { versions } = plan
      for (const category of ['attachments', 'generated']) {
        if ((request.scope === 'all' || request.scope === category) && versions[category] !== body.versions?.[category]) {
          throw failure('session-backup/trash-list-changed', 'The selected files changed. Review the file list again.', 409)
        }
      }
    }
    const token = randomUUID()
    const expiresAt = now() + TRASH_CONFIRM_MS
    if (plans.size >= 64) plans.delete(plans.keys().next().value)
    request.sharedVersion = plan.confirmShared?.version
    plans.set(token, { request, expiresAt, fingerprint: trashPlanFingerprint(plan), confirmChanges: plan.confirmChanges })
    return { token, expiresAt, sessionIds: request.sessionIds, deletionScope: request.scope, groupVersion: request.groupVersion,
      ...(request.generatedIds && { generatedIds: request.generatedIds }),
      ...(plan.confirmShared && { confirmShared: plan.confirmShared }),
      ...((request.generatedIds || plan.missing.length || plan.confirmShared) && { confirmChanges: plan.confirmChanges }),
      ...(plan.missing.length && { confirmMissing: plan.missing, missingVersion: request.acknowledgedMissingVersion }),
      files: plan.moves.map(({ path, category }) => ({ path, category })) }
  }
  const execute = (token, confirmedChangedIds = [], confirmedMissingVersion, confirmedGroupVersion, confirmedSharedVersion) => exclusive(async () => {
    const saved = plans.get(token)
    plans.delete(token)
    if (!saved || now() >= saved.expiresAt) throw conflict('Session deletion confirmation expired or was already used')
    if (!equalTrashPlan(saved.confirmChanges.map(row => row.id), confirmedChangedIds)) {
      throw conflict('Explicit confirmation of the selected modified files is required')
    }
    const { request } = saved
    if (confirmedGroupVersion !== request.groupVersion) throw groupChanged()
    if (confirmedSharedVersion !== request.sharedVersion) {
      throw failure('session-backup/trash-list-changed', 'Explicit confirmation of the shared files is required', 409)
    }
    if (confirmedMissingVersion !== request.acknowledgedMissingVersion) {
      throw conflict('Explicit confirmation of unrecoverable missing files is required')
    }
    if (request.sessionIds.some(id => deleting.has(id))) throw conflict('A selected session is already being deleted')
    return await withIdleTrashAgents(ctx, request.sessionIds, request.stopActivity, async () => {
      let releaseBatch
      const operation = new Promise(resolve => { releaseBatch = resolve })
      const marker = { operation, stopActivity: request.stopActivity, scoped: true }
      if (request.sessionIds.some(id => deleting.has(id))) throw conflict('A selected session is already being deleted')
      for (const id of request.sessionIds) deleting.set(id, marker)
      const withGroups = (index, run) => index === request.sessionIds.length ? run()
        : withBackupGroup(resolve(paths.backupRoot, request.sessionIds[index]), () => withGroups(index + 1, run))
      try {
        return await withGroups(0, () => withAttachmentReferences(paths.home, async () => {
          const initial = await collectSessionTrashPlan(ctx, paths, request, { filesystem })
          if (!equalTrashPlan(saved.fingerprint, trashPlanFingerprint(initial))) throw conflict('The selection changed after confirmation')
          const idle = new Map(request.stopActivity ? [] : request.sessionIds.map(id => [id, idleDeletionGuard(ctx, id)]))
          const leases = []
          let transaction
          let committed
          const warnings = []
          try {
            for (const id of request.sessionIds) {
              const guard = idle.get(id)
              await guard?.recheck()
              if (request.stopActivity) {
                const warning = await stopSessionActivity(ctx, id)
                if (warning) warnings.push(warning)
              }
              const admission = { stopActivity: request.stopActivity, checkIdle: guard?.check }
              await quiesceAndDetach(ctx, id, admission)
              if (request.stopActivity) await disposeLiveAgent(ctx, id)
              const activity = await askActivity(ctx, id)
              if (activity.length) throw busyError(id, activity)
              leases.push(await reserveTrashSession(ctx, id, admission))
            }
            const final = await collectSessionTrashPlan(ctx, paths, request, { checkSnapshot: true, filesystem })
            const shape = { stopActivity: request.stopActivity, final: true }
            if (!equalTrashPlan(trashPlanFingerprint(final, shape), trashPlanFingerprint(initial, shape))) {
              throw conflict('Selected files or session logs changed before snapshot creation')
            }
            const logById = new Map(final.logs.map(row => [row.id, row]))
            const rows = await Promise.all(request.order.map(async id => ({ ...logById.get(id), title: await readSessionTitle(ctx, id) ?? FALLBACK_TITLE })))
            transaction = store.begin(rows.map(row => {
              const omitted = missingCopies(row.reviewed)
              return { sessionId: row.id, title: row.title, original: row.log.path, placement: row.placement,
                ...request.children.find(child => child.sessionId === row.id),
                ...(row.missingUploads.length && { omittedAttachments: uploadOmissions(row.missingUploads) }),
                ...(omitted.length && { omittedGeneratedFiles: omitted }) }
            }), request.scope)
            await mkdir(join(transaction.path, 'snapshots'), { mode: 0o700 })
            store.recordSnapshots(transaction, [])
            const snapshots = []
            for (const row of rows) {
              const path = join(transaction.path, 'snapshots', row.id)
              await mkdir(path, { mode: 0o700 })
              store.recordSnapshots(transaction, [...snapshots, trashPathPlan(path, 'snapshot')])
              snapshots.push(await filesystem('snapshot', [diskPaths, { path: transaction.path }, row], { mutation: true }))
              store.recordSnapshots(transaction, snapshots)
            }
            const verified = await collectSessionTrashPlan(ctx, paths, request, { filesystem })
            if (!equalTrashPlan(trashPlanFingerprint(verified, { final: true }), trashPlanFingerprint(final, { final: true }))) {
              throw conflict('Selected files or session logs changed while creating the snapshots')
            }
            store.recordSnapshots(transaction, snapshots)
            const moveLogs = new Map(verified.logs.map(row => [row.id, row.log]))
            const moves = [...verified.moves, ...request.order.slice().reverse().map(id => moveLogs.get(id))]
            const check = () => {
              verified.check()
              for (const guard of idle.values()) guard.check()
            }
            if (move) committed = store.commit(transaction, moves, () => { check(); checkTrashPaths(snapshots) })
            else committed = await filesystem('commit', [store.root, now(), transaction, moves, final.retainedChecks, final.absentChecks, snapshots], {
              mutation: true, id: transaction.record.id, authorize: check, finalize: check,
            })
          } catch (error) {
            if (transaction && !['session-backup/trash-filesystem-timeout', 'session-backup/trash-filesystem-interrupted'].includes(error?.code)) {
              // An incomplete snapshot stays in place if its members cannot be verified.
              try {
                const { record } = store.lookup(transaction.record.id)
                if (record.state === 'preparing') await cleanPreparing(record)
              }
              catch (cleanup) { rememberRecoveryFailure(transaction.record.id, cleanup) }
            }
            throw error
          } finally {
            for (const release of leases.reverse()) {
              try { await release() } catch (error) { warnings.push(String(error)) }
            }
          }
          const { record } = store.lookup(committed.id)
          const cleaned = await cleanHost(record)
          return { deleted: true, sessionIds: request.sessionIds, deletionScope: request.scope, trash: store.summary(cleaned), warnings: [...warnings, ...cleaned.warnings] }
        }))
      } finally {
        for (const id of request.sessionIds) if (deleting.get(id) === marker) deleting.delete(id)
        releaseBatch()
      }
    })
  })
  const restore = id => exclusive(async () => {
    let { record } = store.lookup(id)
    if (record.state !== 'deleted' && record.state !== 'restored') throw conflict('Session trash entry is unavailable')
    if (record.state === 'restored' && record.restoreComplete) throw conflict('Session trash entry was already restored')
    const registry = ctx.get('workspaceRegistry')
    const persistence = ctx.get('sessionPersistence')
    const workspaces = registry?.list?.() ?? []
    const checkWorkspaceOwnership = (sessionId, workspaceId) => {
      for (const workspace of registry?.list?.() ?? []) {
        if (workspace.id !== workspaceId && (workspace.accounts?.(sessionId) ?? workspace.sessionIds?.includes(sessionId))) {
          throw conflict('The session is already accounted for by another workspace: ' + workspace.id)
        }
      }
    }
    for (const { sessionId, placement } of record.sessions) {
      assertSessionId(sessionId)
      checkWorkspaceOwnership(sessionId, placement.workspaceId)
      const workspace = workspaces.find(row => row.id === placement.workspaceId)
      if (placement.workspaceId !== null && (typeof workspace?.attachSession !== 'function' || typeof workspace?.insertSessionBefore !== 'function')) {
        throw conflict('The original workspace is unavailable: ' + placement.workspaceId)
      }
      if ((placement.pinned && typeof registry?.pinSession !== 'function') || (placement.archived && typeof registry?.archiveSession !== 'function')) {
        throw conflict('The host cannot restore the original archived or pinned state')
      }
    }
    return withAttachmentReferences(paths.home, async () => {
      const releases = []
      try {
        store.verifySnapshots(id)
        if (record.state === 'deleted') {
          if (typeof persistence?.reserveDeletion !== 'function') throw conflict('The host cannot reserve session IDs for restore')
          for (const row of record.sessions) {
            await assertDeletedSession(ctx, row.sessionId, paths)
            releases.push(await reserveTrashSession(ctx, row.sessionId, {}))
            await assertDeletedSession(ctx, row.sessionId, paths)
          }
          const check = () => {
            store.verifySnapshots(id)
            for (const { sessionId, placement } of record.sessions) checkWorkspaceOwnership(sessionId, placement.workspaceId)
          }
          if (move) store.restore(id, check)
          else await filesystem('restore', [store.root, now(), id], { mutation: true, id, authorize: check })
          record = store.lookup(id).record
        }
        store.verifyRestoredLogs(id)
        await artifactIdentity(record)
        for (const row of [...record.sessions].sort((a, b) => b.placement.index - a.placement.index)) {
          const { sessionId, placement } = row
          const stored = await sessionSnapshot(persistence, sessionId)
          if (stored?.header?.id !== sessionId || await locateSessionDir(sessionId, paths.sessionsRoot) !== row.original) {
            throw conflict('The host did not recognize the restored log: ' + sessionId)
          }
          checkWorkspaceOwnership(sessionId, placement.workspaceId)
          const workspace = workspaces.find(item => item.id === placement.workspaceId)
          if (workspace) {
            await workspace.attachSession(sessionId)
            const members = workspace.sessionIds ?? []
            const before = placement.before.find(item => members.includes(item))
            const fallback = members.filter(member => member !== sessionId)[placement.index]
            await workspace.insertSessionBefore(sessionId, before ?? fallback)
          }
          if (placement.archived && !registry.archivedSessionIds?.includes(sessionId)) await registry.archiveSession(sessionId)
          removed.delete(sessionId)
          persistence?.notifyFlushed?.(sessionId)
        }
        await restoreTrashPins(registry, record.sessions)
        record = store.update(id, { restoreComplete: true, warnings: [] })
        const warnings = []
        try { store.purge(id) } catch (error) { warnings.push(String(error.message ?? error)) }
        return { restored: true, sessions: record.sessions, warnings }
      } catch (error) {
        if (record.state === 'restored' && !record.restoreComplete) {
          try { store.update(id, { warnings: [String(error.message ?? error)] }) }
          catch (diagnostic) { reportRecovery(id, diagnostic) }
        }
        throw error
      } finally { for (const release of releases.reverse()) await release().catch(error => reportRecovery(id, error)) }
    })
  })
  // An orphan's projection can still serve another retained snapshot. Never
  // remove it on a partial selection, ambiguous history or a live session.
  const cleanInterruptedProjection = async sessionId => {
    const damaged = []
    const others = store.list(id => damaged.push(id))
    if (damaged.length || others.some(row => row.sessions.some(session => session.sessionId === sessionId))) return
    if (await backupRetentionReason(paths, sessionId) !== undefined) return
    const storage = paths.storagesRoot ?? join(paths.home, 'storages')
    const folder = join(storage, 'session_projcache', 'sessions')
    if (!await assertStoreDirectory(paths.home, storage, true) || !await assertDirectoryPath(storage, folder, true)) return
    const file = join(folder, sessionId + '.json')
    if (!await pathExists(file)) return
    const plan = trashPathPlan(file, 'projection')
    if (plan.directory || plan.stamp.nlink !== '1' || (process.getuid && plan.stamp.uid !== String(process.getuid()))) return
    if (ctx.get('agents')?.get?.(sessionId) || (await askActivity(ctx, sessionId, { requireAnswer: true })).length) return
    await assertDeletedSession(ctx, sessionId, paths)
    checkTrashPaths([plan])
    const cache = ctx.get('sessionProjectionCache')
    if (typeof cache?.invalidate === 'function') await cache.invalidate(sessionId)
    else rmSync(file)
  }
  const purge = (id, confirmed, interruptedVersion) => exclusive(async () => {
    if (confirmed !== true) throw badRequest('Confirm permanent removal of the entire trash entry')
    const { record } = store.lookup(id)
    if (record.state === 'preparing' || interruptedVersion !== undefined) {
      if (record.state !== 'preparing' || !record.warnings?.length || typeof interruptedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(interruptedVersion)) {
        throw conflict('Review the interrupted snapshot before confirming removal')
      }
      const sessionId = assertSessionId(record.sessions[0]?.sessionId)
      const purged = await filesystem('purgeInterrupted', [store.root, id, interruptedVersion], { mutation: true, id })
      if (purged) {
        try { await cleanInterruptedProjection(sessionId) }
        catch (error) { ctx.logger?.warn?.('session-backup: projection retained for ' + sessionId + ': ' + String(error)) }
      }
      return { purged }
    }
    if (record.state !== 'deleted' && record.state !== 'purging') throw conflict('This trash entry is not eligible for permanent removal')
    if (record.state === 'deleted' && !record.cleanupComplete && !(await cleanHost(record)).cleanupComplete) {
      throw conflict('Host cleanup still needs attention before permanent removal')
    }
    return { purged: store.purge(id, { early: true }) }
  })
  const group = body => describeTrashGroup(ctx, paths, body)
  const expand = async body => sessionTrashGroup(ctx, paths, scopedDeletionRequest({ sessionIds: body?.sessionIds }).sessionIds)
  const files = async body => {
    const membership = await expand(body)
    const result = await filesystem('inventory', [diskPaths, { sessionIds: membership.sessionIds }])
    membership.check()
    return { ...result, ...(membership.version && { groupVersion: membership.version, sessionIds: membership.sessionIds }) }
  }
  const reveal = async (body, signal) => {
    const membership = await expand(body)
    return revealSessionTrashPath(ctx, paths, { ...body, sessionIds: membership.sessionIds }, signal, filesystem, membership.check)
  }
  return { store, sweep, list, group, preview, execute, restore, purge, files, reveal, revealInterrupted }
}

function sessionDeletionScope(value) {
  if (value !== undefined && !['session', 'generated', 'attachments', 'all'].includes(value)) {
    throw badRequest('deletionScope must be session, generated, attachments, or all')
  }
  return 'session'
}

/**
 * Permanently delete one Session: scheduled reminders, durable log, spill,
 * projection checkpoint, workspace accounting. Idle sessions delete outright;
 * running work is refused (`workspace/session-active` + the activity list, so
 * the dialog upgrades in place to its stop-first variant) unless the caller
 * chose `stopActivity`, which stops that work first — the kernel's gate,
 * replayed on the plugin's own routes.
 * @param ctx - host context, source of every cascade service.
 * @param sessionId - the Session to destroy.
 * @param options - `{ stopActivity }`; legacy file scopes are narrowed to `session`.
 * @returns `{ deleted: true }`, including for an id this process already deleted.
 */
export async function deleteSessionCascade(ctx, sessionId, options = {}) {
  assertSessionId(sessionId)
  sessionDeletionScope(options.deletionScope)
  const stopActivity = options.stopActivity === true
  const existing = deleting.get(sessionId)
  if (existing !== undefined) {
    if (existing.scoped || existing.stopActivity !== stopActivity) {
      throw conflict('The session is already being deleted with different options; wait for that request to finish')
    }
    return await existing.operation
  }
  const paths = options.paths ?? deletePaths()
  const group = resolve(paths.backupRoot ?? backupRoot(paths.home ?? dshHome()), sessionId)
  // File cleanup belongs to backup management. Old clients cannot broaden this
  // operation through file scopes, preview tokens, or global retry settings.
  const operation = withBackupGroup(group, () => withAttachmentReferences(paths.home ?? dshHome(), async () => {
    return {
      ...await runDelete(ctx, sessionId, stopActivity, paths, options),
      deletionScope: 'session',
    }
  }))
  const pending = { operation, stopActivity }
  deleting.set(sessionId, pending)
  try {
    return await operation
  } finally {
    if (deleting.get(sessionId) === pending) deleting.delete(sessionId)
  }
}

/**
 * Any trace of the id left after its log directory vanished: a live in-memory
 * Session, its projection checkpoint, or workspace accounting. A delete that
 * only checks disk answers 404 for such a half-deleted residue and strands a
 * row the Sidebar still lists forever, so this decides between "clean up the
 * leftovers" and a genuine not-found refusal.
 */
async function hasResidual(ctx, sessionId, paths) {
  try {
    const live = ctx.get('sessions')?.get?.(sessionId)
    if (live !== undefined && live !== null) return true
  } catch {
    // a store that cannot answer falls through to the on-disk probes
  }
  const storages = paths.storagesRoot ?? join(paths.home ?? dshHome(), 'storages')
  if (await pathExists(join(storages, 'session_projcache', 'sessions', `${sessionId}.json`))) return true
  const registry = ctx.get('workspaceRegistry')
  if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
    for (const workspace of registry.list()) {
      const members = Reflect.get(workspace, 'sessionIds')
      if (Array.isArray(members) && members.includes(sessionId)) return true
    }
  }
  return false
}

async function runDelete(ctx, sessionId, stopActivity, explicitPaths, operationOptions = {}) {
  const agent = ctx.get('agents')?.get?.(sessionId)
  // Native initialization announces the Session before setup publishes its
  // Agent. Without that Agent we cannot reserve its initialization maintenance.
  if (!stopActivity && agent == null && ctx.get('sessions')?.get?.(sessionId) != null) {
    throw busyError(sessionId, [{ kind: 'unknown' }])
  }
  if (stopActivity || agent == null) return runDeleteNow(ctx, sessionId, stopActivity, explicitPaths, operationOptions)
  // Public status also says idle during maintenance. Reserve actual idleness;
  // inbox writes remain admitted and change seq, causing a safe refusal below.
  if (typeof agent.runMaintenance !== 'function' || !idleInboxEmpty(agent)) throw busyError(sessionId, [{ kind: 'unknown' }])
  let entered = false
  let result
  try {
    result = agent.runMaintenance(() => {
      entered = true
      return runDeleteNow(ctx, sessionId, false, explicitPaths, operationOptions)
    })
  } catch (error) {
    if (!entered) throw busyError(sessionId, [{ kind: 'unknown' }])
    throw error
  }
  return await result
}

async function runDeleteNow(ctx, sessionId, stopActivity, explicitPaths, operationOptions = {}) {
  const paths = explicitPaths ?? deletePaths()
  const home = paths.home ?? dshHome()
  const artifacts = new SessionArtifactStore(home)
  const uploads = new AttachmentCleanupStore(home, paths)
  const persistence = ctx.get('sessionPersistence')
  // Capture admission before storage inspection or checkpoints can yield.
  const idle = stopActivity ? undefined : idleDeletionGuard(ctx, sessionId)
  const deletionWarnings = new Set()
  let backupResult
  const revokeCleanupIntent = async () => {
    // Prevent an older file-cleanup queue from turning this session-only action
    // into a later file deletion. A new choice in backup management is required.
    await artifacts.cancelPending(sessionId)
    await uploads.cancelPending(sessionId)
  }
  const finish = async (result) => {
    removed.add(sessionId)
    // Derived data is cleared only after proven log removal. Its failure is a
    // warning on a completed deletion, and an idempotent retry runs it again.
    const warnings = [...deletionWarnings, ...await cascadeCaches(ctx, sessionId, paths)]
    await operationCheckpoint(operationOptions, 'delete-caches-complete', { sessionId, warnings }, true)
    emitRemoved(ctx, sessionId)
    return {
      ...result,
      ...(backupResult ? { backup: backupResult } : {}),
      ...(warnings.length === 0 ? {} : { warnings }),
    }
  }
  await assertStoreDirectory(home, paths.sessionsRoot, true)
  let snapshot
  if (typeof persistence?.stat === 'function') {
    try { snapshot = await sessionSnapshot(persistence, sessionId) }
    catch (error) { throw internalError(sessionId, 'its stored state could not be read; nothing was deleted', error) }
  }
  const directory = await locateSessionDir(sessionId, paths.sessionsRoot)
  await operationCheckpoint(operationOptions, 'delete-inspected', { sessionId, originalTarget: directory === undefined ? null : await fileIdentity(directory),
    authorization: { stopActivity, deletionScope: 'session' } })
  const orphaned = typeof persistence?.stat === 'function' && snapshot == null && directory === undefined
  if (orphaned && removed.has(sessionId)) {
    await revokeCleanupIntent()
    return await finish({ deleted: true })
  }
  if (orphaned && !(await hasResidual(ctx, sessionId, paths)) && !(await artifacts.has(sessionId))) {
    throw notFoundError(sessionId)
  }
  if (!stopActivity) {
    const activity = await askActivity(ctx, sessionId)
    if (activity.length > 0) throw busyError(sessionId, activity)
  }
  idle?.check()

  const backups = paths.backupRoot ?? backupRoot(home)
  const saveBackup = async (allowChanging = false) => {
    try {
      const backup = await createBackupNow(ctx, sessionId, { ...paths, ...operationOptions, backupRoot: backups, beforeDelete: true })
      // Report the effect of the whole deletion: create outranks update, then reuse.
      if (!backupResult || backupResult.reused || (!backup.updated && !backup.reused)) {
        backupResult = { updated: backup.updated === true, reused: backup.reused === true }
      }
      for (const warning of backup.warnings ?? []) deletionWarnings.add(String(warning))
    } catch (error) {
      // A running writer may prevent a consistent preflight snapshot. The user
      // authorized stopping it; only the post-stop backup must be consistent.
      if (allowChanging && serializeOperationError(error).code === 'session-backup/source-changing') return
      throw internalError(sessionId, 'its final backup could not be saved; the session was not deleted', error)
    }
  }
  // Catch allocation, link and read errors before stop providers can remove
  // reminders. Stopping activity itself cannot be rolled back; the final copy
  // below still captures events appended while that stop completes.
  if (!orphaned) await saveBackup(stopActivity)
  await operationCheckpoint(operationOptions, 'delete-stopping', { sessionId })
  await idle?.recheck()
  if (stopActivity) {
    const warning = await stopSessionActivity(ctx, sessionId)
    if (warning) deletionWarnings.add(warning)
  }
  const admission = { stopActivity, checkIdle: idle?.check, orphaned }
  await quiesceAndDetach(ctx, sessionId, admission)
  if (stopActivity) {
    const settleDeadline = Date.now() + STOP_SETTLE_MAX_MS
    for (;;) {
      const activity = await askActivity(ctx, sessionId)
      if (activity.length === 0) break
      if (Date.now() >= settleDeadline) throw busyError(sessionId, activity)
      await sleep(STOP_SETTLE_POLL_MS)
    }
  }
  if (stopActivity) await disposeLiveAgent(ctx, sessionId)
  idle?.check()
  if (orphaned) {
    // A storage read failure never reaches here: both stat and the filesystem
    // proved absence before any residual membership or cache is changed.
    await revokeCleanupIntent()
    await idle?.recheck()
    await purgeSchedule(ctx, sessionId)
    idle?.check()
    return await finish({ deleted: true, alreadyGone: true })
  }
  const lease = await acquireDeletionLease(ctx, sessionId, admission)
  let logRemoved = false
  try {
    idle?.check()
    await saveBackup()
    await idle?.recheck()
    await operationCheckpoint(operationOptions, 'delete-final-backup-complete', { sessionId })
    await revokeCleanupIntent()
    idle?.check()
    await purgeSchedule(ctx, sessionId)
    await operationCheckpoint(operationOptions, 'delete-removing-log', { sessionId })
    // Keep other writers out until removal completes, including native retries.
    await removeStored(ctx, sessionId, paths, idle?.check)
    logRemoved = true
    await operationCheckpoint(operationOptions, 'delete-log-removed', { sessionId, logRemoved: true }, true)
  } finally {
    try {
      await lease?.close?.()
    } catch (error) {
      // Preserve a primary refusal, or report the already completed removal.
      ctx.logger?.warn?.(`session-backup: releasing lease for '${sessionId}' failed: ${String(error)}`)
      if (logRemoved) deletionWarnings.add('The session log was deleted, but releasing its write lease failed.')
    }
  }
  return await finish({ deleted: true })
}

/** Any entry protects the group; unreadable references are a verification failure. */
async function backupRetentionStatus(paths, sessionId, excludedBackup) {
  try {
    const home = paths.home ?? dshHome()
    const root = paths.backupRoot ?? backupRoot(home)
    if (!(await assertStoreDirectory(home, root, true))) return undefined
    const group = join(root, assertSessionId(sessionId))
    if (!(await assertDirectoryPath(root, group, true))) return undefined
    const entries = (await readdir(group)).filter(name => !SKIP_NAMES.has(name)
      && !(excludedBackup instanceof Set ? excludedBackup.has(join(group, name)) : join(group, name) === excludedBackup))
    return entries.length > 0 ? {
      code: 'retained-backup',
      reason: 'Another backup still exists; additional file and cache cleanup was skipped',
    } : undefined
  } catch (error) {
    return { code: 'verification-failed', reason: `Backup references cannot be verified: ${String(error?.message ?? error)}` }
  }
}

async function backupRetentionReason(paths, sessionId, excludedBackup) {
  return (await backupRetentionStatus(paths, sessionId, excludedBackup))?.reason
}

/** Only a proven-absent Session may lose its registered temporary files. */
async function assertDeletedSession(ctx, sessionId, paths) {
  const persistence = ctx.get('sessionPersistence')
  if (typeof persistence?.stat !== 'function') throw conflict('Session absence cannot be verified in this profile')
  const source = await sessionSnapshot(persistence, sessionId) != null ? 'persistence'
    : ctx.get('sessions')?.get?.(sessionId) != null ? 'memory'
      : await locateSessionDir(sessionId, paths.sessionsRoot) !== undefined ? 'directory' : undefined
  if (source !== undefined) {
    throw conflict('The session still exists; additional file and cache cleanup was skipped', {
      cleanupSkipped: { code: 'session-exists', source },
    })
  }
}

/** Read exact backup membership without the forgiving UI listing's error fallback. */
async function fileBackups(paths, sessionId, { allowLegacy = false } = {}) {
  const home = paths.home ?? dshHome()
  const root = paths.backupRoot ?? backupRoot(home)
  if (!(await assertStoreDirectory(home, root, true))) return []
  const group = join(root, assertSessionId(sessionId))
  if (!(await assertDirectoryPath(root, group, true))) return []
  const result = []
  for (const entry of await readdir(group, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue
    const path = join(group, entry.name)
    await assertDirectoryPath(root, path)
    const manifest = await readManifest(path)
    if (manifest === undefined && allowLegacy) continue
    if (manifest?.sessionId !== sessionId) throw conflict('A backup manifest is unreadable or belongs to another session; file cleanup was refused')
    result.push({ ...manifest, path })
  }
  return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

/** Reference scans must not mistake a failed UI listing for an empty backup store. */
async function referenceBackups(paths) {
  const home = paths.home ?? dshHome()
  const root = paths.backupRoot ?? backupRoot(home)
  if (!(await assertStoreDirectory(home, root, true))) return (paths.referenceCopies ?? []).map(copy => ({ path: copy.path, sessionId: copy.sessionId }))
  const rows = []
  for (const group of await readdir(root, { withFileTypes: true })) {
    if (group.name === '.pending' || SKIP_NAMES.has(group.name)) continue
    const sessionId = assertSessionId(group.name)
    const directory = join(root, group.name)
    await assertDirectoryPath(root, directory)
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (SKIP_NAMES.has(entry.name)) continue
      const path = join(directory, entry.name)
      await assertDirectoryPath(root, path)
      const manifest = await readManifest(path)
      if (manifest !== undefined && manifest.sessionId !== sessionId) throw conflict('Backup reference identity does not match its group')
      rows.push({ path, sessionId })
    }
  }
  return [...rows, ...(paths.referenceCopies ?? []).map(copy => ({ path: copy.path, sessionId: copy.sessionId }))]
}

/** Freeze persisted reference membership before scanning, including unloaded Sessions. */
async function prepareGeneratedReferenceCheck(paths, { activeOnly = false, sessionVersions } = {}) {
  const stamps = new Map()
  const ancestors = new Map()
  const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'nlink']
  const stamp = info => fields.map(key => String(info[key])).join(':')
  const ancestorStamp = info => ['dev', 'ino', 'mode', 'uid'].map(key => String(info[key])).join(':')
  const changed = () => activeOnly ? changedTrashReferences() : conflict('Persisted Session or backup references changed during generated-file cleanup')
  const home = paths.home ?? dshHome()
  const roots = new Set([paths.sessionsRoot ?? sessionsRoot(home)])
  if (!activeOnly) {
    roots.add(paths.backupRoot ?? backupRoot(home))
    for (const copy of paths.referenceCopies ?? []) roots.add(copy.path)
  }
  let count = 0
  const membersOf = (path, entries) => entries.filter(name => (activeOnly || !SKIP_NAMES.has(name))
    && !(path === resolve(paths.backupRoot ?? backupRoot(home)) && name === '.pending')).sort()
  const remember = (path, value) => {
    if (++count > 250000) throw conflict('Reference tree is too large to verify safely')
    const previous = stamps.get(path)
    if (previous !== undefined && JSON.stringify(previous) !== JSON.stringify(value)) throw changed()
    stamps.set(path, value)
  }
  const visit = async (path, depth = 0, tree) => {
    const info = await lstat(path, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink()) throw changed()
    const members = membersOf(path, await readdir(path))
    remember(path, { stamp: stamp(info), members })
    // Reuse only reference summaries, keyed by the exact tree guarded by check().
    if (sessionVersions && depth === 2) tree = []
    tree?.push([path, stamps.get(path)])
    for (const name of members) {
      if (++count > 250000) throw conflict('Reference tree is too large to verify safely')
      const child = join(path, name)
      const entry = await lstat(child, { bigint: true })
      if (entry.isSymbolicLink()) throw changed()
      if (entry.isDirectory()) await visit(child, depth + 1, tree)
      else if (/^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/.test(name)
          || /^session.*\.jsonl(?:\.|$)/i.test(name)
          || name === MANIFEST_FILE || name === '.session-backup-generated-restore.jsonl') {
        if (!entry.isFile()) throw changed()
        remember(child, { stamp: stamp(entry) })
        tree?.push([child, stamps.get(child)])
      }
    }
    if (sessionVersions && depth === 2) sessionVersions.set(path, {
      version: createHash('sha256').update(JSON.stringify(tree)).digest('hex'),
      unchanged: () => tree.every(([file, expected]) => stamp(lstatSync(file, { bigint: true })) === expected.stamp),
    })
  }
  for (const value of roots) {
    if (typeof value !== 'string' || !isAbsolute(value)) throw changed()
    const target = resolve(value)
    const chain = []
    for (let path = target; ; path = dirname(path)) {
      chain.unshift(path)
      if (dirname(path) === path) break
    }
    let absent = false
    for (const path of chain) {
      let info
      try { info = await lstat(path, { bigint: true }) }
      catch (error) {
        if (error.code !== 'ENOENT') throw error
        // A missing root can be created and removed while the live list returns
        // to its original value. Its existing parent's stamp catches that ABA.
        const parent = dirname(path)
        const parentInfo = await lstat(parent, { bigint: true })
        remember(parent, { stamp: stamp(parentInfo), members: membersOf(parent, await readdir(parent)) })
        remember(path, null)
        absent = true
        break
      }
      if (!info.isDirectory() || info.isSymbolicLink()) throw changed()
      const expected = ancestorStamp(info)
      if (ancestors.has(path) && ancestors.get(path) !== expected) throw changed()
      ancestors.set(path, expected)
    }
    if (!absent) await visit(target)
  }
  return () => {
    try {
      for (const [path, expected] of ancestors) {
        const info = lstatSync(path, { bigint: true })
        if (!info.isDirectory() || info.isSymbolicLink() || ancestorStamp(info) !== expected) throw changed()
      }
      for (const [path, expected] of stamps) {
        let info
        try { info = lstatSync(path, { bigint: true }) }
        catch (error) { if (expected === null && error.code === 'ENOENT') continue; throw error }
        if (expected === null || info.isSymbolicLink() || stamp(info) !== expected.stamp) throw changed()
        if (expected.members !== undefined
            && (!info.isDirectory() || JSON.stringify(membersOf(path, readdirSync(path))) !== JSON.stringify(expected.members))) throw changed()
        if (expected.members === undefined && !info.isFile()) throw changed()
      }
    } catch { throw changed() }
  }
}

/** Flush live tails and retain both their identity and the persisted reference proof. */
async function prepareGeneratedLiveCheck(ctx, persistence, paths, options = {}) {
  const outsideSelection = session => !options.excluded?.has(session?.id)
  const sessions = ctx?.get?.('sessions')
  const persistenceOwner = corpusOwner(persistence)
  const sessionOwner = corpusOwner(sessions)
  let live = []
  if (sessions != null) {
    if (typeof sessions.list !== 'function' || typeof sessions.flush !== 'function') throw conflict('Loaded Session references cannot be verified')
    const loaded = sessions.list()
    if (!Array.isArray(loaded)) throw conflict('Loaded Session membership cannot be verified')
    live = loaded.filter(outsideSelection)
    if (!Array.isArray(live) || live.some(session => !Number.isSafeInteger(session?.seq))) throw conflict('Loaded Session membership cannot be verified')
  }
  const versions = live.map(session => session.seq)
  for (const session of live) {
    if (await sessions.flush(session) !== true) throw conflict('Loaded Session references could not be flushed')
  }
  const checkPersisted = await prepareGeneratedReferenceCheck(paths, options)
  return () => {
    const currentSessions = ctx?.get?.('sessions')
    if (corpusOwner(currentSessions) !== sessionOwner || corpusOwner(ctx?.get?.('sessionPersistence')) !== persistenceOwner) {
      throw conflict('Session storage changed during generated-file cleanup')
    }
    const current = currentSessions == null ? [] : currentSessions.list()?.filter(outsideSelection)
    if (!Array.isArray(current) || current.length !== live.length
        || current.some((session, index) => session !== live[index] || session.seq !== versions[index])) {
      if (options.activeOnly) throw changedTrashReferences('Loaded session references changed during verification')
      throw conflict('Loaded Session references changed during generated-file cleanup')
    }
    checkPersisted()
  }
}

/** Ancestor references also protect owned folders and the files inside them. */
function generatedReferenceOverlaps(left, right) {
  return [relative(left, right), relative(right, left)].some(path => path === ''
    || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)))
}

// Only a known frame-layout mismatch permits a disk-only scan. The Host
// expects a standalone header frame, while a complete JSONL stream may have
// the header and events in the same frame. Never ignore the omitted reader.
function unverifiedCatalogSession(id) {
  return failure('session-backup/trash-catalog', 'A session on disk is missing from the active session catalog', 409, { sessionId: id })
}

async function unlistedSessionValidator(persistence, id, dir) {
  const refuse = () => unverifiedCatalogSession(id)
  const log = join(dir, 'session.v4.jsonl.zstd')
  if (!SESSION_ID_PATTERN.test(id) || typeof persistence.stat !== 'function') throw refuse()
  try { await persistence.stat(id) }
  catch (error) {
    if (error?.name !== 'SessionPersistenceCorruptionError'
        || error.cause?.message !== 'corrupt Zstandard session log: first frame is not exactly one header line'
        || !error.message?.endsWith('(raw log: ' + log + ')')) throw refuse()
    let next = -1
    const validate = (row, path) => {
      if (path !== log) throw refuse()
      if (next === -1) {
        if (row?.type !== 'session' || row.version !== 4 || row.id !== id || !Number.isSafeInteger(row.createdAt)
            || (row.cwd !== undefined && (typeof row.cwd !== 'string' || !isAbsolute(row.cwd)))
            || row.isSeeded !== false || !Number.isSafeInteger(row.delegationDepth) || row.delegationDepth < 0) throw refuse()
      } else if (typeof row?.type !== 'string' || !row.type || row.type === 'session'
          || row.seq !== next || !Number.isSafeInteger(row.time)) throw refuse()
      next++
    }
    return { validate, complete: () => next > 0 }
  }
  throw refuse()
}

const trashReferenceCache = new Map()

function changedTrashReferences(message = 'Session references changed during verification') {
  return failure('session-backup/trash-references-changed', message, 409)
}

/** Read-only reference check. Candidates must come from verified snapshots. */
export async function prepareSessionTrashReferences(ctx, paths, selection) {
  // A cold scan can overlap an unrelated append. Retry only the read phase,
  // never a returned commit guard, confirmation, move or recovery operation.
  for (let attempt = 0; ; attempt++) {
    try { return await scanSessionTrashReferences(ctx, paths, selection) }
    catch (error) {
      if (attempt >= 2 || error?.code !== 'session-backup/trash-references-changed') throw error
    }
  }
}

async function scanSessionTrashReferences(ctx, paths, { sessionIds, attachments = [], generated = [] }) {
  const excluded = new Set(sessionIds.map(assertSessionId))
  if (attachments.length === 0 && generated.length === 0) return { conflicts: [], check() {} }
  const home = paths.home ?? dshHome()
  const root = paths.sessionsRoot ?? sessionsRoot(home)
  const persistence = ctx?.get?.('sessionPersistence')
  if (typeof persistence?.list !== 'function' || typeof persistence?.config?.root !== 'string'
      || resolve(persistence.config.root) !== resolve(root)) throw conflict('The active session corpus cannot be verified')
  const sessionVersions = new Map()
  const check = await prepareGeneratedLiveCheck(ctx, persistence, { ...paths, sessionsRoot: root }, { activeOnly: true, excluded, sessionVersions })
  const snapshots = await persistence.list()
  if (!Array.isArray(snapshots)) throw conflict('Active session membership cannot be verified')
  const conflicts = []
  const seen = new Set()
  const parents = new Map()
  for (const snapshot of snapshots) {
    const id = assertSessionId(snapshot?.header?.id)
    if (seen.has(id)) throw conflict('Active session membership contains duplicate IDs')
    seen.add(id)
    if (snapshot.header.parentSession) parents.set(id, snapshot.header.parentSession)
  }
  // Cross-check the catalog against disk. A failed parse can cause a Host to
  // omit a session from its catalog, which cannot prove it has no references.
  const directories = new Map()
  for (const project of await readdir(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue
    const parent = join(root, project.name)
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const id = entry.name
      if (directories.has(id)) throw conflict('An active session ID has multiple log directories', { sessionId: id })
      directories.set(id, join(parent, id))
    }
  }
  for (const id of seen) {
    if (!excluded.has(id) && !directories.has(id)) throw conflict('An active session log could not be located', { sessionId: id })
  }
  for (const [id, dir] of directories) {
    if (excluded.has(id)) continue
    const fallback = seen.has(id) ? undefined : await unlistedSessionValidator(persistence, id, dir)
    const parentSessionId = parents.get(id)
    const add = (category, file) => conflicts.push({ ...file, category, sessionId: id,
      ...(seen.has(parentSessionId) && { parentSessionId }) })
    const tree = sessionVersions.get(dir)
    const version = tree?.version
    let summary = fallback || !version ? undefined : trashReferenceCache.get(dir)
    if (!summary || summary.version !== version || (attachments.length && !summary.uploads)) {
      // One stable decode covers both categories, including nested attachment references.
      const uploads = attachments.length ? new Map() : undefined
      const refs = await readGeneratedReferences(dir, { home, strict: true, onRecord(row, path) {
        fallback?.validate(row, path)
        if (uploads) attachmentRefs(row, uploads)
      } }).catch(error => {
        if (error?.code === 'GENERATED_FILES_CHANGED') throw changedTrashReferences()
        if (fallback) throw unverifiedCatalogSession(id)
        throw error
      })
      if (fallback && !fallback.complete()) throw unverifiedCatalogSession(id)
      if (refs.sessionId !== id) throw conflict('An active session log has a different identity from its catalog entry', { sessionId: id })
      summary = { version, uploads: uploads && new Set(uploads.keys()), paths: [...refs.paths, ...refs.inputs.paths], names: new Set(refs.inputs.names) }
      if (!fallback && tree && tree.unchanged()) {
        trashReferenceCache.set(dir, summary)
        if (trashReferenceCache.size > 1024) trashReferenceCache.delete(trashReferenceCache.keys().next().value)
      }
    }
    if (attachments.length > 0) {
      for (const file of attachments) if (summary.uploads.has(file.id)) add('attachments', file)
    }
    if (generated.length > 0) {
      const { paths: referencedPaths, names } = summary
      for (const file of generated) {
        if (referencedPaths.some(path => generatedReferenceOverlaps(path, file.path))) add('generated', file)
        else if (names.has(basename(file.path).normalize('NFC').toLocaleLowerCase('en-US'))) {
          add('generated', { ...file, reason: 'unverified-input-path' })
        }
      }
    }
  }
  const live = ctx?.get?.('sessions')?.list?.() ?? []
  if (live.some(session => !excluded.has(session.id) && !directories.has(session.id))) {
    throw conflict('A loaded session has no verifiable persisted reference log')
  }
  check()
  return { conflicts, check }
}

/** Other explicit delivery or observed-creation references protect a source. */
function generatedProtection(ctx, paths, sessionId) {
  const scan = async (path, prepared) => {
    const persistence = ctx?.get?.('sessionPersistence')
    if (typeof persistence?.list !== 'function' || typeof persistence.open !== 'function') {
      return 'Other session file references cannot be verified; the source was retained'
    }
    let checkLive
    try { checkLive = await prepareGeneratedLiveCheck(ctx, persistence, paths) }
    catch (error) { return `Session references cannot be verified: ${String(error?.message ?? error)}` }
    const issues = []
    const store = new DeliveredFileStore(ctx, paths, { listBackups: () => referenceBackups({ ...paths, referenceCopies: undefined }) })
    const refs = await store.references(issue => issues.push(issue))
    if (issues.length > 0) return `File references cannot be verified: ${issues[0].reason}`
    for (const [other, files] of refs) {
      if (other !== sessionId && [...files.keys()].some(reference => generatedReferenceOverlaps(reference, path))) return {
        code: 'shared-reference', sessionId: other, reason: `Another session or backup (${other}) references this file or folder`,
      }
    }
    try {
      const snapshots = await persistence.list()
      if (!Array.isArray(snapshots)) return 'Session membership cannot be verified; the source was retained'
      for (const snapshot of snapshots) {
        const id = snapshot?.header?.id
        if (typeof id !== 'string') return 'A live session has no reliable identity; file references were retained'
        if (id !== sessionId) {
          const source = await locateSessionDir(assertSessionId(id), paths.sessionsRoot)
          if (source === undefined) return 'A live session log cannot be located; file references were retained'
          const references = await readGeneratedReferences(source)
          if (references.paths.some(reference => generatedReferenceOverlaps(reference, path))) {
            return { code: 'shared-reference', sessionId: id, reason: `Another session (${id}) references this generated file or folder` }
          }
        }
        const handle = await persistence.open(id, 'read')
        try {
          if (handle.header?.id !== id) return 'Session input identity cannot be verified; the source was retained'
          let offset = 0
          let inputCwd = handle.header?.cwd
          for (;;) {
            const batch = await handle.read(offset, 256)
            if (!Array.isArray(batch?.events)) return 'Session inputs cannot be verified; the source was retained'
            if (batch.events.length === 0) break
            for (const event of batch.events) {
              if (event?.type === 'workspace-root/change' && typeof event.data?.cwd === 'string' && isAbsolute(event.data.cwd)) inputCwd = event.data.cwd
              const inputs = inputFileReferences(event, inputCwd)
              if (inputs.paths.some(reference => generatedReferenceOverlaps(reference, path))) return {
                code: 'user-input-reference', sessionId: id, reason: `A session (${id}) references this file or folder as user input`,
              }
              if (inputs.names.includes(basename(path).normalize('NFC').toLocaleLowerCase('en-US'))) {
                return `A session (${id}) has a user input with the same filename; its source path cannot be verified`
              }
            }
            offset += batch.events.length
            if (!Number.isSafeInteger(offset)) return 'Session input inventory is too large to verify'
          }
        } finally { await handle.close() }
      }
      for (const backup of await referenceBackups(paths)) {
        const refs = await readGeneratedReferences(backup.path)
        if (backup.sessionId !== sessionId && refs.paths.some(reference => generatedReferenceOverlaps(reference, path))) {
          return { code: 'shared-reference', sessionId: backup.sessionId, reason: `A retained backup (${backup.sessionId}) references this generated file or folder` }
        }
        if (refs.inputs.paths.some(reference => generatedReferenceOverlaps(reference, path))) {
          return { code: 'user-input-reference', sessionId: backup.sessionId, reason: `A retained backup (${backup.sessionId}) references this file or folder as user input` }
        }
        if (refs.inputs.names.includes(basename(path).normalize('NFC').toLocaleLowerCase('en-US'))) {
          return `A retained backup (${backup.sessionId}) has a user input with the same filename; its source path cannot be verified`
        }
      }
      checkLive()
      // Carry this snapshot through the store's asynchronous queue and hashing.
      // The consumer must call it synchronously with the actual unlink/rmdir.
      prepared.check = checkLive
    } catch (error) { return `Session input references cannot be verified: ${String(error?.message ?? error)}` }
    return undefined
  }
  const prepare = async path => {
    const prepared = {}
    const reason = await scan(path, prepared)
    return reason === undefined ? prepared : { reason }
  }
  const protect = async path => (await prepare(path)).reason
  protect.prepare = prepare
  return protect
}

const combineCleanup = (left, right) => ({
  removed: (left.removed ?? 0) + (right.removed ?? 0),
  bytes: (left.bytes ?? 0) + (right.bytes ?? 0),
  retained: left.retained === null || right.retained === null ? null : (left.retained ?? 0) + (right.retained ?? 0),
  failed: [...(left.failed ?? []), ...(right.failed ?? [])],
  ...((left.retainedDetails?.length ?? 0) + (right.retainedDetails?.length ?? 0) > 0
    ? { retainedDetails: [...(left.retainedDetails ?? []), ...(right.retainedDetails ?? [])] } : {}),
  ...((left.missing ?? 0) + (right.missing ?? 0) > 0 ? { missing: (left.missing ?? 0) + (right.missing ?? 0) } : {}),
  ...((left.ready ?? 0) + (right.ready ?? 0) > 0 ? { ready: (left.ready ?? 0) + (right.ready ?? 0) } : {}),
  ...((left.directoriesRemoved ?? 0) + (right.directoriesRemoved ?? 0) > 0 ? { directoriesRemoved: (left.directoriesRemoved ?? 0) + (right.directoriesRemoved ?? 0) } : {}),
  ...((left.directoriesRetained ?? 0) + (right.directoriesRetained ?? 0) > 0 ? { directoriesRetained: (left.directoriesRetained ?? 0) + (right.directoriesRetained ?? 0) } : {}),
  ...(left.reason === undefined && right.reason === undefined ? {} : { reason: [left.reason, right.reason].filter(Boolean).join('; ') }),
})

async function cleanupDeliveredSources(ctx, sessionId, paths, selected, copies, options = {}) {
  const result = { removed: 0, bytes: 0, retained: 0, failed: [] }
  const seen = new Set()
  try {
    const backups = copies ?? await fileBackups(paths, sessionId)
    const protect = generatedProtection(ctx, paths, sessionId)
    for (const backup of backups) {
      if (backup.generatedFiles === undefined) continue
      await validateGeneratedFiles(backup.path, backup.generatedFiles, { home: paths.home })
      const entries = [...backup.generatedFiles.entries, ...(backup.generatedFiles.directories ?? [])]
        .filter(entry => !seen.has(entry.id) && (selected === undefined || selected.includes(entry.id)))
      for (const entry of entries) seen.add(entry.id)
      if (entries.length === 0) continue
      const cleanup = await cleanupGeneratedFiles(backup.path, backup.generatedFiles, { ...options, home: paths.home, protect, ids: entries.map(entry => entry.id) })
      Object.assign(result, combineCleanup(result, cleanup))
    }
    if (selected !== undefined) for (const id of selected) if (!seen.has(id)) {
      result.retained++
      result.failed.push({ id, reason: 'No verified backup payload owns this delivered file' })
    }
    if (selected === undefined) {
      const external = await new DeliveredFileStore(ctx, paths, { listBackups }).files(sessionId)
      for (const row of external) if (!seen.has(row.id) && row.available) {
        result.retained++
        result.failed.push({ id: row.id, reason: 'The delivered source has no verified backup copy and was retained' })
      }
    }
  } catch (error) {
    result.retained = selected?.length ?? null
    result.failed.push({ id: sessionId, reason: String(error?.message ?? error) })
  }
  return result
}

async function removeBackedArtifacts(ctx, sessionId, paths, artifacts, selected, copies, options = {}) {
  const backups = copies ?? await fileBackups(paths, sessionId)
  // An explicit manual selection can independently authorize registered
  // objects when there are no backups. Automatic retries and snapshot scopes
  // always require payload proof, even after the last backup has disappeared.
  const independentSelection = copies === undefined && selected !== undefined && backups.length === 0
  const covered = new Map()
  for (const backup of backups) {
    if (backup.artifactFiles === undefined) continue
    await artifacts.validateBackup(sessionId, backup.path, backup.artifactFiles)
    for (const entry of backup.artifactFiles.entries) {
      const key = JSON.stringify([entry.id, entry.name, entry.bytes, entry.sha256])
      covered.set(key, true)
    }
  }
  const rows = (await artifacts.files(sessionId)).filter(row => selected === undefined || selected.includes(row.id))
  const result = { removed: 0, bytes: 0, retained: 0, failed: [], ...(selected === undefined ? {} : { missing: 0 }) }
  const protect = generatedProtection(ctx, paths, sessionId)
  for (const row of rows) {
    try {
      if (row.status === 'unsafe') throw conflict(row.reason ?? 'The registered file cannot be verified')
      if (!independentSelection && !covered.has(JSON.stringify([row.id, row.name, row.bytes, row.sha256]))) {
        result.reason = 'Files without verified backup contents were retained'
        throw conflict('A retained backup has no verified payload for this registered file')
      }
      if (row.status === 'missing') {
        if (options.preflight) result.missing = (result.missing ?? 0) + 1
        else Object.assign(result, combineCleanup(result, await artifacts.removeSelected(sessionId, [row.id], options)))
        continue
      }
      // Check each original path immediately before its identity-checked store
      // removal; a reference to one object must not block unrelated choices.
      const protection = await protect.prepare(row.paths[0])
      const reason = protection.reason
      if (reason) {
        if (recordGeneratedRetention(result, { id: row.id, path: row.paths[0] }, reason)) continue
        throw conflict(reason?.reason ?? reason)
      }
      Object.assign(result, combineCleanup(result, await artifacts.removeSelected(sessionId, [row.id], {
        ...options, checkReferences: protection.check,
      })))
    } catch (error) {
      // A storage/durability failure can follow an unlink. Re-observe only the
      // exact validated object; never turn an executed removal into a zero count.
      if (!options.preflight) {
        try {
          const remaining = await artifacts.files(sessionId, { id: row.id })
          if (remaining.length === 0 || remaining[0].status === 'missing') {
            result.removed++
            result.bytes += row.bytes
          }
        } catch { /* Unknown counts remain unclaimed. */ }
      }
      result.retained++
      result.failed.push({ id: row.id, reason: String(error?.message ?? error) })
    }
  }
  if (copies !== undefined && selected !== undefined) {
    const registered = new Set(rows.map(row => row.id))
    for (const entry of copies.flatMap(copy => copy.artifactFiles?.entries ?? [])) {
      if (!selected.includes(entry.id) || registered.has(entry.id)) continue
      registered.add(entry.id)
      try {
        const path = join(paths.home, 'session-artifacts', 'objects', sessionId, `${entry.id}-${entry.name}`)
        const parentExists = await assertDirectoryPath(paths.home, dirname(path), true)
        if (parentExists && await entryInfo(path) !== undefined) throw conflict('A selected artifact still exists without its registered ownership; the original was retained')
        result.missing = (result.missing ?? 0) + 1
      } catch (error) {
        result.retained++
        result.failed.push({ id: entry.id, reason: String(error?.message ?? error) })
      }
    }
  }
  return result
}

// Cordis returns fresh use-site proxies; an own Symbol identifies the backend
// across those views without confusing a provider replacement with a reload here.
const ATTACHMENT_CORPUS_OWNER = Symbol.for('dsh-session-backup.attachment-corpus-owner.v1')
function corpusOwner(service) {
  if (service == null) return undefined
  if (!Object.hasOwn(service, ATTACHMENT_CORPUS_OWNER)) {
    Object.defineProperty(service, ATTACHMENT_CORPUS_OWNER, { value: {}, configurable: false })
  }
  return service[ATTACHMENT_CORPUS_OWNER]
}

/** Flush every loaded Session, then refuse changed providers, membership or seq. */
async function prepareAttachmentLiveCheck(ctx, paths, guard) {
  const sessions = ctx?.get?.('sessions')
  const persistence = ctx?.get?.('sessionPersistence')
  const root = persistence?.config?.root
  const expected = paths.sessionsRoot ?? sessionsRoot(paths.home ?? dshHome())
  if (typeof root !== 'string' || resolve(root) !== resolve(expected)
      || typeof sessions?.list !== 'function' || typeof sessions.flush !== 'function') {
    throw conflict('The complete local Session corpus cannot be verified; uploaded files were retained')
  }
  const sessionOwner = corpusOwner(sessions)
  const persistenceOwner = corpusOwner(persistence)
  const live = sessions.list()
  if (!Array.isArray(live) || live.some(session => !Number.isSafeInteger(session?.seq))) {
    throw conflict('Live Session membership cannot be verified; uploaded files were retained')
  }
  const versions = live.map(session => session.seq)
  for (const session of live) {
    if (await sessions.flush(session) !== true) throw conflict('Live Session durability could not be verified; uploaded files were retained')
  }
  const check = () => {
    const currentSessions = ctx?.get?.('sessions')
    const currentPersistence = ctx?.get?.('sessionPersistence')
    if (observeAttachmentUse(ctx, paths.home ?? dshHome()) !== guard
        || corpusOwner(currentSessions) !== sessionOwner || corpusOwner(currentPersistence) !== persistenceOwner
        || typeof currentPersistence?.config?.root !== 'string' || resolve(currentPersistence.config.root) !== resolve(expected)) {
      throw conflict('Attachment or Session storage changed during cleanup; uploaded files were retained')
    }
    const current = currentSessions.list()
    if (!Array.isArray(current) || current.length !== live.length
        || current.some((session, index) => session !== live[index] || session.seq !== versions[index])) {
      throw conflict('Live Sessions changed during attachment cleanup; retry when idle')
    }
  }
  check()
  return check
}

/**
 * Tell the GUI's session list the row is gone (it listens for this one, so the
 * row disappears without a full refresh — the kernel emits it on the same
 * removal). Never throws: a listener failure must not turn a completed delete
 * into an error the user retries.
 */
function emitRemoved(ctx, sessionId) {
  try {
    ctx.emit?.('api-session/removed', sessionId)
  } catch (error) {
    ctx.logger?.warn?.(`session-backup: removed-event for '${sessionId}' failed: ${String(error)}`)
  }
}

/** Resolve every root this cascade touches from the current home. */
function deletePaths() {
  const home = dshHome()
  return { home, sessionsRoot: sessionsRoot(home), storagesRoot: join(home, 'storages') }
}

/** Manual deletion is a frozen, expiring two-step intent, independent of automatic settings. */
function createCleanupRemovalService(stores, inventory, guardOf, { now = Date.now } = {}, prepareLive) {
  const plans = new Map()
  const lifetime = 5 * 60_000
  const maximum = 10_000
  const keyOf = item => JSON.stringify([item.sessionId, item.source, item.id])
  const fingerprint = file => JSON.stringify([file.sha256 ?? null, file.bytes, [...(file.paths ?? [])].sort()])
  const prune = () => {
    for (const [token, plan] of plans) if (plan.expiresAt <= now()) plans.delete(token)
    while (plans.size >= 32) plans.delete(plans.keys().next().value)
  }
  const refOf = item => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)
      || !Object.hasOwn(stores, item.source) || typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 512) {
      throw badRequest('Each selected file requires a registered source, sessionId and id')
    }
    return { sessionId: assertSessionId(item.sessionId), source: item.source, id: item.id }
  }
  const previewRemoval = async request => {
    if (request === null || typeof request !== 'object' || Array.isArray(request)
      || !['all', 'selected'].includes(request.scope)) throw badRequest('Choose selected files or all registered files')
    prune()
    let refs
    let groups
    if (request.scope === 'selected') {
      if (!Array.isArray(request.items) || request.items.length === 0 || request.items.length > maximum) {
        throw badRequest(`Select between 1 and ${maximum} registered files`)
      }
      refs = [...new Map(request.items.map(refOf).map(ref => [keyOf(ref), ref])).values()]
    } else {
      if (request.items !== undefined) throw badRequest('An all-files preview cannot include a separate selection')
      const snapshot = await inventory()
      const errors = snapshot.errors
      if (errors.length > 0) throw failure('session-backup/incomplete-inventory', 'Some file ledgers could not be read; all-files deletion cannot be confirmed', 409, errors)
      groups = snapshot.groups
    }
    const files = []
    const readGroup = async (sessionId, source, selected) => {
      const store = stores[source]
      if (typeof store.removeSelected !== 'function') throw conflict('The file-removal implementation is not available; reload the plugin')
      const rows = await store.files(sessionId, source === 'attachments' ? { guard: guardOf(), assessReferences: true } : {})
      const wanted = selected === undefined ? undefined : new Set(selected.map(ref => ref.id))
      const found = new Set()
      for (const row of rows) {
        if (wanted !== undefined && !wanted.has(row.id)) continue
        if (row.readOnly === true) {
          if (wanted !== undefined) throw conflict(row.reason ?? 'This file has no removable source backed by verified contents')
          continue
        }
        files.push({ ...row, source, sessionId })
        found.add(row.id)
        if (files.length > maximum) throw badRequest(`More than ${maximum} files require smaller deletion selections`)
      }
      if (wanted !== undefined && found.size !== wanted.size) throw conflict('A selected file is no longer registered; refresh the list before confirming')
    }
    if (refs !== undefined) {
      const grouped = new Map()
      for (const ref of refs) {
        const key = JSON.stringify([ref.sessionId, ref.source])
        if (!grouped.has(key)) grouped.set(key, [])
        grouped.get(key).push(ref)
      }
      for (const selected of grouped.values()) await readGroup(selected[0].sessionId, selected[0].source, selected)
    } else {
      for (const group of groups) {
        for (const source of Object.keys(stores)) if (group[source] > 0) await readGroup(group.sessionId, source)
      }
    }
    if (files.length === 0) throw conflict('No removable files are currently available; protected or unverified files were excluded from this preview')
    const plan = {
      token: randomUUID(), scope: request.scope, count: files.length,
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      expiresAt: now() + lifetime, files,
    }
    // Keep private membership and paths: neither a UI nor an in-process caller
    // can broaden the approved snapshot by mutating its returned object.
    plans.set(plan.token, structuredClone(plan))
    return plan
  }
  const remove = async request => {
    if (request === null || typeof request !== 'object' || Array.isArray(request)
      || typeof request.token !== 'string' || request.confirmed !== true
      || Object.keys(request).some(key => !['token', 'confirmed'].includes(key))) {
      throw badRequest('A preview token and explicit second confirmation are required')
    }
    const plan = plans.get(request.token)
    if (!plan || plan.expiresAt <= now()) {
      plans.delete(request.token)
      throw conflict('This deletion confirmation has expired or was already used; check the file list again')
    }
    // Consume before awaiting any IO, so double clicks/replays cannot execute
    // the same intent twice. Later registrations are never appended to it.
    plans.delete(request.token)
    const grouped = new Map()
    for (const file of plan.files) {
      const key = JSON.stringify([file.sessionId, file.source])
      if (!grouped.has(key)) grouped.set(key, [])
      grouped.get(key).push(file)
    }
    const result = { removed: 0, bytes: 0, retained: 0, failed: [], results: [] }
    for (const selected of grouped.values()) {
      const { sessionId, source } = selected[0]
      let unprocessed = selected
      try {
        const current = await stores[source].files(sessionId)
        const safe = []
        for (const planned of selected) {
          const row = current.find(file => file.id === planned.id)
          if (!row || fingerprint(row) !== fingerprint(planned)) {
            result.retained++
            result.failed.push({ sessionId, source, id: planned.id, reason: 'The registered file changed or was removed after the preview; check it again' })
          } else safe.push(planned.id)
        }
        if (safe.length === 0) continue
        unprocessed = selected.filter(file => safe.includes(file.id))
        const guard = source === 'attachments' ? guardOf() : undefined
        const removed = await stores[source].removeSelected(sessionId, safe, source === 'attachments'
          ? { guard, prepareLive: () => prepareLive(guard) } : {})
        result.removed += removed.removed ?? 0
        result.bytes += removed.bytes ?? 0
        result.retained += removed.retained ?? 0
        result.failed.push(...(removed.failed ?? []).map(issue => ({ ...issue, sessionId, source })))
        if (removed.retainedDetails?.length > 0) {
          result.retainedDetails ??= []
          result.retainedDetails.push(...removed.retainedDetails.map(item => ({ ...item, ownerSessionId: sessionId, source })))
        }
        result.results.push({ ...removed, sessionId, source })
      } catch (error) {
        result.retained += unprocessed.length
        result.failed.push(...unprocessed.map(file => ({ sessionId, source, id: file.id, reason: String(error?.message ?? error) })))
      }
    }
    return result
  }
  return { previewRemoval, remove }
}

/** Inventory, desktop gestures, and confirmed removal share Host-owned membership checks. */
export function createCleanupFileService(ctx, paths, artifacts, uploads, guardOf = () => undefined, timing = {}) {
  const delivered = new DeliveredFileStore(ctx, paths, { listBackups })
  const backedRows = async (sessionId, kind, options = {}) => {
    const base = kind === 'delivered' ? await delivered.files(sessionId, options) : await artifacts.files(sessionId, options)
    const rows = new Map(base.map(row => [row.id, row]))
    const overlaid = new Set()
    for (const backup of await fileBackups(paths, sessionId, { allowLegacy: true })) {
      if (kind === 'delivered') {
        if (backup.generatedFiles === undefined) continue
        const described = await describeGeneratedFiles(backup.path, backup.generatedFiles, { home: paths.home })
        for (const skipped of backup.generatedFiles.skipped ?? []) {
          const row = [...rows.values()].find(item => item.paths.includes(skipped.path))
          if (row !== undefined && !overlaid.has(row.id)) rows.set(row.id, { ...row, readOnly: true, reason: skipped.reason })
        }
        for (const row of described) if (!overlaid.has(row.id) && (options.id === undefined || options.id === row.id)) {
          rows.set(row.id, row)
          overlaid.add(row.id)
        }
      } else {
        if (backup.artifactFiles === undefined) continue
        await artifacts.validateBackup(sessionId, backup.path, backup.artifactFiles)
        for (const entry of backup.artifactFiles.entries) {
          if (overlaid.has(entry.id) || (options.id !== undefined && options.id !== entry.id)) continue
          const existing = rows.get(entry.id)
          const payload = join(backup.path, entry.payload)
          rows.set(entry.id, existing === undefined
            ? { id: entry.id, name: entry.name, kind: 'artifact', bytes: entry.bytes, sha256: entry.sha256,
              paths: [payload], available: true, status: 'backup-only', readOnly: true,
              reason: 'The live copy was cleaned; restore the session to recover it, or delete its backup to remove the held copy' }
            : { ...existing, paths: existing.available ? [...existing.paths, payload] : [payload],
              available: true, status: existing.available ? 'backed-up' : existing.status,
              readOnly: !existing.available, backupPath: payload })
          overlaid.add(entry.id)
        }
      }
    }
    return [...rows.values()]
  }
  const backedInventory = async (base, kind, options = {}) => {
    const ids = new Set((await base.inventory(options)).map(row => row.sessionId))
    for (const row of await listBackups(paths.backupRoot ?? backupRoot(paths.home ?? dshHome()))) ids.add(row.sessionId)
    const result = []
    for (const sessionId of ids) {
      try {
        const rows = await backedRows(sessionId, kind, options)
        if (rows.length > 0) result.push({ sessionId, count: rows.length, bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
          removable: rows.filter(row => row.readOnly !== true).length,
          fingerprint: cleanupRowsFingerprint(rows, kind) })
      } catch (error) { options.onError?.({ sessionId, reason: String(error?.message ?? error) }) }
    }
    return result
  }
  const lock = (sessionId, operation) => withBackupGroup(
    resolve(paths.backupRoot ?? backupRoot(paths.home ?? dshHome()), sessionId), operation)
  const stores = {
    artifacts: {
      inventory: options => backedInventory(artifacts, 'artifacts', options),
      files: (sessionId, options) => backedRows(sessionId, 'artifacts', options),
      removeSelected: (sessionId, ids) => lock(sessionId, () => withAttachmentReferences(paths.home ?? dshHome(),
        () => removeBackedArtifacts(ctx, sessionId, paths, artifacts, ids, undefined, { trashItem: paths.trashItem }))),
    },
    attachments: {
      // Declared totals never advertise upload copies as removable: only the
      // assessed files() rows decide that, once references, use protection and
      // object contents have been verified for the requested session.
      inventory: async options => (await uploads.inventory({ ...options, includeBackups: true, includeFingerprint: true, guard: guardOf() }))
        .map(row => ({ ...row, removable: 0 })),
      files: (sessionId, options) => uploads.files(sessionId, { ...options, includeBackups: true }),
      removeSelected: (sessionId, ids, options) => lock(sessionId, async () => {
        const result = await uploads.removeSelected(sessionId, ids, { ...options, includeBackups: true })
        const previews = await cleanupPreviewCopies(paths, { sessionId, attachmentIds: ids })
        return { ...result, ...(previews === undefined ? {} : { previews }) }
      }),
    },
    delivered: {
      inventory: options => backedInventory(delivered, 'delivered', options),
      files: (sessionId, options) => backedRows(sessionId, 'delivered', options),
      removeSelected: (sessionId, ids) => lock(sessionId, () => withAttachmentReferences(paths.home ?? dshHome(),
        () => cleanupDeliveredSources(ctx, sessionId, paths, ids, undefined, { trashItem: paths.trashItem }))),
    },
  }
  const desktop = () => fileDesktop(ctx)
  const inventory = async () => {
    const groups = new Map()
    const fingerprints = new Map()
    const errors = []
    for (const [source, store] of Object.entries(stores)) {
      let rows = []
      try { rows = await store.inventory({ onError: issue => errors.push({ source, ...issue }) }) }
      catch (error) { errors.push({ source, reason: String(error?.message ?? error) }) }
      for (const row of rows) {
        if (row.count === 0) continue
        const group = groups.get(row.sessionId) ?? { sessionId: row.sessionId, count: 0, bytes: 0, artifacts: 0, attachments: 0, delivered: 0, removable: 0 }
        group.removable += row.removable ?? row.count
        group.count += row.count
        group.bytes += row.bytes
        group[source] += row.count
        groups.set(row.sessionId, group)
        const bySource = fingerprints.get(row.sessionId) ?? {}
        bySource[source] = typeof row.fingerprint === 'string' ? row.fingerprint : null
        fingerprints.set(row.sessionId, bySource)
      }
    }
    for (const group of groups.values()) {
      const errorsForSession = errors.filter(issue => issue.sessionId === group.sessionId)
      group.fingerprint = errorsForSession.length > 0 || errors.some(issue => issue.sessionId === undefined)
        ? null : cleanupGroupFingerprint(fingerprints.get(group.sessionId) ?? {})
      group.title = await readSessionTitle(ctx, group.sessionId)
      if (group.title === undefined) {
        // Only read metadata under this exact backup group, never scan the workspace.
        try {
          const root = resolve(paths.backupRoot)
          const directory = join(root, group.sessionId)
          await assertDirectoryPath(root, directory)
          const entries = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory()).sort((a, b) => b.name.localeCompare(a.name))
          for (const entry of entries) {
            const path = join(directory, entry.name)
            await assertDirectoryPath(root, path)
            const manifest = await readManifest(path)
            if (typeof manifest?.title === 'string' && manifest.title.trim() !== '') { group.title = manifest.title; break }
          }
        } catch { /* A deleted session without a backup remains identifiable by ID. */ }
      }
    }
    return { groups: [...groups.values()], errors, desktop: desktop() }
  }
  const files = async sessionId => {
    assertSessionId(sessionId)
    const items = []
    const errors = []
    const fingerprints = {}
    const attachmentFingerprint = async () => {
      try { return await uploads.fingerprint?.(sessionId, { includeBackups: true, guard: guardOf() }) ?? null }
      catch { return null }
    }
    for (const [source, store] of Object.entries(stores)) {
      try {
        const before = source === 'attachments' ? await attachmentFingerprint() : null
        const rows = await store.files(sessionId, source === 'attachments'
          ? { guard: guardOf(), assessReferences: true }
          : source === 'delivered' ? { onError: issue => errors.push({ source, ...issue }) } : {})
        if (source === 'attachments' && rows.length > 0) {
          const after = await attachmentFingerprint()
          fingerprints[source] = typeof before === 'string' && before === after
            && !rows.some(row => row.status === 'unverified' || row.status === 'unsafe') ? after : null
        } else fingerprints[source] = cleanupRowsFingerprint(rows, source)
        items.push(...rows.map(row => ({ ...row, source })))
      } catch (error) { errors.push({ source, reason: String(error?.message ?? error) }) }
    }
    return { sessionId, files: items, errors, fingerprint: errors.length > 0 ? null : cleanupGroupFingerprint(fingerprints) }
  }
  const act = async (request, signal) => {
    if (request === null || typeof request !== 'object' || Array.isArray(request)) throw badRequest('A file action is required')
    const { sessionId, source, id, path, action } = request
    assertSessionId(sessionId)
    if (!Object.hasOwn(stores, source) || typeof id !== 'string' || typeof path !== 'string'
      || !['reveal', 'open'].includes(action) || Object.hasOwn(request, 'application')) {
      throw badRequest('Invalid registered file action')
    }
    // Re-read the ledger and verify only the selected object on every gesture.
    // Caller-supplied paths never become targets without exact membership.
    const rows = await stores[source].files(sessionId, { id })
    const file = rows.find(row => row.id === id)
    if (!file?.available || !file.paths.includes(path)) throw conflict('The registered file is missing, changed, or no longer available; refresh the file list')
    const openFile = fileDesktopOpener(ctx)
    const target = desktop()
    if (!target.available || !openFile) throw conflict('Opening files is not available on this Host; copy the path instead')
    return await openFile({ path, ...(action === 'reveal' ? { action } : {}) }, signal)
  }
  return { inventory, files, act, ...createCleanupRemovalService(stores, inventory, guardOf, timing,
    guard => prepareAttachmentLiveCheck(ctx, paths, guard)) }
}

/** Reconcile receipts against current files. No destructive work runs on startup. */
function createOperationService(ctx, paths, operations, active) {
  const present = record => {
    // Expose only the historical location evidence, not the full internal ledger.
    // A recorded move does not establish that Trash still holds the object now.
    const validPath = path => typeof path === 'string' && !path.includes('\0') && isAbsolute(path) && resolve(path) === path
    const result = record.result
    const evidence = record.evidence
    const details = record.error?.details
    const locationDetails = details && ['path', 'trashed', 'trashPath', 'backupRetained'].some(key => Object.hasOwn(details, key)) ? details : null
    const receipts = [result, locationDetails].filter(value => value != null)
    // A valid checkpoint cannot override contradictory result/error evidence.
    // Older completed results need not carry operationId; check it when present.
    const conflicting = (details?.operationId !== undefined && details.operationId !== record.id)
      || receipts.some(value => typeof value !== 'object' || Array.isArray(value) || value.path !== record.path
        || (value.operationId !== undefined && value.operationId !== record.id)
        || value.backupRetained === true
        || (value.trashed !== undefined && value.trashed !== true)
        || (value.trashPath !== undefined && value.trashed !== true))
      || (evidence?.backupPath !== undefined && evidence.backupPath !== record.path)
      || (evidence?.backupTrashed !== undefined && evidence.backupTrashed !== true)
      || evidence?.backupRetained === true || evidence?.backupRemoved === false
    const candidates = [
      ...receipts.filter(value => value.trashed === true),
      ...(evidence?.backupTrashed === true ? [evidence] : []),
    ]
    const trashPaths = new Set(candidates.map(value => value.trashPath))
    const receipt = record.kind === 'remove' && validPath(record.path) && !conflicting
      && candidates.length > 0 && candidates.every(value => validPath(value.trashPath)) && trashPaths.size === 1
      ? { path: record.path, trashed: true, trashPath: candidates[0].trashPath } : undefined
    return { operationId: record.id, kind: record.kind, sessionId: record.sessionId ?? evidence?.sessionId,
      path: record.path, request: record.request, authorization: record.authorization, status: record.status, stage: record.stage, createdAt: record.createdAt, updatedAt: record.updatedAt,
      ...(receipt === undefined ? {} : { receipt }),
      ...(result?.recordingWarning === undefined ? {} : { recordingWarning: result.recordingWarning }),
      ...(record.error === undefined ? {} : { error: record.error }) }
  }
  const get = async id => {
    const record = await operations.get(id)
    if (record === null) throw notFound('Operation record not found')
    return record
  }
  const sameIdentity = (a, b) => a !== null && b != null && a.dev === b.dev && a.ino === b.ino
  const assessmentOf = async record => {
    const answer = (status, summary, flags = {}) => ({ status, summary, canRetryCaches: false, canRetryAttachment: false, canRecoverBackup: false, ...flags })
    if (active.has(record.id)) return answer('running', 'This operation is still running; wait before checking again.')
    const evidence = record.evidence ?? {}
    const sessionId = record.sessionId ?? evidence.sessionId
    if (record.kind === 'delete' || record.kind === 'remove') {
      const reachedRemoval = record.kind === 'delete'
        ? evidence.logRemoved === true || record.history.some(item => item.stage === 'delete-removing-log')
          || (record.status === 'completed' && record.result?.deleted === true)
        : evidence.backupRemoved === true || record.history.some(item => item.stage === 'remove-backup-starting')
      if (!reachedRemoval) return answer('confirmation-required', 'The operation did not establish removal. Inspect the current item and confirm a new request.')
      if (record.kind === 'remove') {
        const target = assertInside(paths.backupRoot, record.path, 'backup path')
        if (relative(paths.backupRoot, target).split(sep).length !== 2) throw badRequest('Invalid recorded backup path')
        if (await pathExists(target)) return answer('confirmation-required', 'A backup currently exists at this path; confirm a new request.')
        const historicalTrashReceipt = present(record).receipt?.trashed === true
        const hasTrashEvidence = evidence.removalMode === 'trash' || evidence.backupTrashed !== undefined || evidence.trashPath !== undefined
          || [record.result, record.error?.details].some(value => value?.trashed !== undefined || value?.trashPath !== undefined || value?.backupRetained === true)
        if (hasTrashEvidence && !historicalTrashReceipt) {
          return answer('unverified', 'The Trash move was interrupted or unconfirmed. Inspect system Trash; no file deletion will be retried automatically.')
        }
        try { await assertDeletedSession(ctx, assertSessionId(sessionId), paths) }
        catch (error) {
          if (error?.details?.cleanupSkipped?.code === 'session-exists') return answer('completed', 'The backup was removed; the live session remains unchanged.')
          return answer('unverified', String(error?.message ?? error))
        }
      } else {
        try { await assertDeletedSession(ctx, assertSessionId(sessionId), paths) }
        catch (error) {
          return answer(error?.details?.cleanupSkipped?.code === 'session-exists' ? 'session-present' : 'unverified', String(error?.message ?? error))
        }
      }
      const warnings = record.result?.warnings ?? []
      const retryNeeded = record.status !== 'completed' || warnings.length > 0
      const lastRetry = record.annotations?.findLast(item => item.evidence?.kind === 'cache-retry')
      const retryComplete = lastRetry?.evidence?.warnings?.length === 0
      return answer(retryNeeded && !retryComplete ? 'cleanup-pending' : 'completed',
        retryNeeded && !retryComplete ? 'The original session is absent. Only derived cache and workspace cleanup may be retried; file deletion requires a new preview.'
          : 'The session is absent and the operation receipt is complete. Backups may intentionally protect cached data.',
        { canRetryCaches: retryNeeded && !retryComplete })
    }
    if (record.kind === 'restore') {
      const expected = evidence.restoreTarget
      if (!expected) return answer('confirmation-required', 'Restoration did not establish a complete session. Review the retained backup before confirming a new restore.')
      const target = assertInside(paths.sessionsRoot, expected.path, 'restored session path')
      if (basename(target) !== sessionId) throw badRequest('Invalid recorded restored session path')
      await assertStoreDirectory(paths.home, paths.sessionsRoot)
      await assertDirectoryPath(paths.sessionsRoot, target, true)
      if (!sameIdentity(await fileIdentity(target), expected)) return answer('target-changed', 'The restored session directory is missing or has changed; the old operation cannot modify it.')
      const completeLog = record.history.some(item => item.stage === 'restore-log-complete')
      if (!completeLog) return answer('partial-restore', 'A partial restored session exists. The retained backup must be reviewed; files will not be overwritten or rolled back automatically.')
      const attachment = evidence.attachment
      const retried = record.annotations?.findLast(item => item.evidence?.kind === 'attachment-retry')?.evidence?.attachment
      const placement = (retried ?? attachment)?.placement
      const needsAttachment = placement === undefined || placement === 'unknown'
      return answer(needsAttachment ? 'attachment-pending' : 'completed', needsAttachment
        ? 'The session files were restored. Workspace registration may be retried without copying or deleting files.'
        : 'The restored session directory still matches the receipt.', { canRetryAttachment: needsAttachment })
    }
    if (record.kind === 'create') {
      const destination = evidence.backupPath ?? evidence.destination
      if (!destination) return answer('confirmation-required', 'Backup creation did not publish a verified copy. Confirm a new backup request.')
      const target = assertInside(paths.backupRoot, destination, 'backup destination')
      if (relative(paths.backupRoot, target).split(sep).length !== 2) throw badRequest('Invalid recorded backup destination')
      await assertStoreDirectory(paths.home, paths.backupRoot, true)
      await assertDirectoryPath(paths.backupRoot, target, true)
      const current = await fileIdentity(target)
      if (record.annotations?.some(item => item.evidence?.kind === 'backup-recovery')
          && sameIdentity(current, evidence.previousTarget)) return answer('completed', 'The previous backup was returned to its original location.')
      if (sameIdentity(current, evidence.previousTarget)) return answer('backup-restored', 'Backup replacement failed safely; the previous copy is still present and no new copy was published.')
      if (sameIdentity(current, evidence.backupTarget ?? evidence.preparedTarget)) return answer('completed', 'The published backup directory matches its receipt. Use Verify backup to inspect its contents.')
      if (current !== null) return answer('target-changed', 'A different backup exists at the destination. No recorded path will be overwritten.')
      if (evidence.previous && evidence.previousTarget) {
        const pending = join(paths.backupRoot, '.pending')
        const previous = assertInside(pending, evidence.previous, 'previous backup')
        if (basename(previous) !== 'previous') throw badRequest('Invalid recorded previous backup path')
        await assertDirectoryPath(pending, previous, true)
        if (sameIdentity(await fileIdentity(previous), evidence.previousTarget)) return answer('backup-recovery-pending',
          'Backup replacement was interrupted. The previous copy can be returned to its empty original location.', { canRecoverBackup: true })
      }
      return answer('confirmation-required', 'No published backup matches this operation. Retained staging files require review before a new request.')
    }
    return answer('unverified', 'This operation kind has no automatic reconciliation.')
  }
  const check = async id => {
    const record = await get(id)
    let assessment
    try { assessment = await assessmentOf(record) }
    catch (error) { assessment = { status: 'unverified', summary: String(error?.message ?? error), canRetryCaches: false, canRetryAttachment: false, canRecoverBackup: false } }
    return { operation: present(record), assessment }
  }
  const retry = async id => {
    const initial = await get(id)
    const sessionId = assertSessionId(initial.sessionId ?? initial.evidence?.sessionId)
    return withBackupGroup(resolve(paths.backupRoot, sessionId), async () => {
      const record = await get(id)
      const assessment = await assessmentOf(record)
      if (assessment.canRetryCaches) {
        await assertDeletedSession(ctx, sessionId, paths)
        const warnings = await cascadeCaches(ctx, sessionId, paths)
        emitRemoved(ctx, sessionId)
        await operations.annotate(id, { kind: 'cache-retry', warnings })
      } else if (assessment.canRetryAttachment) {
        const attachment = await reattachRestoredSession(ctx.get('workspaceRegistry'), sessionId)
        await operations.annotate(id, { kind: 'attachment-retry', attachment })
      } else if (assessment.canRecoverBackup) {
        const { previous, destination, previousTarget } = record.evidence
        // assessmentOf checked the controlled paths and both identities under
        // this same per-session lock; the destination must remain empty.
        if (await pathExists(destination) || !sameIdentity(await fileIdentity(previous), previousTarget)) throw conflict('The backup recovery target changed; check its state again')
        await rename(previous, destination)
        try { await operations.annotate(id, { kind: 'backup-recovery', destination }) }
        catch (error) { ctx.logger?.warn?.(`session-backup: previous backup recovered but its receipt could not be saved: ${String(error)}`) }
      } else throw conflict('No safe remaining step is available; check the operation and confirm a new request if needed')
      return await check(id)
    })
  }
  return { present, check, retry, assessmentOf, list: async options => {
    const result = await operations.list(options)
    return { ...result, operations: result.operations.map(present) }
  } }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function httpOperationError(error) {
  const summary = serializeOperationError(error)
  return { code: summary.code ?? 'session-backup/internal', message: summary.message,
    ...Object.fromEntries(['details', 'path', 'errors', 'errorsTruncated', 'cause', 'truncated']
      .filter(key => summary[key] !== undefined).map(key => [key, summary[key]])) }
}

async function readJson(request) {
  try {
    return await request.json()
  } catch {
    throw badRequest('request body must be a JSON object')
  }
}

function connectionOf(ctx) {
  return Reflect.get(ctx, 'connection')
}

/** Wrap one route handler so every failure answers with a JSON error body. */
function route(ctx, handler) {
  return async (request) => {
    try {
      const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : await readJson(request)
      return json(await handler(request, body))
    } catch (error) {
      const summary = serializeOperationError(error)
      const status = Number.isInteger(summary.status) && summary.status >= 400 && summary.status <= 599 ? summary.status : 500
      if (status >= 500) ctx.logger.error(`session-backup: route ${request.url} failed: ${summary.name}: ${summary.message}`)
      return json({ error: httpOperationError(error) }, status)
    }
  }
}

/**
 * Register backup, cleanup, and read-only file-inventory routes on the Host connection.
 * @param ctx - Host context carrying the connection service.
 * @param config - `{ home }` override; defaults to `$DSH_HOME`.
 */
export function apply(ctx, rawConfig = {}, dependencies = {}) {
  const validation = Config['~standard'].validate(rawConfig)
  if (validation.issues) throw badRequest(validation.issues[0].message)
  const config = validation.value
  const home = resolve(config.home ?? dshHome())
  const trashUser = dependencies.trashItem ?? (dependencies.trashBackup === undefined ? trashUserItem : undefined)
  const paths = {
    home,
    ...(dependencies.trashBackup === undefined ? {} : { trashBackup: dependencies.trashBackup }),
    ...(trashUser === undefined ? {} : { trashItem: trashUser }),
    sessionsRoot: sessionsRoot(home),
    backupRoot: backupRoot(home),
    storagesRoot: join(home, 'storages'),
  }
  const artifacts = new SessionArtifactStore(home)
  const uploads = new AttachmentCleanupStore(home, paths)
  const operations = new OperationStore(home)
  const activeOperations = new Set()
  const operationService = createOperationService(ctx, paths, operations, activeOperations)
  const tracked = async (kind, body, request, work) => {
    const operationId = body?.operationId ?? `op-${randomUUID()}`
    const spec = { operationId, kind, request }
    if (typeof request.sessionId === 'string') spec.sessionId = request.sessionId
    if (typeof request.path === 'string') {
      const target = assertInside(paths.backupRoot, request.path, 'backup path')
      if (relative(paths.backupRoot, target).split(sep).length !== 2) throw badRequest('path must name one backup entry')
      spec.path = target
      spec.sessionId = assertSessionId(basename(dirname(target)))
    }
    const prior = await operations.get(operationId)
    if (prior?.status === 'completed' && prior.kind === 'delete') {
      try { await assertDeletedSession(ctx, prior.sessionId, paths) }
      catch { throw conflict('The session exists again or cannot be verified; a completed operation cannot delete another instance', { operationId }) }
    }
    if (prior?.status === 'completed' && prior.kind === 'remove' && await pathExists(prior.path)) {
      throw conflict('A backup exists again at this path; confirm a new request', { operationId })
    }
    activeOperations.add(operationId)
    try {
      const result = await operations.run(spec, async operation => {
        const operationWarnings = []
        const value = await work({ operation, operationWarnings, logger: ctx.logger })
        return operationWarnings.length === 0 ? value : { ...value, recordingWarning: operationWarnings.join('; ') }
      })
      return { ...result.value, operationId: result.operationId, ...(result.recordingWarning === undefined ? {} : { recordingWarning: result.recordingWarning }) }
    } finally { activeOperations.delete(operationId) }
  }
  let attachmentGuard
  const observeUploads = () => { attachmentGuard = observeAttachmentUse(ctx, home) }
  // Observe even while cleanup is off, so enabling the setting cannot lose
  // staged receipts. Optional injection also handles a backend mounted later.
  if (typeof ctx.inject === 'function') ctx.inject(['attachments', 'webServer'], observeUploads)
  observeUploads()
  // Record successful native creates while the tool result can still carry
  // provenance; pre-existing workspace folders never acquire ownership here.
  observeGeneratedWrites(ctx, { home })
  // Producers opt into ownership by allocating files through this service. It
  // accepts bytes, never a path to an existing file; cleanup stays Host-owned.
  if (typeof ctx.provide === 'function') ctx.provide('sessionArtifacts', {
    save: async (sessionId, filename, data) => {
      assertSessionId(sessionId)
      if (deleting.has(sessionId)) throw conflict('The session is being deleted')
      return withBackupGroup(resolve(paths.backupRoot, sessionId), async () => {
        if (deleting.has(sessionId)) throw conflict('The session is being deleted')
        const persistence = ctx.get('sessionPersistence')
        if (typeof persistence?.stat !== 'function' || await persistence.stat(sessionId) == null) {
          throw notFoundError(sessionId)
        }
        return artifacts.save(sessionId, filename, data)
      })
    },
  })
  const sessionTrash = createSessionTrashService(ctx, { ...paths, attachmentGuard: () => attachmentGuard }, dependencies.sessionTrash)
  ctx.effect(() => {
    const sweep = () => { void sessionTrash.sweep().catch(error => ctx.logger?.warn?.('session-backup: ' + String(error))) }
    const startup = setTimeout(sweep, 0)
    const timer = setInterval(sweep, 15 * 60_000)
    startup.unref?.()
    timer.unref?.()
    return () => { clearTimeout(startup); clearInterval(timer) }
  }, 'session-backup: session trash retention')
  const fileService = createCleanupFileService(ctx, paths, artifacts, uploads, () => attachmentGuard)
  const openBackupFile = createBackupFileOpener(ctx, paths, artifacts)
  if (typeof ctx.provide === 'function') ctx.provide('sessionBackupFiles', fileService)
  const fetch = connectionOf(ctx).fetch
  ctx.effect(() => {
    const registered = [
      ...[
        ['trash-delete-preview', 'POST', async (_request, body) => sessionTrash.preview(body)],
        ['trash-delete', 'POST', async (_request, body) => sessionTrash.execute(body?.token, body?.confirmedChangedIds, body?.confirmedMissingVersion, body?.confirmedGroupVersion, body?.confirmedSharedVersion)],
        ['trash-group', 'POST', async (_request, body) => sessionTrash.group(body)],
        ['trash-files', 'POST', async (_request, body) => ({ ...await sessionTrash.files(body), desktop: fileDesktop(ctx) })],
        ['trash-file-reveal', 'POST', async (request, body) => sessionTrash.reveal(body, request.signal)],
        ['trash-list', 'GET', async () => sessionTrash.list()],
        ['trash-interrupted-reveal', 'POST', async (request, body) => sessionTrash.revealInterrupted(body, request.signal)],
        ['trash-restore', 'POST', async (_request, body) => sessionTrash.restore(body?.id)],
        ['trash-purge', 'POST', async (_request, body) => sessionTrash.purge(body?.id, body?.confirmed, body?.interruptedVersion)],
      ].map(([suffix, method, handler]) => fetch.register({
        path: API_PATH + '.' + suffix, methods: [method], requestBody: 'buffered', fetch: route(ctx, handler),
      })),
      fetch.register({
        path: `${API_PATH}.cleanup-inventory`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: route(ctx, async () => fileService.inventory()),
      }),
      fetch.register({
        path: `${API_PATH}.cleanup-files`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => fileService.files(body?.sessionId)),
      }),
      fetch.register({
        path: `${API_PATH}.cleanup-file-action`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (request, body) => fileService.act(body, request.signal)),
      }),
      fetch.register({
        path: `${API_PATH}.cleanup-remove-preview`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => ({ plan: await fileService.previewRemoval(body) })),
      }),
      fetch.register({
        path: `${API_PATH}.cleanup-remove`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => ({ result: await fileService.remove(body) })),
      }),
      fetch.register({
        path: `${API_PATH}.list`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: route(ctx, async () => ({ backups: await listBackups(paths.backupRoot) })),
      }),
      fetch.register({
        path: `${API_PATH}.operations`,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: route(ctx, async (request) => {
          const url = new URL(request.url)
          const rawLimit = url.searchParams.get('limit')
          const limit = rawLimit === null ? undefined : Number(rawLimit)
          return operationService.list({ cursor: url.searchParams.get('cursor') ?? undefined, limit })
        }),
      }),
      fetch.register({
        path: `${API_PATH}.operation-check`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => operationService.check(body?.operationId)),
      }),
      fetch.register({
        path: `${API_PATH}.operation-retry`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => operationService.retry(body?.operationId)),
      }),
      fetch.register({
        path: `${API_PATH}.contents`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => ({ contents: { ...await listBackupContents(assertRequestPath(body?.path), paths.backupRoot), desktop: fileDesktop(ctx) } })),
      }),
      fetch.register({
        path: `${API_PATH}.backup-file-action`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (request, body) => openBackupFile(body, request.signal)),
      }),
      fetch.register({
        path: `${API_PATH}.verify`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => ({ verification: await verifyBackup(assertRequestPath(body?.path), paths) })),
      }),
      fetch.register({
        path: `${API_PATH}.health`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async () => ({ health: await scanBackupLibrary(paths) })),
      }),
      fetch.register({
        path: `${API_PATH}.create`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => ({ backup: await tracked('create', body, {
          sessionId: assertSessionId(body?.sessionId), beforeDelete: body?.beforeDelete !== false,
        }, ({ operation, operationWarnings, logger }) => createBackup(ctx, body.sessionId, {
          ...paths, beforeDelete: body?.beforeDelete !== false, operation, operationWarnings, logger,
        })) })),
      }),
      fetch.register({
        path: `${API_PATH}.restore`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => {
          if (body?.keepBackup !== undefined && typeof body.keepBackup !== 'boolean') throw badRequest('keepBackup must be a boolean')
          if (body?.keepBackup === true) throw badRequest('Keeping a backup after restore is no longer supported')
          const path = assertRequestPath(body?.path)
          return { restored: await tracked('restore', body, { path }, ({ operation, operationWarnings, logger }) => restoreBackup(path, {
            ...paths, ctx, attachmentGuard, operation, operationWarnings, logger,
            trashBackup: paths.trashBackup ?? trashBackupDirectory,
            registry: ctx?.get?.('workspaceRegistry'),
          })) }
        }),
      }),
      fetch.register({
        path: `${API_PATH}.remove`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => ({ removed: await tracked('remove', body, {
          path: assertRequestPath(body?.path), deletionScope: body?.deletionScope ?? 'session',
          ...(body?.confirmShared === true ? { confirmShared: true } : {}),
        }, ({ operation, operationWarnings, logger }) => removeBackup(body.path, {
          ...paths, ctx, attachmentGuard, operation, operationWarnings, logger, deletionScope: body?.deletionScope,
          ...(body?.confirmShared === true ? { confirmShared: true } : {}),
        })) })),
      }),
      fetch.register({
        path: `${API_PATH}.remove-batch`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => removeBackupBatch(body?.items,
          { ...paths, ctx, attachmentGuard, confirmShared: body?.confirmShared === true }, tracked)),
      }),
      fetch.register({
        path: `${API_PATH}.delete`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: route(ctx, async (_request, body) => ({ deleted: await tracked('delete', body, {
          sessionId: assertSessionId(body?.sessionId), stopActivity: body?.stopActivity === true,
          deletionScope: sessionDeletionScope(body?.deletionScope),
        }, ({ operation, operationWarnings, logger }) => deleteSessionCascade(ctx, body.sessionId, {
          stopActivity: body?.stopActivity === true, deletionScope: body?.deletionScope,
          paths, operation, operationWarnings, logger,
        })) })),
      }),
    ]
    return () => {
      for (const dispose of registered) dispose?.()
    }
  }, 'session-backup: routes')
}
