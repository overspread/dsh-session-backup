/**
 * Back up explicitly presented, workspace-local deliverables without taking
 * ownership of uploads, linked files, or arbitrary paths from a Session log.
 */
import { constants, lstatSync, rmdirSync, unlinkSync } from 'node:fs'
import { access, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'
import * as zlib from 'node:zlib'

export const GENERATED_DIRECTORY = '.generated-files'
export const GENERATED_RESTORE_RECEIPT_FILE = '.session-backup-generated-restore.jsonl'

const LOG = /^session(?:\.v\d+)?\.jsonl(?:\.zstd)?$/
const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const MAX_LINE = 64 * 1024 * 1024
const MAX_LOGS = 10000
const MAX_NODES = 250000
const MAX_BYTES = BigInt(Number.MAX_SAFE_INTEGER)
const HASH = /^[a-f0-9]{64}$/u
const STAMP_KEYS = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'nlink']
const CREATED_FILE_KEYS = ['dev', 'ino', 'mode', 'nlink']
const DIR_KEYS = ['dev', 'ino', 'mode']
const PATH_KEYS = new Set(['path', 'filepath', 'localpath', 'sourcepath', 'originalpath', 'uploadpath', 'attachmentpath', 'hostpath'])
const fail = (reason, code = 'GENERATED_FILES_UNSAFE') => Object.assign(new Error(reason), { code, status: code.endsWith('_INVALID') ? 400 : 409 })
const text = value => typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f\u007f]/u.test(value)
const missing = error => error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
const hex = value => createHash('sha256').update(value).digest('hex')
const uid = () => typeof process.getuid === 'function' ? BigInt(process.getuid()) : undefined

function configuredHome(home) {
  const value = home ?? (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh'))
  if (!text(value) || !isAbsolute(value)) throw fail('DSH_HOME must be an absolute path')
  return resolve(value)
}

function isWithin(root, path) {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function strictlyWithin(root, path) {
  return path !== root && isWithin(root, path)
}

function absolutePath(value) {
  return text(value) && isAbsolute(value) && resolve(value) === value
}

function stampOf(info) {
  return Object.fromEntries(STAMP_KEYS.map(key => [key, String(info[key])]))
}

function sameStamp(info, stamp) {
  return STAMP_KEYS.every(key => String(info[key]) === stamp[key])
}

function directoryStamp(info) {
  return Object.fromEntries(DIR_KEYS.map(key => [key, String(info[key])]))
}

function sameDirectory(info, expected) {
  return DIR_KEYS.every(key => String(info[key]) === expected[key])
}

function sameDirectoryIdentity(info, expected) {
  return ['dev', 'ino', 'mode'].every(key => String(info[key]) === expected[key])
}

function validIdentityStamp(value, keys) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length
    && keys.every(key => Object.hasOwn(value, key) && typeof value[key] === 'string' && /^\d+$/u.test(value[key])))
}

function sameIdentity(info, expected, keys) {
  return keys.every(key => String(info[key]) === expected[key])
}

function sameIdentityStamp(left, right, keys) {
  return validIdentityStamp(left, keys) && validIdentityStamp(right, keys)
    && keys.every(key => left[key] === right[key])
}

function identityStamp(value, keys) {
  return Object.fromEntries(keys.map(key => [key, String(value[key])]))
}

function createdFileIdentity(info, expected) {
  return info.isFile() && !info.isSymbolicLink() && info.nlink === 1n
    && validIdentityStamp(expected, CREATED_FILE_KEYS) && sameIdentity(info, expected, CREATED_FILE_KEYS)
}

/** Check every ancestor with lstat so no path component is traversed through a symlink. */
async function checkDirectories(path) {
  if (!isAbsolute(path)) throw fail(`Expected an absolute directory path: ${path}`)
  const root = parse(path).root
  let current = root
  const checked = []
  const parts = relative(root, path).split(sep).filter(Boolean)
  for (const part of ['', ...parts]) {
    if (part !== '') current = join(current, part)
    const info = await lstat(current, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink()) throw fail(`Unsafe directory: ${current}`)
    checked.push([current, directoryStamp(info)])
  }
  return checked
}

async function unchangedDirectories(checked) {
  for (const [path, expected] of checked) {
    const info = await lstat(path, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink() || !sameDirectory(info, expected)) {
      throw fail(`Directory changed during generated-file operation: ${path}`, 'GENERATED_FILES_CHANGED')
    }
  }
}

function unchangedDirectoriesSync(checked) {
  for (const [path, expected] of checked) {
    const info = lstatSync(path, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink() || !sameDirectory(info, expected)) {
      throw fail(`Directory changed before generated-file deletion: ${path}`, 'GENERATED_FILES_CHANGED')
    }
  }
}

/** Return the existing safe portion and missing suffix of a directory chain. */
async function inspectDirectoryChain(path) {
  const root = parse(path).root
  let current = root
  const checked = []
  const missingPaths = []
  let absent = false
  for (const part of relative(root, path).split(sep).filter(Boolean)) {
    current = join(current, part)
    if (absent) { missingPaths.push(current); continue }
    try {
      const info = await lstat(current, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink()) throw fail(`Unsafe directory: ${current}`)
      checked.push([current, directoryStamp(info)])
    } catch (error) {
      if (!missing(error)) throw error
      absent = true
      missingPaths.push(current)
    }
  }
  return { checked, missingPaths }
}

function assertOwnedRegular(info, label, { singleLink = true } = {}) {
  if (!info.isFile() || info.isSymbolicLink()) throw fail(`${label} is not a regular file`)
  if (singleLink && info.nlink !== 1n) throw fail(`${label} has hard links`)
  const currentUid = uid()
  if (currentUid !== undefined && info.uid !== currentUid) throw fail(`${label} is not owned by the current user`)
  if (info.size < 0n || info.size > MAX_BYTES) throw fail(`${label} size exceeds a safe integer`)
}

function validStamp(value, bytes) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== STAMP_KEYS.length
      || !STAMP_KEYS.every(key => Object.hasOwn(value, key))) return false
  for (const key of ['dev', 'ino', 'size', 'mode', 'nlink']) {
    if (typeof value[key] !== 'string' || !/^\d+$/u.test(value[key])) return false
  }
  for (const key of ['mtimeNs', 'ctimeNs']) {
    if (typeof value[key] !== 'string' || !/^-?\d+$/u.test(value[key])) return false
  }
  return value.size === String(bytes) && value.nlink === '1'
}

function normalizedName(name) {
  return typeof name === 'string' ? basename(name).normalize('NFC').toLocaleLowerCase('en-US') : ''
}

function localPath(value, cwd) {
  if (!text(value) || /^[a-z][a-z\d+.-]*:\/\//iu.test(value) || (!isAbsolute(value) && /^[a-z]:[\\/]/iu.test(value))) return undefined
  if (isAbsolute(value)) {
    const resolved = resolve(value)
    return resolved === parse(resolved).root ? undefined : resolved
  }
  if (!text(cwd) || !isAbsolute(cwd)) return undefined
  const resolved = resolve(cwd, value)
  return resolved === parse(resolved).root ? undefined : resolved
}

function walkObject(value, visit, seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return
  const prototype = Object.getPrototypeOf(value)
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return
  seen.add(value)
  visit(value)
  for (const child of Object.values(value)) walkObject(child, visit, seen)
}

/** Explicit textual references are protection evidence, never ownership evidence. */
function textInputPaths(value, cwd, paths, names) {
  const add = (raw, relativeAllowed = false) => {
    if (!text(raw)) return
    const candidates = new Set([raw, raw.replace(/\\([\\ ()\[\]<>])/gu, '$1')])
    for (const candidate of [...candidates]) {
      // Preserve both the literal filename and the common prose/line-reference spelling.
      const unpunctuated = candidate.replace(/[.,;:!?)}\]]+$/u, '')
      candidates.add(unpunctuated)
      for (const spelling of [candidate, unpunctuated]) candidates.add(spelling.replace(/(?:#(?:L\d+(?:-L?\d+)?|[^\s#]+)|:\d+(?::\d+)?)$/u, ''))
    }
    for (let candidate of candidates) {
      if (!text(candidate)) continue
      if (/^file:\/\//iu.test(candidate)) {
        try {
          const url = new URL(candidate)
          if (url.protocol !== 'file:' || (url.hostname !== '' && url.hostname !== 'localhost')) continue
          candidate = decodeURIComponent(url.pathname)
        } catch { continue }
      }
      if (candidate.startsWith('~/')) candidate = resolve(homedir(), candidate.slice(2))
      if (!relativeAllowed && !isAbsolute(candidate) && !/^\.{1,2}\//u.test(candidate)) continue
      const path = localPath(candidate, cwd)
      if (path) paths.add(path)
      else if (relativeAllowed && !isAbsolute(candidate) && !/^[a-z][a-z\d+.-]*:/iu.test(candidate)) names.add(normalizedName(candidate))
      try {
        const decoded = decodeURIComponent(candidate)
        const decodedPath = decoded !== candidate ? localPath(decoded, cwd) : undefined
        if (decodedPath) paths.add(decodedPath)
      } catch { /* A literal percent sign is still a valid local filename. */ }
    }
  }
  // Quoting is necessary for spaces; captures deliberately exclude the delimiter.
  for (const match of value.matchAll(/(@?)(["'`])([^\r\n]*?)\2/gu)) add(match[3], match[1] === '@' || match[3].includes('/') || /\.[\p{L}\d]{1,12}$/u.test(match[3]))
  for (const match of value.matchAll(/\[[^\]\r\n]*\]\(\s*/gu)) {
    const start = match.index + match[0].length
    if (value[start] === '<') {
      const end = value.indexOf('>', start + 1)
      if (end !== -1 && !/[\r\n]/u.test(value.slice(start, end))) add(value.slice(start + 1, end), true)
      continue
    }
    let depth = 1
    for (let end = start; end < value.length && !/[\r\n]/u.test(value[end]); end += 1) {
      if (value[end] === '\\') { end += 1; continue }
      if (value[end] === '(') depth += 1
      if (value[end] !== ')' || --depth !== 0) continue
      const target = value.slice(start, end).trim()
      add(target, true)
      add(target.replace(/\s+["'][^"']*["']\s*$/u, ''), true)
      break
    }
  }
  for (const match of value.matchAll(/(?:^|[\s([{<"'`])(@?)(file:\/\/[^\s<>"'`]+|\/[^\s<>"'`]+|\.{1,2}\/[^\s<>"'`]+|~\/[^\s<>"'`]+)/gu)) add(match[2], match[1] === '@')
  for (const match of value.matchAll(/(?:^|[\s([{])@([^\s<>"'`]+)/gu)) add(match[1], true)
}

/**
 * Extract user-supplied original-file references from a durable user/message.
 * Returns canonical absolute paths and attachment basenames for cross-session
 * protection checks. It never infers a path from ordinary filename prose.
 */
export function inputFileReferences(event, cwd) {
  const paths = new Set()
  const names = new Set()
  if (event?.type !== 'user/message') return { paths: [], names: [] }
  const sourceKind = event.data?.source?.kind
  if (sourceKind !== undefined && sourceKind !== 'user') return { paths: [], names: [] }
  const content = event.data?.message?.content ?? event.data?.content ?? event.data
  const visit = object => {
    for (const [key, value] of Object.entries(object)) {
      const folded = key.toLocaleLowerCase('en-US')
      if (PATH_KEYS.has(folded) && typeof value === 'string') {
        const path = localPath(value, cwd)
        if (path) paths.add(path)
        else if (text(value) && !/^[a-z][a-z\d+.-]*:\/\//iu.test(value)) names.add(normalizedName(value))
      }
      if (typeof value === 'string') textInputPaths(value, cwd, paths, names)
    }
    const attachmentId = typeof object.attachmentId === 'string' ? object.attachmentId : ''
    const fileMetadata = /^(?:sha256:)?[a-f0-9]{64}$/u.test(attachmentId) || object.type === 'file' || object.type === 'input_file'
    if (fileMetadata && typeof object.name === 'string' && text(object.name)) names.add(normalizedName(object.name))
  }
  if (typeof content === 'string') textInputPaths(content, cwd, paths, names)
  else walkObject(content, visit)
  return { paths: [...paths].sort(), names: [...names].filter(Boolean).sort() }
}

function inputReason(candidate, refs) {
  if (refs.paths.some(path => isWithin(path, candidate) || isWithin(candidate, path))) return 'Path is named by user input or attachment metadata'
  if (refs.names.includes(normalizedName(candidate))) return 'Filename matches a user attachment'
  return undefined
}

async function walkSessionLogs(sourceSessionDir, { strict = false } = {}) {
  const initial = await checkDirectories(sourceSessionDir)
  const pending = [sourceSessionDir]
  const logs = []
  let visited = 0
  while (pending.length) {
    const directory = pending.pop()
    const checked = await checkDirectories(directory)
    const entries = await readdir(directory, { withFileTypes: true })
    await unchangedDirectories(checked)
    if (++visited > MAX_NODES) throw fail('Session directory tree is too large to scan')
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        if (strict) throw fail('Session reference tree contains a symbolic link')
        continue
      }
      if (entry.isDirectory()) pending.push(path)
      else if (entry.isFile() && LOG.test(entry.name)) {
        logs.push(path)
        if (logs.length > MAX_LOGS) throw fail('Session has too many logs to scan')
      } else if (strict && /^session.*\.jsonl(?:\.|$)/i.test(entry.name)) {
        throw fail('Session reference tree contains an unsupported log')
      }
    }
  }
  await unchangedDirectories(initial)
  return logs.sort()
}

function recordRoot(records, path, root) {
  if (!root || !strictlyWithin(root, path)) return
  const roots = records.get(path) ?? new Set()
  roots.add(root)
  records.set(path, roots)
}

function rootRecords(records) {
  return [...records].sort(([left], [right]) => left.localeCompare(right)).map(([path, roots]) => ({ path, roots: [...roots].sort() }))
}

function recordedRoot(records, path, root) {
  return records.some(record => record.path === path && record.roots.includes(root))
}

function recordCreatedFile(resultPath, meta, logCwd, state, { ptc = false } = {}) {
  state.writeProofs.delete(resultPath)
  state.unverifiedEdits.delete(resultPath)
  state.candidates.set(resultPath, resultPath)
  recordRoot(state.fileRoots, resultPath, logCwd)
  state.createdPaths.add(resultPath)
  const fileRecords = Array.isArray(meta.sessionBackupCreatedFiles) ? meta.sessionBackupCreatedFiles : []
  const fileRecord = fileRecords.filter(item => item?.path === resultPath)
  const fileStamp = fileRecord.length === 1 && validIdentityStamp(fileRecord[0]?.stamp, CREATED_FILE_KEYS)
    ? fileRecord[0].stamp : undefined
  state.createdFiles.set(resultPath, fileStamp)
  if (ptc && !fileStamp) state.unverifiedCreatedPaths.add(resultPath)
  else if (fileStamp) state.unverifiedCreatedPaths.delete(resultPath)
  if (fileRecords.length > 1) state.skipped.push({ path: resultPath, reason: 'Write/create result has duplicate file identity records' })
  const directoryRecords = meta.sessionBackupCreatedDirectories
  if (directoryRecords !== undefined && !Array.isArray(directoryRecords)) {
    state.skipped.push({ path: resultPath, reason: 'Write/create result has an invalid created-directory list' })
  } else {
    for (const item of directoryRecords ?? []) {
      if (!logCwd || !absolutePath(item?.path) || !strictlyWithin(logCwd, item.path)
          || !strictlyWithin(item.path, resultPath) || !validIdentityStamp(item?.stamp, DIR_KEYS)) {
        state.skipped.push({ path: typeof item?.path === 'string' ? item.path : resultPath, reason: 'Write/create result has invalid directory provenance' })
        continue
      }
      state.directories.set(item.path, { path: item.path, stamp: item.stamp })
      recordRoot(state.directoryRoots, item.path, logCwd)
    }
  }
}

function contentProof(content) {
  return { sha256: hex(content), bytes: Buffer.byteLength(content, 'utf8') }
}

// A native edit reports a contextual hunk, not the whole file. Only replay
// one unambiguous literal substitution confirmed by both call and result.
function replayNativeEdit(content, args, meta) {
  const { old_string: oldText, new_string: newText, replace_all: all } = args
  const diff = Array.isArray(meta.diffs) && meta.diffs.length === 1 && meta.diffs[0]
  if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string'
      || (all !== false && all !== undefined) || diff?.path !== meta.path
      || typeof diff.oldText !== 'string' || typeof diff.newText !== 'string') return
  const offset = content.indexOf(oldText)
  if (offset < 0 || content.indexOf(oldText, offset + 1) >= 0
      || !content.includes(diff.oldText) || !diff.oldText.includes(oldText)
      || diff.oldText.replace(oldText, () => newText) !== diff.newText) return
  return content.slice(0, offset) + newText + content.slice(offset + oldText.length)
}

// Only used for an explicitly reviewed trash snapshot of an absent file.
// Never promote reconstructed text to evidence for moving a live path.
function logHistory() {
  const versions = new Map()
  let bytes = 0
  const put = (path, value) => {
    bytes -= versions.get(path)?.bytes ?? 0
    versions.delete(path)
    if (!value) return
    const size = Buffer.byteLength(value.content)
    if (bytes + size > MAX_LINE) return
    bytes += size
    versions.set(path, { ...value, bytes: size })
  }
  return { versions, put, creations: new Map() }
}

function confirmPatch(history, call, meta, log, success) {
  const diffs = Array.isArray(meta?.diffs) ? meta.diffs : []
  const paths = new Set(diffs.map(diff => diff?.path))
  if (call?.filePath) paths.add(call.filePath)
  for (const path of paths) {
    const record = history.versions.get(path)
    if (!record) continue
    history.put(path, null)
    if (!success || record.log !== log || call?.prior !== record || call.filePath !== path
        || paths.size !== 1 || !diffs.length || meta.stopped !== false) continue
    let content = record.content
    for (const { oldText, newText } of diffs) {
      if (typeof oldText !== 'string' || !oldText || typeof newText !== 'string'
          || content.indexOf(oldText) < 0 || content.indexOf(oldText) !== content.lastIndexOf(oldText)) {
        content = undefined
        break
      }
      content = content.replace(oldText, () => newText)
      if (content.length > MAX_LINE) { content = undefined; break }
    }
    // Require a complete subsequent tool read to corroborate the patch.
    if (content !== undefined) history.put(path, { log, content, confirmed: false })
  }
}

async function parseSessionLog(path, state, onRecord) {
  const checked = await checkDirectories(dirname(path))
  const before = await lstat(path, { bigint: true })
  assertOwnedRegular(before, `Session log ${path}`)
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  try {
    const beforeStamp = stampOf(before)
    if (!sameStamp(await handle.stat({ bigint: true }), beforeStamp)) throw fail('Session log changed while opening', 'GENERATED_FILES_CHANGED')
    const decoder = new StringDecoder('utf8')
    let pending = ''
    let headerSeen = false
    let logCwd
    const calls = new Map()
    const history = state.history
    const historyCalls = new Map()
    const ptcCalls = new Map()
    const runners = new Map()
    const dispatches = new Map()
    const pendingProofs = new Map()
    // Keep draft text local to one log and bound its total size. Only the
    // digest survives scanning. An edit alone can never establish ownership.
    const drafts = new Map()
    let draftBytes = 0
    const trackDraft = (file, cwd, content, initial) => {
      const previous = drafts.get(file)
      if (previous) draftBytes -= previous.proof.bytes
      drafts.delete(file)
      const proof = contentProof(content)
      if (initial) proof.initial = initial
      state.writeProofs.set(file, proof)
      if (draftBytes + proof.bytes <= MAX_LINE) {
        drafts.set(file, { cwd, content, proof })
        draftBytes += proof.bytes
      }
    }
    const consume = chunk => {
      pending += chunk
      let cut
      while ((cut = pending.indexOf('\n')) !== -1) {
        const line = pending.slice(0, cut)
        pending = pending.slice(cut + 1)
        if (line.length > MAX_LINE) throw fail('Session log record is too large')
        if (line.trim() === '') continue
        const event = JSON.parse(line)
        onRecord?.(event, path)
        if (!headerSeen) {
          headerSeen = true
          if (event?.type !== 'session' || typeof event.id !== 'string' || event.id.trim() === '') throw fail(`Session log has no valid first-record header: ${path}`)
          if (state.sessionId !== undefined && state.sessionId !== event.id) throw fail('Session logs belong to different sessions')
          state.sessionId = event.id
          logCwd = text(event.cwd) && isAbsolute(event.cwd) ? resolve(event.cwd) : undefined
          if (logCwd) state.roots.add(logCwd)
          if (!state.cwdSeen) { state.cwd = logCwd; state.cwdSeen = true }
          else if (state.cwd !== logCwd) state.cwdConflict = true
          continue
        }
        if (event?.type === 'workspace-root/change') {
          logCwd = text(event.data?.cwd) && isAbsolute(event.data.cwd) ? resolve(event.data.cwd) : undefined
          if (logCwd) state.roots.add(logCwd)
        }
        if (event?.type === 'deliverables/presented' && Array.isArray(event.data?.files)) {
          for (const file of event.data.files) {
            const pathValue = file?.path
            const resolved = localPath(pathValue, logCwd)
            if (!resolved) {
              state.skipped.push({ path: typeof pathValue === 'string' ? pathValue : String(pathValue ?? ''), reason: 'Presented path is not a valid local path' })
              continue
            }
            state.candidates.set(resolved, resolved)
            state.presented.add(resolved)
            recordRoot(state.fileRoots, resolved, logCwd)
          }
        }
        if (event?.type === 'tool/call') {
          const callId = event.data?.callId
          const name = event.data?.name
          if (history && text(callId) && (name === 'apply_patch' || name === 'read')) {
            try {
              const args = JSON.parse(event.data.arguments)
              const markers = name === 'apply_patch' && typeof args?.input === 'string'
                ? args.input.split(/\r?\n/u).filter(line => line.startsWith('*** ')) : []
              const filePath = name === 'read' ? localPath(args.file_path, logCwd)
                : markers.length === 3 && markers[0] === '*** Begin Patch' && markers[2] === '*** End Patch'
                  && markers[1].startsWith('*** Update File: ') ? localPath(markers[1].slice(17), logCwd) : undefined
              const prior = history.versions.get(filePath)
              if (prior?.log === path) {
                if (historyCalls.has(callId)) history.put(filePath, null)
                else historyCalls.set(callId, { name, filePath, prior })
              }
            } catch { /* A result with unpaired diffs invalidates the draft. */ }
          }
          if (text(callId) && (name === 'run_code' || runners.has(callId))) {
            runners.set(callId, runners.has(callId) ? null : { cwd: logCwd })
          }
          if (typeof callId === 'string' && callId && (name === 'write' || name === 'edit') && typeof event.data?.arguments === 'string') {
            try {
              const args = JSON.parse(event.data.arguments)
              const filePath = localPath(args?.file_path, logCwd)
              calls.set(callId, filePath === undefined ? null : {
                filePath, cwd: logCwd, name, args, proof: drafts.get(filePath)?.proof,
              })
            } catch { calls.set(callId, null) }
          }
        }
        if (event?.type === 'tool/ptc-dispatch-start') {
          const data = event.data
          const callId = data?.subCallId
          if (typeof callId === 'string' && callId !== '') {
            const filePath = data.name === 'write' && data.arguments && typeof data.arguments === 'object' && !Array.isArray(data.arguments)
              ? localPath(data.arguments.file_path, logCwd) : undefined
            const runner = runners.get(data.rootCallId)
            const eligible = text(callId) && !dispatches.has(callId) && runner && runner.cwd === logCwd && logCwd
              && !runner.finished && data.parentCallId === data.rootCallId && typeof data.arguments?.content === 'string'
            dispatches.set(callId, dispatches.has(callId) ? 'duplicate' : 'started')
            ptcCalls.set(callId, filePath === undefined ? null : { filePath, cwd: logCwd,
              ...(eligible && { root: data.rootCallId, rawPath: data.arguments.file_path, digest: hex(data.arguments.content) }) })
          }
        }
        if (event?.type === 'tool/ptc-dispatch') {
          const data = event.data
          const callId = data?.subCallId
          const call = typeof callId === 'string' ? ptcCalls.get(callId) : undefined
          if (typeof callId === 'string') {
            ptcCalls.delete(callId)
            dispatches.set(callId, dispatches.get(callId) === 'started' ? 'finished' : 'duplicate')
          }
          const resultPath = data?.meta?.path
          if (history && (data?.name === 'write' || data?.name === 'edit') && absolutePath(resultPath)) history.put(resultPath, null)
          if (history && data?.name === 'apply_patch' && data?.meta?.diffs?.length) confirmPatch(history, null, data.meta, path, false)
          const resultFilePath = data?.arguments && typeof data.arguments === 'object' && !Array.isArray(data.arguments)
            ? localPath(data.arguments.file_path, call?.cwd) : undefined
          if (call && data?.name === 'write' && resultFilePath === call.filePath
              && data.isError === false && data.error === undefined
              && data.meta?.operation === 'create' && absolutePath(resultPath) && resultPath === call.filePath) {
            recordCreatedFile(resultPath, data.meta, call.cwd, state, { ptc: true })
            history?.put(resultPath, null)
            // Legacy run_code writes need matching dispatches and a successful
            // enclosing tool result in the same log before trusting the bytes.
            const runner = runners.get(call.root)
            if (runner && !runner.finished && call.cwd === logCwd && data.rootCallId === call.root
                && data.parentCallId === call.root && data.arguments.file_path === call.rawPath
                && data.meta.sessionBackupCreatedFiles === undefined && typeof data.arguments.content === 'string'
                && hex(data.arguments.content) === call.digest) {
              trackDraft(resultPath, call.cwd, data.arguments.content)
              pendingProofs.set(resultPath, { callId, root: call.root, proof: state.writeProofs.get(resultPath) })
            }
          }
        }
        if (event?.type === 'tool/result') {
          const message = event.data?.message
          const callId = message?.toolCallId
          const runner = runners.get(callId)
          if (runner) {
            runner.ok = !runner.finished && runner.cwd === logCwd && message.role === 'tool' && message.isError === false
              && message.source?.kind === 'tool' && message.source.callId === callId && event.data.error === undefined
            runner.finished = true
          }
          const call = typeof callId === 'string' ? calls.get(callId) : undefined
          if (typeof callId === 'string') calls.delete(callId)
          const meta = event.data?.meta
          const resultPath = meta?.path
          const success = message?.role === 'tool' && message.isError === false && message.source?.kind === 'tool'
            && message.source.callId === callId && event.data.error === undefined
          if (history) {
            const recorded = historyCalls.get(callId)
            historyCalls.delete(callId)
            if (call?.filePath && (!success || resultPath !== call.filePath)) history.put(call.filePath, null)
            if (recorded?.name === 'apply_patch' || (!call && meta?.diffs?.length)) {
              confirmPatch(history, recorded, meta, path, success)
            } else if (recorded?.name === 'read' && success && recorded.filePath === resultPath
                && history.versions.get(resultPath) === recorded.prior && meta.offset === 1 && Array.isArray(meta.lines)
                && meta.totalLines === meta.lines.length && meta.lines.every((line, i) => line?.number === i + 1 && typeof line.text === 'string')) {
              const text = meta.lines.map(line => line.text).join('\n')
              recorded.prior.confirmed = recorded.prior.content === text || recorded.prior.content === text + '\n'
            }
          }
          if (call && message?.source?.kind === 'tool' && message.source.callId === callId
              && message?.isError !== true && event.data?.error === undefined
              && absolutePath(resultPath) && resultPath === call.filePath) {
            if (call.name === 'edit') {
              const prior = history?.versions.get(resultPath)
              history?.put(resultPath, null)
              const proof = state.writeProofs.get(resultPath)
              if (!proof) continue
              const draft = drafts.get(resultPath)
              const content = message.role === 'tool' && message.isError === false && draft && draft.cwd === call.cwd
                && call.proof === proof && draft.proof === proof ? replayNativeEdit(draft.content, call.args, meta) : undefined
              if (content === undefined) {
                state.unverifiedEdits.add(resultPath)
                // Unreplayable edits may only use the separate current-file review
                // when the tool results still identify this exact created path.
                if (!success || !Array.isArray(meta.diffs) || !meta.diffs.length
                    || meta.diffs.some(diff => diff?.path !== resultPath)) history?.creations.delete(resultPath)
                drafts.delete(resultPath)
                if (draft) draftBytes -= draft.proof.bytes
              } else {
                trackDraft(resultPath, call.cwd, content, proof.initial ?? proof)
                if (prior?.log === path && prior.confirmed && prior.content === draft.content) {
                  history.put(resultPath, { log: path, content, confirmed: true })
                }
              }
              continue
            }
            history?.put(resultPath, null)
            if (meta?.operation !== 'create') continue
            recordCreatedFile(resultPath, meta, call.cwd, state)
            if (meta.sessionBackupCreatedFiles === undefined && typeof call.args.content === 'string') {
              trackDraft(resultPath, call.cwd, call.args.content)
              if (history && success && call.cwd && logCwd === call.cwd) {
                history.creations.set(resultPath, state.writeProofs.get(resultPath))
                history.put(resultPath, { log: path, content: call.args.content, confirmed: true })
              }
            }
          }
        }
        if (event?.type === 'user/message') {
          const refs = inputFileReferences(event, logCwd)
          for (const value of refs.paths) state.inputPaths.add(value)
          for (const value of refs.names) state.inputNames.add(value)
        }
      }
      if (pending.length > MAX_LINE) throw fail('Session log record is too large')
    }
    const sink = async source => {
      for await (const bytes of source) consume(decoder.write(bytes))
      consume(decoder.end())
    }
    const source = handle.createReadStream({ autoClose: false })
    if (path.endsWith('.zstd')) {
      if (typeof zlib.createZstdDecompress !== 'function') throw fail('This Node runtime cannot inspect zstd Session logs')
      await pipeline(source, zlib.createZstdDecompress(), sink)
    } else await pipeline(source, sink)
    for (const call of historyCalls.values()) if (call.name === 'apply_patch') history.put(call.filePath, null)
    for (const call of calls.values()) if (call) history?.put(call.filePath, null)
    for (const [file, { callId, root, proof }] of pendingProofs) {
      const current = state.writeProofs.get(file)
      if ((current?.initial ?? current) !== proof) continue
      if (dispatches.get(callId) === 'finished' && runners.get(root)?.ok) state.unverifiedCreatedPaths.delete(file)
      else state.writeProofs.delete(file)
    }
    if (pending.trim() !== '') throw fail(`Session log has an incomplete final record: ${path}`)
    if (!headerSeen) throw fail(`Session log is empty: ${path}`)
    if (!sameStamp(await handle.stat({ bigint: true }), beforeStamp)
        || !sameStamp(await lstat(path, { bigint: true }), beforeStamp)) throw fail('Session log changed while reading', 'GENERATED_FILES_CHANGED')
    await unchangedDirectories(checked)
  } finally { await handle.close() }
}

function validRestoreReceipt(record, home) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || ![1, 2].includes(record.version)
      || !Array.isArray(record.files) || !Array.isArray(record.directories)) return false
  const multi = record.version === 2
  const keys = ['version', 'cwd', 'files', 'directories', ...(multi ? ['roots'] : [])]
  if (Object.keys(record).length !== keys.length || !keys.every(key => Object.hasOwn(record, key))) return false
  if (multi ? record.cwd !== null && !absolutePath(record.cwd) : !absolutePath(record.cwd) || isWithin(home, record.cwd)) return false
  const roots = multi ? record.roots : [record.cwd]
  if (!Array.isArray(roots) || roots.length === 0 || new Set(roots).size !== roots.length
      || roots.some(root => !absolutePath(root) || isWithin(home, root))) return false
  const filePaths = new Set()
  for (const item of record.files) {
    const root = multi ? item?.root : record.cwd
    const keys = ['path', 'originStamp', 'sourceStamp', 'sourceSha256', 'restoredStamp', ...(multi ? ['root'] : [])]
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).length !== keys.length || !keys.every(key => Object.hasOwn(item, key))
        || !roots.includes(root) || !absolutePath(item.path) || !strictlyWithin(root, item.path) || isWithin(home, item.path)
        || !validIdentityStamp(item.originStamp, CREATED_FILE_KEYS)
        || !validIdentityStamp(item.sourceStamp, CREATED_FILE_KEYS)
        || !validIdentityStamp(item.restoredStamp, CREATED_FILE_KEYS)
        || typeof item.sourceSha256 !== 'string' || !HASH.test(item.sourceSha256) || filePaths.has(item.path)) return false
    filePaths.add(item.path)
  }
  const directoryPaths = new Set()
  for (const item of record.directories) {
    const root = multi ? item?.root : record.cwd
    const keys = ['path', 'originStamp', 'sourceStamp', 'restoredStamp', ...(multi ? ['root'] : [])]
    if (!item || typeof item !== 'object' || Array.isArray(item)
        || Object.keys(item).length !== keys.length || !keys.every(key => Object.hasOwn(item, key))
        || !roots.includes(root) || !absolutePath(item.path) || !strictlyWithin(root, item.path) || isWithin(home, item.path)
        || !validIdentityStamp(item.originStamp, DIR_KEYS)
        || !validIdentityStamp(item.sourceStamp, DIR_KEYS)
        || !validIdentityStamp(item.restoredStamp, DIR_KEYS) || directoryPaths.has(item.path)) return false
    directoryPaths.add(item.path)
  }
  return true
}

function receiptRootsAuthorized(record, refs) {
  // Old receipts used the header root, including after a later root switch.
  if (record.version === 1 && refs.cwd === record.cwd) return true
  if (record.version === 2 && record.cwd !== refs.cwd) return false
  const roots = record.version === 2 ? record.roots : [record.cwd]
  return roots.every(root => refs.roots.includes(root))
    && record.files.every(item => recordedRoot(refs.fileRoots, item.path, record.version === 2 ? item.root : record.cwd))
    && record.directories.every(item => recordedRoot(refs.directoryRoots, item.path, record.version === 2 ? item.root : record.cwd))
}

async function readRestoreReceiptLines(sourceSessionDir, home) {
  const receiptPath = join(sourceSessionDir, GENERATED_RESTORE_RECEIPT_FILE)
  const directories = await checkDirectories(sourceSessionDir)
  let before
  try { before = await lstat(receiptPath, { bigint: true }) }
  catch (error) { if (missing(error)) return []; throw error }
  assertOwnedRegular(before, `Restore receipt ${receiptPath}`)
  if (before.size > 16n * 1024n * 1024n) throw fail('Generated restore receipt exceeds the safe size limit')
  const handle = await open(receiptPath, constants.O_RDONLY | NOFOLLOW)
  try {
    const beforeStamp = stampOf(before)
    if (!sameStamp(await handle.stat({ bigint: true }), beforeStamp)) throw fail('Restore receipt changed while opening', 'GENERATED_FILES_CHANGED')
    const content = await handle.readFile('utf8')
    if (!sameStamp(await handle.stat({ bigint: true }), beforeStamp)
        || !sameStamp(await lstat(receiptPath, { bigint: true }), beforeStamp)) throw fail('Restore receipt changed while reading', 'GENERATED_FILES_CHANGED')
    await unchangedDirectories(directories)
    if (!content.endsWith('\n')) throw fail('Generated restore receipt has an incomplete final record')
    const lines = content.slice(0, -1).split('\n')
    if (lines.length > MAX_LOGS) throw fail('Generated restore receipt has too many records')
    const records = lines.map(line => JSON.parse(line))
    if (records.some(record => !validRestoreReceipt(record, home))) throw fail('Generated restore receipt is invalid')
    return records
  } finally { await handle.close() }
}

async function applyRestoreReceipts(sourceSessionDir, state, homeOverride) {
  const home = configuredHome(homeOverride)
  const records = await readRestoreReceiptLines(sourceSessionDir, home)
  const roots = { cwd: state.cwd ?? null, roots: [...state.roots], fileRoots: rootRecords(state.fileRoots), directoryRoots: rootRecords(state.directoryRoots) }
  for (const record of records) {
    if (!receiptRootsAuthorized(record, roots)) throw fail('Generated restore receipt roots do not match the session log evidence', 'GENERATED_FILES_INTEGRITY')
    for (const item of record.files) {
      const origin = state.createdFiles.get(item.path)
      const previous = state.restoreFiles.get(item.path)
      const previousIdentity = previous?.restoredStamp
      if (!validIdentityStamp(origin, CREATED_FILE_KEYS) || !sameIdentityStamp(origin, item.originStamp, CREATED_FILE_KEYS)
          || !(sameIdentityStamp(item.sourceStamp, origin, CREATED_FILE_KEYS)
            || (previousIdentity && sameIdentityStamp(item.sourceStamp, previousIdentity, CREATED_FILE_KEYS)))) {
        throw fail(`Generated restore receipt is not linked to a durable file-creation record: ${item.path}`, 'GENERATED_FILES_INTEGRITY')
      }
      state.restoreFiles.set(item.path, item)
    }
    for (const item of record.directories) {
      const origin = state.directories.get(item.path)?.stamp
      const previous = state.restoreDirectories.get(item.path)
      const previousIdentity = previous?.restoredStamp
      if (!validIdentityStamp(origin, DIR_KEYS) || !sameIdentityStamp(origin, item.originStamp, DIR_KEYS)
          || !(sameIdentityStamp(item.sourceStamp, origin, DIR_KEYS)
            || (previousIdentity && sameIdentityStamp(item.sourceStamp, previousIdentity, DIR_KEYS)))) {
        throw fail(`Generated restore receipt is not linked to a durable directory-creation record: ${item.path}`, 'GENERATED_FILES_INTEGRITY')
      }
      state.restoreDirectories.set(item.path, item)
    }
  }
}

/** Append a receipt only after restored Session logs and targets have been verified. */
export async function writeGeneratedRestoreReceipt(sessionDir, receipt, { home } = {}) {
  const dshHome = configuredHome(home)
  if (!isAbsolute(sessionDir) || resolve(sessionDir) !== sessionDir) throw fail('Restore receipt Session directory must be absolute and normalized')
  if (!validRestoreReceipt(receipt, dshHome) || (receipt.files.length === 0 && receipt.directories.length === 0)) {
    throw fail('Invalid or empty generated restore receipt')
  }
  const parentDirectories = await checkDirectories(sessionDir)
  const refs = await readGeneratedReferences(sessionDir, { home })
  if (!receiptRootsAuthorized(receipt, refs)) throw fail('Restore receipt roots do not match restored Session logs', 'GENERATED_FILES_INTEGRITY')
  const fileRefs = new Map(refs.createdFiles.map(item => [item.path, item]))
  const dirRefs = new Map(refs.directories.map(item => [item.path, item]))
  for (const item of receipt.files) {
    const proof = fileRefs.get(item.path)
    if (!proof || !sameIdentityStamp(proof.stamp, item.originStamp, CREATED_FILE_KEYS)
        || !(sameIdentityStamp(item.sourceStamp, proof.stamp, CREATED_FILE_KEYS)
          || (proof.restoredStamp && sameIdentityStamp(item.sourceStamp, proof.restoredStamp, CREATED_FILE_KEYS)))) {
      throw fail(`Restore receipt file is not backed by copied creation evidence: ${item.path}`, 'GENERATED_FILES_INTEGRITY')
    }
    const info = await lstat(item.path, { bigint: true })
    assertOwnedRegular(info, `Restored generated file ${item.path}`)
    if (!sameIdentity(info, item.restoredStamp, CREATED_FILE_KEYS)) throw fail(`Restored file identity changed before receipt: ${item.path}`, 'GENERATED_FILES_CHANGED')
    const current = await hashOpenFile(item.path)
    if (current.sha256 !== item.sourceSha256) throw fail(`Restored file content changed before receipt: ${item.path}`, 'GENERATED_FILES_CHANGED')
  }
  for (const item of receipt.directories) {
    const proof = dirRefs.get(item.path)
    if (!proof || !sameIdentityStamp(proof.stamp, item.originStamp, DIR_KEYS)
        || !(sameIdentityStamp(item.sourceStamp, proof.stamp, DIR_KEYS)
          || (proof.restoredStamp && sameIdentityStamp(item.sourceStamp, proof.restoredStamp, DIR_KEYS)))) {
      throw fail(`Restore receipt directory is not backed by copied creation evidence: ${item.path}`, 'GENERATED_FILES_INTEGRITY')
    }
    const info = await lstat(item.path, { bigint: true })
    if (!info.isDirectory() || info.isSymbolicLink() || !sameDirectoryIdentity(info, item.restoredStamp)) {
      throw fail(`Restored directory identity changed before receipt: ${item.path}`, 'GENERATED_FILES_CHANGED')
    }
  }
  const target = join(sessionDir, GENERATED_RESTORE_RECEIPT_FILE)
  const line = `${JSON.stringify(receipt)}\n`
  let before
  try { before = await lstat(target, { bigint: true }) }
  catch (error) { if (!missing(error)) throw error }
  let handle
  if (before === undefined) {
    handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
  } else {
    assertOwnedRegular(before, `Existing restore receipt ${target}`)
    await readRestoreReceiptLines(sessionDir, dshHome)
    handle = await open(target, constants.O_WRONLY | constants.O_APPEND | NOFOLLOW)
    const opened = await handle.stat({ bigint: true })
    if (!sameStamp(opened, stampOf(before))) { await handle.close(); throw fail('Restore receipt changed before append', 'GENERATED_FILES_CHANGED') }
  }
  try {
    await handle.writeFile(line, 'utf8')
    await handle.sync()
    const after = await handle.stat({ bigint: true })
    const pathInfo = await lstat(target, { bigint: true })
    if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1n
        || !sameIdentity(after, stampOf(pathInfo), ['dev', 'ino', 'mode', 'nlink'])
        || pathInfo.size !== (before?.size ?? 0n) + BigInt(Buffer.byteLength(line))) {
      throw fail('Restore receipt changed while being written', 'GENERATED_FILES_CHANGED')
    }
    await unchangedDirectories(parentDirectories)
  } finally { await handle.close() }
  return target
}

async function scanReferences(sourceSessionDir, { home, strict = false, onRecord, history } = {}) {
  if (!isAbsolute(sourceSessionDir) || resolve(sourceSessionDir) !== sourceSessionDir) throw fail('Session directory must be an absolute normalized path')
  const logs = await walkSessionLogs(sourceSessionDir, { strict })
  if (strict && logs.length === 0) throw fail('Session reference tree contains no readable log')
  const state = {
    sessionId: undefined, cwd: undefined, cwdSeen: false, cwdConflict: false, history,
    roots: new Set(), fileRoots: new Map(), directoryRoots: new Map(),
    candidates: new Map(), presented: new Set(), createdPaths: new Set(), createdFiles: new Map(), writeProofs: new Map(), directories: new Map(),
    unverifiedCreatedPaths: new Set(), unverifiedEdits: new Set(),
    restoreFiles: new Map(), restoreDirectories: new Map(),
    inputPaths: new Set(), inputNames: new Set(), skipped: [],
  }
  for (const path of logs) await parseSessionLog(path, state, onRecord)
  if (state.cwdConflict) state.cwd = undefined
  await applyRestoreReceipts(sourceSessionDir, state, home)
  return { logs, state }
}

/** Read this Session's delivered/created files, proven created directories and user-input references. */
export async function readGeneratedReferences(sourceSessionDir, options = {}) {
  const { state } = await scanReferences(sourceSessionDir, options)
  const files = [...state.candidates.keys()].sort()
  const presented = [...state.presented].sort()
  const createdFiles = [...state.createdPaths].sort().map(path => ({
    path, stamp: state.createdFiles.get(path) ?? null,
    restoredStamp: state.restoreFiles.get(path)?.restoredStamp ?? null,
  }))
  const writeProofs = [...state.writeProofs.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([path, proof]) => ({
    path, sha256: proof.sha256, bytes: proof.bytes,
    ...(proof.initial && { initial: proof.initial }),
  }))
  const directories = [...state.directories.values()].sort((left, right) => left.path.localeCompare(right.path)).map(directory => ({
    ...directory, restoredStamp: state.restoreDirectories.get(directory.path)?.restoredStamp ?? null,
  }))
  return {
    sessionId: state.sessionId ?? null,
    cwd: state.cwd ?? null,
    roots: [...state.roots].sort(),
    fileRoots: rootRecords(state.fileRoots),
    directoryRoots: rootRecords(state.directoryRoots),
    files,
    presented,
    createdFiles,
    writeProofs,
    unverifiedCreatedPaths: [...state.unverifiedCreatedPaths].sort(),
    directories,
    paths: [...new Set([...files, ...directories.map(directory => directory.path)])].sort(),
    inputs: { paths: [...state.inputPaths].sort(), names: [...state.inputNames].filter(Boolean).sort() },
  }
}

async function hashOpenFile(path, { expectedStamp, streamTo } = {}) {
  const directories = await checkDirectories(dirname(path))
  const before = await lstat(path, { bigint: true })
  assertOwnedRegular(before, `File ${path}`)
  const beforeStamp = stampOf(before)
  if (expectedStamp && !sameStamp(before, expectedStamp)) throw fail(`File identity changed: ${path}`, 'GENERATED_FILES_CHANGED')
  const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
  let destination
  let destinationIdentity
  let expectedWrittenHash
  const digest = createHash('sha256')
  let bytes = 0n
  try {
    if (!sameStamp(await handle.stat({ bigint: true }), beforeStamp)) throw fail(`File changed while opening: ${path}`, 'GENERATED_FILES_CHANGED')
    if (streamTo) {
      destination = await open(streamTo.path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, streamTo.mode)
      destinationIdentity = await destination.stat({ bigint: true })
    }
    const source = handle.createReadStream({ autoClose: false })
    for await (const chunkValue of source) {
      const chunk = Buffer.isBuffer(chunkValue) ? chunkValue : Buffer.from(chunkValue)
      bytes += BigInt(chunk.length)
      if (bytes > MAX_BYTES) throw fail(`File size exceeds a safe integer: ${path}`)
      digest.update(chunk)
      if (destination) {
        let offset = 0
        while (offset < chunk.length) {
          const result = await destination.write(chunk, offset, chunk.length - offset, null)
          if (result.bytesWritten <= 0) throw fail('Short write while copying generated file')
          offset += result.bytesWritten
        }
      }
    }
    const sha256 = digest.digest('hex')
    expectedWrittenHash = sha256
    if (bytes !== before.size) throw fail(`File size changed while reading: ${path}`, 'GENERATED_FILES_CHANGED')
    if (!sameStamp(await handle.stat({ bigint: true }), beforeStamp)
        || !sameStamp(await lstat(path, { bigint: true }), beforeStamp)) throw fail(`File changed while reading: ${path}`, 'GENERATED_FILES_CHANGED')
    if (destination) { await destination.chmod(streamTo.mode); await destination.sync() }
    await unchangedDirectories(directories)
    if (streamTo) {
      const copied = await hashOpenFile(streamTo.path)
      if (copied.bytes !== Number(bytes) || copied.sha256 !== sha256) throw fail('Backup copy failed content verification')
    }
    return { bytes: Number(bytes), sha256, stamp: beforeStamp, info: before }
  } catch (error) {
    if (streamTo && destination && destinationIdentity) {
      try {
        const held = await destination.stat({ bigint: true })
        const current = await lstat(streamTo.path, { bigint: true })
        if (held.dev === destinationIdentity.dev && held.ino === destinationIdentity.ino
            && current.isFile() && !current.isSymbolicLink() && current.nlink === 1n
            && current.dev === destinationIdentity.dev && current.ino === destinationIdentity.ino) {
          const currentHash = await hashOpenFile(streamTo.path)
          const expectedHash = expectedWrittenHash ?? digest.copy().digest('hex')
          if (currentHash.bytes === Number(bytes) && currentHash.sha256 === expectedHash) await unlink(streamTo.path)
        }
      } catch { /* Never remove a path whose ownership/content cannot be proven. */ }
    }
    throw error
  } finally {
    await destination?.close().catch(() => {})
    await handle.close()
  }
}

async function ensureBackupDirectory(backupDir, create = false) {
  const checked = await checkDirectories(dirname(backupDir))
  let info
  try { info = await lstat(backupDir, { bigint: true }) }
  catch (error) {
    if (!create || error?.code !== 'ENOENT') throw error
    await mkdir(backupDir, { mode: 0o700 })
    info = await lstat(backupDir, { bigint: true })
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw fail(`Unsafe backup directory: ${backupDir}`)
  const currentUid = uid()
  if (currentUid !== undefined && info.uid !== currentUid) throw fail(`Backup directory is not owned by the current user: ${backupDir}`)
  await unchangedDirectories(checked)
  return checkDirectories(backupDir)
}

function entryPayload(entry) {
  return join(GENERATED_DIRECTORY, entry.id)
}

async function backupDestination(backupDir, id, create) {
  const generatedDir = join(backupDir, GENERATED_DIRECTORY)
  const parentChecked = await checkDirectories(dirname(backupDir))
  await ensureBackupDirectory(backupDir)
  let info
  try { info = await lstat(generatedDir, { bigint: true }) }
  catch (error) {
    if (!create || error?.code !== 'ENOENT') throw error
    await mkdir(generatedDir, { mode: 0o700 })
    info = await lstat(generatedDir, { bigint: true })
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw fail(`Unsafe generated-files directory: ${generatedDir}`)
  const currentUid = uid()
  if (currentUid !== undefined && info.uid !== currentUid) throw fail('Generated-files directory is not owned by the current user')
  await unchangedDirectories(parentChecked)
  const generatedChecked = await checkDirectories(generatedDir)
  return { path: join(generatedDir, id), generatedDir, generatedChecked }
}

async function validateBackup(payload, homeOverride) {
  if (payload === undefined) return { old: true, entries: [], directories: [], cwd: undefined, home: configuredHome(homeOverride) }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || ![1, 2, 3].includes(payload.version) || !Array.isArray(payload.entries)
      || (payload.version >= 2 && !Array.isArray(payload.directories))) throw fail('Invalid generated-files manifest')
  const allowedTop = new Set(payload.version === 1
    ? ['version', 'cwd', 'entries', 'skipped']
    : ['version', 'cwd', 'entries', 'directories', 'skipped', ...(payload.version === 3 ? ['roots'] : [])])
  if (Object.keys(payload).some(key => !allowedTop.has(key))) throw fail('Generated-files manifest has unknown fields')
  const home = configuredHome(homeOverride)
  const cwd = payload.cwd
  const cwdValid = absolutePath(cwd)
  const multi = payload.version === 3
  const roots = multi ? payload.roots : cwdValid ? [cwd] : []
  if (multi) {
    if (cwd !== null && !cwdValid) throw fail('Invalid generated-files header cwd')
    if (!Array.isArray(roots) || roots.length === 0 || new Set(roots).size !== roots.length
        || roots.some(root => !absolutePath(root) || isWithin(home, root))) throw fail('Invalid generated-files work roots')
  } else {
    if (!cwdValid && (payload.entries.length > 0 || (payload.directories?.length ?? 0) > 0)) throw fail('Generated-files manifest entries require an absolute cwd')
    if (cwdValid && (payload.entries.length > 0 || (payload.directories?.length ?? 0) > 0) && isWithin(home, cwd)) throw fail('Generated-files cwd is inside DSH_HOME')
  }
  if (payload.skipped !== undefined) {
    if (!Array.isArray(payload.skipped)) throw fail('Invalid generated-files skipped list')
    for (const item of payload.skipped) {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.path !== 'string'
          || item.path.length > 32768 || typeof item.reason !== 'string' || item.reason.length > 2048) throw fail('Invalid generated-files skipped record')
    }
  }
  const seen = new Set()
  const paths = new Set()
  const usedRoots = new Set()
  for (const entry of payload.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw fail('Invalid generated-files entry')
    const expectedKeys = ['id', 'path', 'name', 'bytes', 'sha256', 'payload', 'mode', 'stamp', ...(multi ? ['root'] : [])]
    if (Object.keys(entry).length !== expectedKeys.length || expectedKeys.some(key => !Object.hasOwn(entry, key))) throw fail('Generated-files entry has missing or unknown fields')
    const root = multi ? entry.root : cwd
    if (!roots.includes(root) || !absolutePath(entry.path) || !strictlyWithin(root, entry.path)) throw fail('Generated-file path is not strictly inside its work root')
    usedRoots.add(root)
    if (isWithin(home, entry.path)) throw fail('Generated-file path is inside DSH_HOME')
    if (typeof entry.id !== 'string' || entry.id !== hex(entry.path) || seen.has(entry.id)) throw fail('Invalid or duplicate generated-file id')
    seen.add(entry.id)
    paths.add(entry.path)
    if (typeof entry.name !== 'string' || entry.name !== basename(entry.path) || !text(entry.name)) throw fail('Invalid generated-file name')
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 0) throw fail('Invalid generated-file size')
    if (typeof entry.sha256 !== 'string' || !HASH.test(entry.sha256)) throw fail('Invalid generated-file hash')
    if (entry.payload !== entryPayload(entry)) throw fail('Generated-file payload path does not match its id')
    if (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) throw fail('Invalid generated-file mode')
    if (!validStamp(entry.stamp, entry.bytes)) throw fail('Invalid generated-file identity stamp')
  }
  const directories = payload.version >= 2 ? payload.directories : []
  const directoryIds = new Set()
  const directoryPaths = new Set()
  for (const entry of directories) {
    const expectedKeys = ['id', 'path', 'stamp', ...(multi ? ['root'] : [])]
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).length !== expectedKeys.length || !expectedKeys.every(key => Object.hasOwn(entry, key))) throw fail('Generated-files directory entry has missing or unknown fields')
    const root = multi ? entry.root : cwd
    if (!roots.includes(root) || !absolutePath(entry.path) || !strictlyWithin(root, entry.path)) throw fail('Generated directory path is not strictly inside its work root')
    usedRoots.add(root)
    if (isWithin(home, entry.path)) throw fail('Generated directory path is inside DSH_HOME')
    if (typeof entry.id !== 'string' || entry.id !== hex(entry.path) || directoryIds.has(entry.id) || directoryPaths.has(entry.path)) throw fail('Invalid or duplicate generated-directory id')
    if (!validIdentityStamp(entry.stamp, DIR_KEYS)) throw fail('Invalid generated-directory identity stamp')
    if (![...paths].some(path => strictlyWithin(entry.path, path))) throw fail(`Generated directory has no authorized file descendant: ${entry.path}`)
    directoryIds.add(entry.id)
    directoryPaths.add(entry.path)
  }
  for (const filePath of paths) if (directoryPaths.has(filePath)) throw fail('Generated-file path collides with a directory path')
  if (multi && roots.some(root => !usedRoots.has(root))) throw fail('Generated-files manifest has an unused work root')
  return { old: false, version: payload.version, entries: payload.entries, directories, cwd: cwdValid ? cwd : undefined, roots, home }
}

/** Validate all data and the complete non-polluted copy directory; undefined is a legacy backup. */
export async function validateGeneratedFiles(backupDir, generatedFiles, { home } = {}) {
  const state = await validateBackup(generatedFiles, home)
  if (state.old) return
  if (!isAbsolute(backupDir) || resolve(backupDir) !== backupDir) throw fail('Backup directory must be an absolute normalized path')
  await ensureBackupDirectory(backupDir)
  const generatedDir = join(backupDir, GENERATED_DIRECTORY)
  let info
  try { info = await lstat(generatedDir, { bigint: true }) }
  catch (error) {
    if (missing(error) && state.entries.length === 0) return
    throw fail('Generated-files copy directory is missing')
  }
  if (!info.isDirectory() || info.isSymbolicLink()) throw fail('Generated-files copy path is not a real directory')
  const currentUid = uid()
  if (currentUid !== undefined && info.uid !== currentUid) throw fail('Generated-files directory is not owned by the current user')
  const checked = await checkDirectories(generatedDir)
  const children = await readdir(generatedDir, { withFileTypes: true })
  const expectedNames = new Set(state.entries.map(entry => entry.id))
  if (children.length !== expectedNames.size || children.some(child => !expectedNames.has(child.name) || child.isSymbolicLink() || !child.isFile())) throw fail('Generated-files copy directory contains missing or unexpected entries')
  for (const entry of state.entries) {
    const result = await hashOpenFile(join(generatedDir, entry.id))
    if (result.bytes !== entry.bytes || result.sha256 !== entry.sha256) throw fail(`Generated-file backup copy failed verification: ${entry.id}`)
  }
  if (state.entries.length > 0 || state.directories.length > 0) {
    let refs
    try { refs = await readGeneratedReferences(backupDir, { home }) }
    catch (error) { throw fail(`Copied session logs could not authorize the generated-files manifest: ${String(error?.message ?? error)}`, 'GENERATED_FILES_INTEGRITY') }
    const multi = state.version === 3
    // Old archives used the header as the boundary. A switched single-root v2
    // instead needs path-specific evidence, just like every new v3 root.
    const legacyHeader = !multi && refs.cwd === state.cwd
    if (multi && refs.cwd !== (state.cwd ?? null)) throw fail('Generated-files cwd does not match the copied session header')
    if (!legacyHeader && state.roots.some(root => !refs.roots.includes(root))) throw fail('Generated-files work root is not recorded in the copied session logs')
    const presented = new Set(refs.presented)
    const created = new Map(refs.createdFiles.map(record => [record.path, record]))
    const writeProofs = new Map((refs.writeProofs ?? []).map(proof => [proof.path, proof]))
    const provenDirectories = new Map(refs.directories.map(record => [record.path, record]))
    for (const entry of state.entries) {
      if (!legacyHeader && !recordedRoot(refs.fileRoots, entry.path, multi ? entry.root : state.cwd)) throw fail(`Manifest path lacks matching work-root evidence: ${entry.path}`)
      const creation = created.get(entry.path)
      const createdIdentity = creation?.stamp && sameIdentityStamp(creation.stamp, identityStamp(entry.stamp, CREATED_FILE_KEYS), CREATED_FILE_KEYS)
      const restoredIdentity = creation?.restoredStamp && sameIdentityStamp(creation.restoredStamp, identityStamp(entry.stamp, CREATED_FILE_KEYS), CREATED_FILE_KEYS)
      const proof = writeProofs.get(entry.path)
      // Older archives verified only the initial write. Keep them readable,
      // but never accept the initial digest for a new capture after edits.
      const writeContentIdentity = [proof, proof?.initial].some(value => value && value.sha256 === entry.sha256 && value.bytes === entry.bytes)
      if (!presented.has(entry.path) && !createdIdentity && !restoredIdentity && !writeContentIdentity) {
        throw fail(`Manifest path lacks durable present or create provenance: ${entry.path}`)
      }
      // Input exclusions are current deletion policy, not archive integrity.
      // Older parsers admitted some inputs; their verified bytes stay restorable.
    }
    for (const directory of state.directories) {
      if (!legacyHeader && !recordedRoot(refs.directoryRoots, directory.path, multi ? directory.root : state.cwd)) throw fail(`Manifest directory lacks matching work-root evidence: ${directory.path}`)
      const proof = provenDirectories.get(directory.path)
      const createdIdentity = proof?.stamp && sameIdentityStamp(proof.stamp, directory.stamp, DIR_KEYS)
      const restoredIdentity = proof?.restoredStamp && sameIdentityStamp(proof.restoredStamp, directory.stamp, DIR_KEYS)
      if (!createdIdentity && !restoredIdentity) throw fail(`Manifest directory lacks durable creation provenance: ${directory.path}`)
    }
  }
  await unchangedDirectories(checked)
}

async function findPreviousCopy(path, previousBackups, home) {
  for (const previous of previousBackups) {
    if (!previous || typeof previous.path !== 'string' || !isAbsolute(previous.path) || ![1, 2, 3].includes(previous.generatedFiles?.version)) continue
    try {
      const oldDir = resolve(previous.path)
      await validateGeneratedFiles(oldDir, previous.generatedFiles, { home })
      const entry = previous.generatedFiles.entries.find(candidate => candidate.path === path)
      if (!entry) continue
      const copyPath = join(oldDir, entry.payload)
      const result = await hashOpenFile(copyPath)
      if (result.bytes === entry.bytes && result.sha256 === entry.sha256) return { entry, copyPath }
    } catch { /* Invalid or incomplete prior backups cannot authorize a new copy. */ }
  }
  return undefined
}

async function sourceIsSafePresent(path) {
  try {
    const directories = await checkDirectories(dirname(path))
    const info = await lstat(path, { bigint: true })
    assertOwnedRegular(info, `Prior generated source ${path}`)
    await unchangedDirectories(directories)
    return true
  } catch { return false }
}

function previousEntries(previousBackups) {
  return previousBackups.flatMap(previous => Array.isArray(previous?.generatedFiles?.entries)
    ? previous.generatedFiles.entries.filter(entry => typeof entry?.path === 'string')
    : [])
}

async function previousDirectoryEntries(previousBackups, home) {
  const found = new Map()
  for (const previous of previousBackups) {
    const payload = previous?.generatedFiles
    if (!previous || typeof previous.path !== 'string' || !isAbsolute(previous.path)
        || ![2, 3].includes(payload?.version) || !Array.isArray(payload.directories)) continue
    try {
      await validateGeneratedFiles(resolve(previous.path), payload, { home })
      for (const entry of payload.directories) if (!found.has(entry.path)) found.set(entry.path, entry)
    } catch { /* Damaged previous manifests cannot authorize directory restoration. */ }
  }
  return found
}

/** Capture explicitly delivered files and verified write-created files/directories. */
export async function captureGeneratedFiles(sourceSessionDir, preparedBackupDir, { home, previousBackups = [] } = {}) {
  return captureOutputs(sourceSessionDir, preparedBackupDir, { home, previousBackups })
}

// Only direct children of a real system temp directory may qualify outside
// the workspace. Inspect absence, never open, move or restore an external file.
export function trashSourceAbsent(path) {
  if (!absolutePath(path)) return false
  let current = parse(path).root
  try {
    for (const part of relative(current, path).split(sep)) {
      current = join(current, part)
      const info = lstatSync(current, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink()) return false
    }
  } catch (error) { return error.code === 'ENOENT' }
  return false
}

async function saveHistoryCopy(retained, row, content) {
  const target = join(retained, row.id)
  const checked = await checkDirectories(retained)
  const handle = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600)
  try {
    await handle.writeFile(content, 'utf8')
    await handle.sync()
  } finally { await handle.close() }
  await unchangedDirectories(checked)
  const saved = await hashOpenFile(target)
  if (saved.bytes !== row.bytes || saved.sha256 !== row.sha256) throw fail('Historical snapshot verification failed')
}

// Keep reviewed bytes separate from ordinary generated-file cleanup entries.
// Only trash can move a reviewed source with explicit version confirmation.
export async function captureTrashOutputs(sourceSessionDir, snapshotDir, { home, reviewed = [] }) {
  const changes = []
  const revealable = new Set()
  const expected = new Map(reviewed.map(row => [row.path, row]))
  const retained = snapshotDir && reviewed.length ? join(snapshotDir, 'retained') : null
  if (retained) await mkdir(retained, { mode: 0o700 })
  const target = retained ? join(snapshotDir, 'session') : snapshotDir
  const generatedFiles = await captureOutputs(sourceSessionDir, target, { home, previousBackups: [], changes, retained, expected, revealable })
  if (snapshotDir && changes.length !== reviewed.length) throw fail('Changed files no longer match the review', 'GENERATED_FILES_CHANGED')
  return { generatedFiles, changes, revealable }
}

async function captureOutputs(sourceSessionDir, preparedBackupDir, { home, previousBackups, changes, retained, expected, revealable }) {
  const inspectOnly = preparedBackupDir === null
  if (!Array.isArray(previousBackups)) throw fail('previousBackups must be an array')
  if (!inspectOnly && (!isAbsolute(preparedBackupDir) || resolve(preparedBackupDir) !== preparedBackupDir)) throw fail('Prepared backup directory must be an absolute normalized path')
  const dshHome = configuredHome(home)
  if (!inspectOnly) await ensureBackupDirectory(preparedBackupDir)
  if (inspectOnly && previousBackups.length) throw fail('Read-only inspection does not use previous backups')
  const prior = previousEntries(previousBackups)
  const priorDirectories = await previousDirectoryEntries(previousBackups, home)
  let logs
  let state
  const history = changes ? logHistory() : null
  try { ({ logs, state } = await scanReferences(sourceSessionDir, { home, history })) }
  catch (error) {
    if (error?.code === 'GENERATED_FILES_CHANGED') throw error
    if (prior.length) throw fail('Cannot replace the backup: prior generated files cannot be safely recaptured from the Session log', 'GENERATED_FILES_CHANGED')
    return { version: 2, cwd: null, entries: [], directories: [], skipped: [{ path: sourceSessionDir, reason: `Session log could not be safely scanned: ${String(error?.message ?? error)}` }] }
  }
  const cwd = state.cwd && absolutePath(state.cwd) ? state.cwd : null
  const payload = { version: 2, cwd, entries: [], directories: [], skipped: state.skipped }
  if (logs.length === 0) {
    if (prior.length) throw fail('Cannot replace the backup: Session logs are missing while prior generated files remain', 'GENERATED_FILES_CHANGED')
    return payload
  }
  if (state.roots.size === 0) {
    if (prior.length) throw fail('Cannot replace the backup: Session has no trustworthy cwd while prior generated files remain', 'GENERATED_FILES_CHANGED')
    for (const path of state.candidates.keys()) payload.skipped.push({ path, reason: 'Session header has no trustworthy absolute cwd' })
    return payload
  }
  const rootFor = (records, path) => [...(records.get(path) ?? [])]
    .filter(root => !isWithin(dshHome, root) && strictlyWithin(root, path))
    .sort((left, right) => right.length - left.length || left.localeCompare(right))[0]
  const refs = { paths: [...state.inputPaths], names: [...state.inputNames].filter(Boolean) }
  const reusedPaths = new Set()
  for (const path of [...state.candidates.keys()].sort()) {
    const root = rootFor(state.fileRoots, path)
    const temporary = !root && ['/private/tmp', '/tmp'].includes(dirname(path))
    if (!root && (!history || !temporary)) { payload.skipped.push({ path, reason: 'Generated path is outside its eligible event-time work root' }); continue }
    if (isWithin(dshHome, path)) { payload.skipped.push({ path, reason: 'Generated path is inside DSH_HOME' }); continue }
    const protectedReason = inputReason(path, refs)
    if (protectedReason) { payload.skipped.push({ path, reason: protectedReason }); continue }
    // Recorded path and root evidence suffice for reveal only.
    if (root && inspectOnly) revealable?.add(path)
    const version = history?.versions.get(path)
    const review = expected?.get(path)
    const unverifiedEdit = state.unverifiedEdits.has(path)
    const provenWrite = state.writeProofs.has(path) && !state.unverifiedCreatedPaths.has(path)
    const canRecover = !unverifiedEdit && version?.confirmed && provenWrite
    // Only an absent, in-root, recorded output can be omitted. A failed
    // stat, a link, an input or an incomplete creation record never qualifies.
    const canOmit = root && !state.unverifiedCreatedPaths.has(path)
      && (provenWrite || state.createdFiles.get(path) || state.presented.has(path))
    if (history && logs.length === 1 && (canRecover || canOmit)
        && (inspectOnly || review?.history) && trashSourceAbsent(path)) {
      if (!canRecover) {
        if (!inspectOnly && review?.history !== 'unavailable') throw fail('Missing file review changed', 'GENERATED_FILES_CHANGED')
        changes.push({ id: hex(path), path, history: 'unavailable', reason: unverifiedEdit ? 'edit-sequence' : 'no-verified-copy',
          logStamp: stampOf(await lstat(logs[0], { bigint: true })) })
        continue
      }
      const row = { id: hex(path), path, ...contentProof(version.content), history: temporary ? 'outside' : 'missing' }
      if (!inspectOnly) {
        if (row.history !== review.history || row.sha256 !== review.sha256 || row.bytes !== review.bytes) {
          throw fail('Reviewed session history changed', 'GENERATED_FILES_CHANGED')
        }
        await saveHistoryCopy(retained, row, version.content)
      }
      changes.push(row)
      continue
    }
    // Never infer the final bytes from an incomplete edit history. Only the
    // trash review can bind a fresh hash and stamp to a proven native creation.
    const proof = state.writeProofs.get(path)
    if (unverifiedEdit && !(history && logs.length === 1 && root && provenWrite
        && history.creations.get(path) === (proof.initial ?? proof) && (inspectOnly || review))) {
      payload.skipped.push({ path, reason: 'Cannot verify the recorded edit sequence' })
      continue
    }
    if (review?.history) throw fail('Reviewed historical source changed', 'GENERATED_FILES_CHANGED')
    if (!root) { payload.skipped.push({ path, reason: 'Generated path is outside its eligible event-time work root' }); continue }
    let captured
    try {
      const directories = await checkDirectories(dirname(path))
      const info = await lstat(path, { bigint: true })
      assertOwnedRegular(info, `Generated source ${path}`)
      if (!state.presented.has(path)) {
        const created = state.createdFiles.get(path)
        const restored = state.restoreFiles.get(path)?.restoredStamp
        if (!createdFileIdentity(info, created) && !createdFileIdentity(info, restored) && proof === undefined) {
          throw fail('Write/create provenance does not match the current file identity')
        }
      }
      await unchangedDirectories(directories)
      captured = { info, stamp: stampOf(info) }
    } catch (error) {
      if (missing(error)) {
        const old = await findPreviousCopy(path, previousBackups, home)
        if (old) {
          const destination = await backupDestination(preparedBackupDir, old.entry.id, true)
          const copied = await hashOpenFile(old.copyPath, { streamTo: { path: destination.path, mode: 0o600 } })
          if (copied.bytes !== old.entry.bytes || copied.sha256 !== old.entry.sha256) throw fail('Prior generated-file copy changed while being reused')
          payload.entries.push({ ...old.entry, root, payload: `${GENERATED_DIRECTORY}/${old.entry.id}` })
          reusedPaths.add(path)
        } else payload.skipped.push({ path, reason: 'Generated source is missing and no valid prior copy exists' })
      } else payload.skipped.push({ path, reason: String(error?.message ?? error) })
      continue
    }
    const id = hex(path)
    if (review && (!proof || review.original !== proof.sha256 || review.originalBytes !== proof.bytes)) {
      throw fail('Reviewed write evidence changed', 'GENERATED_FILES_CHANGED')
    }
    const destination = inspectOnly ? undefined : review ? { path: join(retained, id) } : await backupDestination(preparedBackupDir, id, true)
    try {
      const copied = await hashOpenFile(path, { expectedStamp: review?.stamp ?? captured.stamp, ...(destination && { streamTo: { path: destination.path, mode: 0o600 } }) })
      if (review && (review.sha256 !== copied.sha256 || review.bytes !== copied.bytes)) throw fail('Reviewed source changed')
      if (proof !== undefined && (unverifiedEdit || copied.bytes !== proof.bytes || copied.sha256 !== proof.sha256)) {
        if (changes && (inspectOnly || review)) {
          changes.push({ id, path, bytes: copied.bytes, sha256: copied.sha256, stamp: copied.stamp,
            originalBytes: proof.bytes, original: proof.sha256, ...(unverifiedEdit && { reason: 'edit-sequence' }) })
          continue
        }
        if (destination) await unlink(destination.path).catch(() => {})
        payload.skipped.push({ path, reason: 'Write/create content does not match the current file content' })
        continue
      }
      payload.entries.push({
        id, path, root, name: basename(path), bytes: copied.bytes, sha256: copied.sha256,
        payload: `${GENERATED_DIRECTORY}/${id}`, mode: Number(captured.info.mode & 0o777n), stamp: copied.stamp,
      })
    } catch (error) {
      throw fail(`Generated source changed or could not be copied; aborting backup: ${path}: ${String(error?.message ?? error)}`, 'GENERATED_FILES_CHANGED')
    }
  }
  const capturedPaths = new Set(payload.entries.map(entry => entry.path))
  for (const entry of prior) {
    if (capturedPaths.has(entry.path)) continue
    if (state.createdPaths.has(entry.path) && !state.presented.has(entry.path) && !reusedPaths.has(entry.path)) {
      throw fail(`Cannot replace the backup: created source identity changed and prior payload is the only verified copy for ${entry.path}`, 'GENERATED_FILES_CHANGED')
    }
    if (typeof entry.path !== 'string' || !absolutePath(entry.path) || isWithin(dshHome, entry.path)
        || !(await sourceIsSafePresent(entry.path))) {
      throw fail(`Cannot replace the backup: prior generated-file payload is the only safe copy for ${String(entry.path)}`, 'GENERATED_FILES_CHANGED')
    }
  }
  const directoryCandidates = new Map(state.directories)
  for (const [path, entry] of priorDirectories) if (!directoryCandidates.has(path)) directoryCandidates.set(path, entry)
  for (const [path] of [...directoryCandidates].sort(([left], [right]) => left.localeCompare(right))) {
    const root = rootFor(state.directoryRoots, path)
    if (!root || isWithin(dshHome, path)) {
      payload.skipped.push({ path, reason: 'Created directory is outside its eligible event-time work root' })
      continue
    }
    if (![...capturedPaths].some(file => strictlyWithin(path, file))) continue
    if (inspectOnly) revealable?.add(path)
    try {
      const checked = await checkDirectories(dirname(path))
      const info = await lstat(path, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink()) throw fail('Recorded generated directory is not a real directory')
      const currentUid = uid()
      if (currentUid !== undefined && info.uid !== currentUid) throw fail('Recorded generated directory is not owned by the current user')
      const currentStamp = directoryStamp(info)
      const original = state.directories.get(path)?.stamp
      const restored = state.restoreDirectories.get(path)?.restoredStamp
      const previous = priorDirectories.get(path)?.stamp
      if (![original, restored, previous].some(stamp => stamp && sameDirectory(info, stamp))) {
        throw fail('Created-directory identity changed after the recorded write')
      }
      await unchangedDirectories(checked)
      payload.directories.push({ id: hex(path), path, root, stamp: currentStamp })
    } catch (error) {
      if (missing(error) && priorDirectories.has(path)
          && [...reusedPaths].some(file => strictlyWithin(path, file))) {
        payload.directories.push({ ...priorDirectories.get(path), root })
      } else {
        payload.skipped.push({ path, reason: String(error?.message ?? error) })
      }
    }
  }
  const roots = [...new Set([...payload.entries, ...payload.directories].map(entry => entry.root))].sort()
  if (roots.length > 1) {
    payload.version = 3
    payload.roots = roots
  } else {
    payload.cwd = roots[0] ?? cwd
    for (const entry of [...payload.entries, ...payload.directories]) delete entry.root
  }
  if (!inspectOnly && (payload.entries.length > 0 || payload.directories.length > 0)) await validateGeneratedFiles(preparedBackupDir, payload, { home })
  return payload
}

async function readBackupEntry(backupDir, entry) {
  const path = join(backupDir, entry.payload)
  const result = await hashOpenFile(path)
  if (result.bytes !== entry.bytes || result.sha256 !== entry.sha256) throw fail(`Backup copy failed verification: ${entry.id}`)
  return path
}

async function targetState(path, entry) {
  const { checked, missingPaths } = await inspectDirectoryChain(dirname(path))
  if (missingPaths.length) return { exists: false, checked, missingPaths }
  try {
    const info = await lstat(path, { bigint: true })
    assertOwnedRegular(info, `Restore target ${path}`)
    const result = await hashOpenFile(path)
    return { exists: true, identical: result.bytes === entry.bytes && result.sha256 === entry.sha256, info, checked, missingPaths: [] }
  } catch (error) {
    if (missing(error)) return { exists: false, checked, missingPaths: [] }
    throw error
  }
}

/** Restore verified copies without overwriting; rollback only removes files/directories created here. */
export async function restoreGeneratedFiles(backupDir, payload, { home, prepareRollback } = {}) {
  if (prepareRollback !== undefined && typeof prepareRollback !== 'function') throw fail('prepareRollback must be a function', 'GENERATED_FILES_INVALID')
  if (payload === undefined) return { restored: 0, existing: 0, directoriesRestored: 0, directoriesExisting: 0, receipt: undefined, rollback: async () => {} }
  await validateGeneratedFiles(backupDir, payload, { home })
  const state = await validateBackup(payload, home)
  if (state.entries.length === 0 && state.directories.length === 0) return { restored: 0, existing: 0, directoriesRestored: 0, directoriesExisting: 0, receipt: undefined, rollback: async () => {} }
  const refs = await readGeneratedReferences(backupDir, { home })
  const refFiles = new Map(refs.createdFiles.map(record => [record.path, record]))
  const refDirectories = new Map(refs.directories.map(record => [record.path, record]))
  const targets = []
  const dirsNeeded = new Set()
  const directoryStates = new Map()
  for (const entry of state.directories) {
    const { checked, missingPaths } = await inspectDirectoryChain(entry.path)
    if (missingPaths.length > 0) {
      for (const missingPath of missingPaths) dirsNeeded.add(missingPath)
      dirsNeeded.add(entry.path)
      directoryStates.set(entry.path, { exists: false, checked })
      continue
    }
    try {
      const info = await lstat(entry.path, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink()) throw fail(`Unsafe restore directory: ${entry.path}`)
      const ref = refDirectories.get(entry.path)
      const matches = sameDirectory(info, entry.stamp) || (ref?.restoredStamp && sameDirectory(info, ref.restoredStamp))
      if (!matches) throw fail(`Restore conflict: generated directory identity differs: ${entry.path}`, 'GENERATED_FILES_CONFLICT')
      directoryStates.set(entry.path, { exists: true, info, checked })
    } catch (error) {
      if (missing(error)) {
        dirsNeeded.add(entry.path)
        directoryStates.set(entry.path, { exists: false, checked })
      } else throw error
    }
  }
  for (const entry of state.entries) {
    if (isWithin(state.home, entry.path)) throw fail(`Restore target is inside DSH_HOME: ${entry.path}`)
    const source = await readBackupEntry(backupDir, entry)
    const checked = await targetState(entry.path, entry)
    if (checked.exists && !checked.identical) throw fail(`Restore conflict: target already exists with different content: ${entry.path}`, 'GENERATED_FILES_CONFLICT')
    if (!checked.exists) for (const directory of checked.missingPaths) dirsNeeded.add(directory)
    targets.push({ entry, source, checked })
  }
  const createdFiles = []
  const createdDirs = []
  const completedFiles = new Set()
  const completedDirs = new Set()
  const rollbackTicket = async path => {
    if (prepareRollback === undefined) return undefined
    // This must be fresh at rollback time, after any later restore checkpoint.
    const ticket = await prepareRollback(path)
    if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) throw fail('Invalid rollback reference ticket')
    if (ticket.reason) throw fail(String(ticket.reason?.reason ?? ticket.reason))
    if (typeof ticket.check !== 'function') throw fail('Rollback reference ticket has no synchronous check')
    return ticket
  }
  const rollbackNow = async () => {
    const errors = []
    const retained = (created, kind, error) => {
      // Legacy callers retain changed/uncertain objects silently, as before.
      if (prepareRollback !== undefined) errors.push(Object.assign(
        fail(`Generated rollback retained ${created.path}: ${String(error?.message ?? error)}`, 'GENERATED_FILES_ROLLBACK_BLOCKED'),
        { path: created.path, kind, cause: error },
      ))
    }
    for (const created of [...createdFiles].reverse()) {
      if (completedFiles.has(created)) continue
      let checkingReferences = true
      try {
        const ticket = await rollbackTicket(created.path)
        checkingReferences = false
        const dirs = await checkDirectories(dirname(created.path))
        const info = await lstat(created.path, { bigint: true })
        assertOwnedRegular(info, `Generated rollback file ${created.path}`)
        if (!sameStamp(info, created.stamp)) throw fail('Restored file identity changed before rollback')
        const now = await hashOpenFile(created.path)
        if (now.sha256 !== created.sha256 || now.bytes !== created.bytes) throw fail('Restored file content changed before rollback')
        await unchangedDirectories(dirs)
        unchangedDirectoriesSync(dirs)
        const final = lstatSync(created.path, { bigint: true })
        assertOwnedRegular(final, `Generated rollback file ${created.path}`)
        if (!sameStamp(final, created.stamp)) throw fail('Restored file identity changed at the rollback boundary')
        checkingReferences = true
        ticket?.check()
        checkingReferences = false
        unlinkSync(created.path)
        completedFiles.add(created)
      } catch (error) {
        if (!checkingReferences && missing(error)) completedFiles.add(created)
        else retained(created, 'file', error)
      }
    }
    for (const created of [...createdDirs].reverse()) {
      if (completedDirs.has(created)) continue
      let checkingReferences = true
      try {
        const ticket = await rollbackTicket(created.path)
        checkingReferences = false
        const dirs = await checkDirectories(dirname(created.path))
        const info = await lstat(created.path, { bigint: true })
        if (!info.isDirectory() || info.isSymbolicLink() || !sameDirectoryIdentity(info, created.stamp)) throw fail('Restored directory identity changed before rollback')
        const currentUid = uid()
        if (currentUid !== undefined && info.uid !== currentUid) throw fail('Restored directory ownership changed before rollback')
        await unchangedDirectories(dirs)
        unchangedDirectoriesSync(dirs)
        const final = lstatSync(created.path, { bigint: true })
        if (!final.isDirectory() || final.isSymbolicLink() || !sameDirectoryIdentity(final, created.stamp)) throw fail('Restored directory identity changed at the rollback boundary')
        if (currentUid !== undefined && final.uid !== currentUid) throw fail('Restored directory ownership changed at the rollback boundary')
        checkingReferences = true
        ticket?.check()
        checkingReferences = false
        rmdirSync(created.path)
        completedDirs.add(created)
      } catch (error) {
        if (!checkingReferences && missing(error)) completedDirs.add(created)
        else retained(created, 'directory', error)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'Generated restore rollback retained protected or uncertain paths')
  }
  let rollbackQueue = Promise.resolve()
  const rollback = () => {
    const operation = rollbackQueue.then(rollbackNow)
    rollbackQueue = operation.catch(() => {})
    return operation
  }
  try {
    for (const directory of [...dirsNeeded].sort((a, b) => a.length - b.length)) {
      const parentDirs = await checkDirectories(dirname(directory))
      let made = false
      try { await mkdir(directory, { mode: 0o700 }); made = true }
      catch (error) { if (error?.code !== 'EEXIST') throw error }
      const info = await lstat(directory, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink()) throw fail(`Unsafe restore directory: ${directory}`)
      const currentUid = uid()
      if (currentUid !== undefined && info.uid !== currentUid) throw fail(`Restore directory is not owned by current user: ${directory}`)
      if (made) createdDirs.push({ path: directory, stamp: directoryStamp(info) })
      await unchangedDirectories(parentDirs)
    }
    let restored = 0
    let existing = 0
    for (const { entry, source, checked } of targets) {
      if (checked.exists) { existing += 1; continue }
      const dirs = await checkDirectories(dirname(entry.path))
      const copied = await hashOpenFile(source, { streamTo: { path: entry.path, mode: entry.mode } })
      if (copied.bytes !== entry.bytes || copied.sha256 !== entry.sha256) throw fail(`Restored file failed verification: ${entry.path}`)
      const info = await lstat(entry.path, { bigint: true })
      assertOwnedRegular(info, `Restored file ${entry.path}`)
      createdFiles.push({ path: entry.path, stamp: stampOf(info), sha256: entry.sha256, bytes: entry.bytes })
      const final = await hashOpenFile(entry.path)
      if (final.bytes !== entry.bytes || final.sha256 !== entry.sha256) throw fail(`Restored file failed content verification: ${entry.path}`)
      await unchangedDirectories(dirs)
      restored += 1
    }
    for (const { entry, checked } of targets) {
      const info = await lstat(entry.path, { bigint: true })
      assertOwnedRegular(info, `Restore target ${entry.path}`)
      const final = await hashOpenFile(entry.path)
      if (final.bytes !== entry.bytes || final.sha256 !== entry.sha256) throw fail(`Restore target changed before completion: ${entry.path}`, 'GENERATED_FILES_CHANGED')
      if (checked.exists && !sameStamp(info, stampOf(checked.info))) throw fail(`Existing restore target identity changed: ${entry.path}`, 'GENERATED_FILES_CHANGED')
      if (!checked.exists) {
        const created = createdFiles.find(item => item.path === entry.path)
        if (!created || !sameStamp(info, created.stamp)) throw fail(`New restore target identity changed: ${entry.path}`, 'GENERATED_FILES_CHANGED')
      }
    }
    for (const directory of state.directories) {
      const info = await lstat(directory.path, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink()) throw fail(`Restored directory changed before completion: ${directory.path}`, 'GENERATED_FILES_CHANGED')
      const before = directoryStates.get(directory.path)
      if (before?.exists && !sameDirectory(info, directoryStamp(before.info))) throw fail(`Existing restore directory identity changed: ${directory.path}`, 'GENERATED_FILES_CHANGED')
      if (!before?.exists) {
        const created = createdDirs.find(item => item.path === directory.path)
        if (!created || !sameDirectoryIdentity(info, created.stamp)) throw fail(`New restore directory identity changed: ${directory.path}`, 'GENERATED_FILES_CHANGED')
      }
    }
    const filesReceipt = []
    for (const created of createdFiles) {
      const entry = state.entries.find(item => item.path === created.path)
      const proof = refFiles.get(created.path)
      if (!entry || !validIdentityStamp(proof?.stamp, CREATED_FILE_KEYS)) continue
      filesReceipt.push({
        path: entry.path,
        ...(state.version === 3 ? { root: entry.root } : {}),
        originStamp: proof.stamp,
        sourceStamp: identityStamp(entry.stamp, CREATED_FILE_KEYS),
        sourceSha256: entry.sha256,
        restoredStamp: identityStamp(created.stamp, CREATED_FILE_KEYS),
      })
    }
    const directoriesReceipt = []
    for (const directory of state.directories) {
      const created = createdDirs.find(item => item.path === directory.path)
      const proof = refDirectories.get(directory.path)
      if (!created || !validIdentityStamp(proof?.stamp, DIR_KEYS)) continue
      directoriesReceipt.push({
        path: directory.path,
        ...(state.version === 3 ? { root: directory.root } : {}),
        originStamp: proof.stamp,
        sourceStamp: directory.stamp,
        restoredStamp: created.stamp,
      })
    }
    const receipt = filesReceipt.length > 0 || directoriesReceipt.length > 0
      ? state.version === 3
        ? { version: 2, cwd: refs.cwd, roots: [...new Set([...filesReceipt, ...directoriesReceipt].map(item => item.root))].sort(), files: filesReceipt, directories: directoriesReceipt }
        : { version: 1, cwd: state.cwd, files: filesReceipt, directories: directoriesReceipt }
      : undefined
    return {
      restored, existing,
      directoriesRestored: state.directories.filter(directory => !directoryStates.get(directory.path)?.exists).length,
      directoriesExisting: state.directories.filter(directory => directoryStates.get(directory.path)?.exists).length,
      receipt, rollback,
    }
  } catch (error) {
    try { await rollback() }
    catch (rollbackError) { throw new AggregateError([error, rollbackError], 'Generated restore failed and rollback retained paths') }
    throw error
  }
}

async function inspectSource(entry) {
  try {
    const directories = await checkDirectories(dirname(entry.path))
    const info = await lstat(entry.path, { bigint: true })
    assertOwnedRegular(info, `Presented file ${entry.path}`)
    const result = await hashOpenFile(entry.path)
    await unchangedDirectories(directories)
    return { exists: true, safe: true, info, ...result }
  } catch (error) {
    if (missing(error)) return { exists: false, safe: false, reason: 'Presented source file is missing' }
    return { exists: true, safe: false, reason: String(error?.message ?? error) }
  }
}

/** Describe both the live source and its validated backup copy; only matching sources are mutable. */
export async function describeGeneratedFiles(backupDir, payload, { home } = {}) {
  if (payload === undefined) return []
  await validateGeneratedFiles(backupDir, payload, { home })
  const state = await validateBackup(payload, home)
  const refs = await readGeneratedReferences(backupDir, { home })
  const result = []
  for (const entry of state.entries) {
    const backupPath = resolve(backupDir, entry.payload)
    const source = await inspectSource(entry)
    const matches = source.safe && sameStamp(source.info, entry.stamp) && source.bytes === entry.bytes && source.sha256 === entry.sha256
    const protection = inputReason(entry.path, refs.inputs)
    const status = matches ? 'backed-up' : source.exists ? 'changed' : 'backup-only'
    result.push({
      id: hex(entry.path), name: entry.name, kind: 'delivered',
      bytes: source.safe ? source.bytes : entry.bytes,
      sha256: source.safe ? source.sha256 : entry.sha256,
      sourcePath: entry.path, paths: source.safe ? [entry.path, backupPath] : [backupPath],
      available: true, status, readOnly: !matches || Boolean(protection),
      ...(protection ? { reason: protection } : matches ? {} : { reason: source.reason ?? (source.exists ? 'Source identity or content changed after backup' : 'Original source is missing; backup copy remains available') }),
    })
  }
  for (const entry of state.directories) {
    let exists = false
    let matches = false
    let reason
    try {
      const checked = await checkDirectories(dirname(entry.path))
      const info = await lstat(entry.path, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink()) throw fail('Generated directory is no longer a real directory')
      const currentUid = uid()
      if (currentUid !== undefined && info.uid !== currentUid) throw fail('Generated directory is not owned by the current user')
      exists = true
      matches = sameDirectory(info, entry.stamp)
      await unchangedDirectories(checked)
      if (!matches) reason = 'Directory identity changed after backup'
    } catch (error) {
      if (missing(error)) reason = 'Original directory is missing; only provenance metadata remains'
      else { exists = true; reason = String(error?.message ?? error) }
    }
    result.push({
      id: entry.id, name: basename(entry.path), kind: 'generated-directory', bytes: 0,
      sourcePath: entry.path, paths: [entry.path], available: true,
      status: matches ? 'backed-up' : exists ? 'changed' : 'backup-only', readOnly: true,
      reason: reason ?? 'Directory provenance has no standalone backup payload; cleanup only attempts non-recursive removal after authorized descendants are handled',
    })
  }
  return result
}

/** A proven reference is normal retention; unverified checks must remain failures. */
export function recordGeneratedRetention(result, entry, protection) {
  if (!['shared-reference', 'user-input-reference'].includes(protection?.code)
      || !text(protection.sessionId) || !text(protection.reason)) return false
  result.retained += 1
  if (entry.kind === 'directory') result.directoriesRetained = (result.directoriesRetained ?? 0) + 1
  const details = result.retainedDetails ??= []
  details.push({
    id: entry.id, path: entry.path, code: protection.code, sessionId: protection.sessionId,
    reason: protection.reason, ...(entry.kind === 'directory' ? { kind: 'directory' } : {}),
  })
  return true
}

async function prepareProtection(protect, path) {
  if (typeof protect?.prepare === 'function') {
    const ticket = await protect.prepare(path)
    if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)
        || (ticket.check !== undefined && typeof ticket.check !== 'function')) throw fail('Invalid prepared reference-protection ticket')
    return ticket
  }
  // Legacy callbacks still check reasons, but cannot promise a stable live snapshot.
  return { reason: typeof protect === 'function' ? await protect(path) : undefined }
}

/** Remove only original sources that still match both the recorded identity and hash. */
export async function cleanupGeneratedFiles(backupDir, payload, { home, protect, ids, preflight = false, plannedPaths, verifyBackup, trashItem } = {}) {
  const result = { removed: 0, bytes: 0, retained: 0, directoriesRemoved: 0, directoriesRetained: 0, failed: [] }
  if (payload === undefined) return result
  try {
    await validateGeneratedFiles(backupDir, payload, { home })
    await validateBackup(payload, home)
  } catch (error) {
    const entries = Array.isArray(payload?.entries) ? payload.entries : []
    const directories = Array.isArray(payload?.directories) ? payload.directories : []
    for (const entry of entries) result.failed.push({ id: typeof entry?.id === 'string' ? entry.id : '', path: typeof entry?.path === 'string' ? entry.path : '', reason: String(error?.message ?? error) })
    for (const entry of directories) result.failed.push({ id: typeof entry?.id === 'string' ? entry.id : '', path: typeof entry?.path === 'string' ? entry.path : '', reason: String(error?.message ?? error), kind: 'directory' })
    return result
  }
  const state = await validateBackup(payload, home)
  const refs = await readGeneratedReferences(backupDir, { home })
  const inputProtection = path => {
    const reason = inputReason(path, refs.inputs)
    return reason && refs.sessionId ? { code: 'user-input-reference', sessionId: refs.sessionId, reason } : reason
  }
  let selected = state.entries
  let selectedDirectories = state.directories
  if (ids !== undefined) {
    if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !HASH.test(id))) {
      return { ...result, failed: [{ id: '', path: '', reason: 'ids must be an array of generated file or directory ids' }] }
    }
    const requested = new Set(ids)
    const fileIds = new Set(state.entries.map(entry => entry.id))
    const directoryIds = new Set(state.directories.map(entry => entry.id))
    for (const id of requested) if (!fileIds.has(id) && !directoryIds.has(id)) result.failed.push({ id, path: '', reason: 'Selected generated-file id is not in the manifest' })
    selected = state.entries.filter(entry => requested.has(entry.id))
    selectedDirectories = state.directories.filter(entry => requested.has(entry.id))
  }
  for (const entry of selected) {
    try {
      const ownInput = inputProtection(entry.path)
      if (ownInput) {
        if (recordGeneratedRetention(result, entry, ownInput)) continue
        result.retained += 1
        result.failed.push({ id: entry.id, path: entry.path, reason: String(ownInput?.reason ?? ownInput) })
        continue
      }
      if (isWithin(state.home, entry.path)) {
        result.retained += 1
        result.failed.push({ id: entry.id, path: entry.path, reason: 'Source path is inside DSH_HOME' })
        continue
      }
      const firstDirectories = await checkDirectories(dirname(entry.path))
      const firstInfo = await lstat(entry.path, { bigint: true })
      assertOwnedRegular(firstInfo, `Presented file ${entry.path}`)
      if (!sameStamp(firstInfo, entry.stamp)) {
        result.retained += 1
        result.failed.push({ id: entry.id, path: entry.path, reason: 'Source identity changed after capture' })
        continue
      }
      const first = await hashOpenFile(entry.path, { expectedStamp: entry.stamp })
      if (first.bytes !== entry.bytes || first.sha256 !== entry.sha256) {
        result.retained += 1
        result.failed.push({ id: entry.id, path: entry.path, reason: 'Source content changed after capture' })
        continue
      }
      const { reason } = await prepareProtection(protect, entry.path)
      if (reason) {
        if (recordGeneratedRetention(result, entry, reason)) continue
        result.retained += 1
        result.failed.push({ id: entry.id, path: entry.path, reason: String(reason?.reason ?? reason) })
        continue
      }
      // Keep the final scan's synchronous ticket through every asynchronous file check.
      const ticket = await prepareProtection(protect, entry.path)
      const finalReason = ticket.reason
      if (finalReason) {
        if (recordGeneratedRetention(result, entry, finalReason)) continue
        result.retained += 1
        result.failed.push({ id: entry.id, path: entry.path, reason: String(finalReason?.reason ?? finalReason) })
        continue
      }
      const finalDirectories = await checkDirectories(dirname(entry.path))
      const finalInfo = await lstat(entry.path, { bigint: true })
      assertOwnedRegular(finalInfo, `Presented file ${entry.path}`)
      if (!sameStamp(finalInfo, entry.stamp)) throw fail('Source identity changed before unlink')
      const final = await hashOpenFile(entry.path, { expectedStamp: entry.stamp })
      if (final.bytes !== entry.bytes || final.sha256 !== entry.sha256) throw fail('Source content changed before unlink')
      await unchangedDirectories(firstDirectories)
      await unchangedDirectories(finalDirectories)
      if (preflight) await access(dirname(entry.path), constants.W_OK | constants.X_OK)
      // Parent checks above yield; recheck parents and source after the last yield.
      unchangedDirectoriesSync(finalDirectories)
      const atDelete = lstatSync(entry.path, { bigint: true })
      assertOwnedRegular(atDelete, `Presented file ${entry.path}`)
      if (!sameStamp(atDelete, entry.stamp)) throw fail('Source identity changed at the unlink boundary')
      // No await may separate filesystem/reference/backup checks from deletion.
      ticket.check?.()
      if (preflight) { result.ready = (result.ready ?? 0) + 1; continue }
      verifyBackup?.()
      if (typeof trashItem === 'function') await trashItem(entry.path, { expected: atDelete })
      else throw fail('A Trash adapter is required to remove generated files; the source was retained', 'GENERATED_FILES_TRASH_UNAVAILABLE')
      result.removed += 1
      result.bytes += entry.bytes
    } catch (error) {
      if (missing(error)) continue
      result.retained += 1
      result.failed.push({ id: entry.id, path: entry.path, reason: String(error?.message ?? error) })
    }
  }
  for (const entry of selectedDirectories.sort((left, right) => right.path.length - left.path.length)) {
    const retain = reason => {
      if (recordGeneratedRetention(result, { ...entry, kind: 'directory' }, reason)) return
      result.retained += 1
      result.directoriesRetained += 1
      result.failed.push({ id: entry.id, path: entry.path, reason: String(reason?.reason ?? reason), kind: 'directory' })
    }
    try {
      const ownInput = inputProtection(entry.path)
      if (ownInput) { retain(ownInput); continue }
      if (isWithin(state.home, entry.path)) { retain('Directory path is inside DSH_HOME'); continue }
      const receiptStamp = refs.directories.find(record => record.path === entry.path)?.restoredStamp
      const expectedIdentity = receiptStamp && sameIdentityStamp(receiptStamp, entry.stamp, DIR_KEYS) ? receiptStamp : entry.stamp
      const firstDirectories = await checkDirectories(dirname(entry.path))
      let firstInfo
      try { firstInfo = await lstat(entry.path, { bigint: true }) }
      catch (error) { if (missing(error)) continue; throw error }
      if (!firstInfo.isDirectory() || firstInfo.isSymbolicLink() || !sameDirectoryIdentity(firstInfo, expectedIdentity)) {
        retain('Directory identity changed after capture')
        continue
      }
      const currentUid = uid()
      if (currentUid !== undefined && firstInfo.uid !== currentUid) {
        retain('Directory is not owned by the current user')
        continue
      }
      const { reason } = await prepareProtection(protect, entry.path)
      if (reason) { retain(reason); continue }
      const ticket = await prepareProtection(protect, entry.path)
      const finalReason = ticket.reason
      if (finalReason) { retain(finalReason); continue }
      const finalDirectories = await checkDirectories(dirname(entry.path))
      const finalInfo = await lstat(entry.path, { bigint: true })
      if (!finalInfo.isDirectory() || finalInfo.isSymbolicLink() || !sameDirectoryIdentity(finalInfo, expectedIdentity)) {
        retain('Directory identity changed before removal')
        continue
      }
      if (currentUid !== undefined && finalInfo.uid !== currentUid) {
        retain('Directory ownership changed before removal')
        continue
      }
      const children = await readdir(entry.path)
      const planned = plannedPaths ?? new Set([...selected, ...selectedDirectories].map(item => item.path))
      if (children.some(name => !preflight || !planned.has(join(entry.path, name)))) {
        retain('Directory contains unowned or retained entries; no recursive cleanup was attempted'); continue
      }
      await unchangedDirectories(firstDirectories)
      await unchangedDirectories(finalDirectories)
      if (preflight) await access(dirname(entry.path), constants.W_OK | constants.X_OK)
      unchangedDirectoriesSync(finalDirectories)
      const atDelete = lstatSync(entry.path, { bigint: true })
      if (!atDelete.isDirectory() || atDelete.isSymbolicLink() || !sameDirectoryIdentity(atDelete, expectedIdentity)) throw fail('Directory identity changed at the rmdir boundary')
      if (currentUid !== undefined && atDelete.uid !== currentUid) throw fail('Directory ownership changed at the rmdir boundary')
      ticket.check?.()
      if (preflight) { result.ready = (result.ready ?? 0) + 1; continue }
      verifyBackup?.()
      if (typeof trashItem === 'function') await trashItem(entry.path, { expected: atDelete })
      else throw fail('A Trash adapter is required to remove generated directories; the directory was retained', 'GENERATED_FILES_TRASH_UNAVAILABLE')
      result.removed += 1
      result.directoriesRemoved += 1
    } catch (error) {
      if (missing(error)) continue
      retain(error?.code === 'ENOTEMPTY' || error?.code === 'EEXIST'
        ? 'Directory is not empty; no recursive cleanup was attempted'
        : String(error?.message ?? error))
    }
  }
  return result
}
