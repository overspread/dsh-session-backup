/** Read-only session-deletion plans. No backup, ledger or filesystem writes live here. */
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

const NOFOLLOW = constants.O_NOFOLLOW ?? 0
const stampKeys = ['dev', 'ino', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
const directoryKeys = ['dev', 'ino', 'mode']
const stamp = (info, keys = stampKeys) => keys.map(key => String(info[key])).join(':')
const absent = error => ['ENOENT', 'ENOTDIR'].includes(error?.code)
const reasonOf = error => String(error?.message ?? error)
const within = (root, path) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
export const previewStale = message => Object.assign(new Error(message ?? 'The deletion preview changed or expired; refresh it and confirm again'), {
  code: 'session-backup/preview-stale', status: 409,
})

/** lstat every ancestor, hash through O_NOFOLLOW, and prove both names stayed stable. */
export async function inspectDeletionPath(path) {
  if (typeof path !== 'string' || !isAbsolute(path) || resolve(path) !== path) {
    return { path, state: 'unknown', reason: 'Original path is not absolute and normalized' }
  }
  try {
    const checked = []
    const root = parse(path).root
    let current = root
    for (const part of ['', ...relative(root, dirname(path)).split(sep).filter(Boolean)]) {
      if (part) current = join(current, part)
      const info = await lstat(current, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`Unsafe ancestor: ${current}`)
      checked.push([current, stamp(info, directoryKeys)])
    }
    const before = await lstat(path, { bigint: true })
    if (before.isSymbolicLink() || (!before.isFile() && !before.isDirectory())) throw new Error('Original path is not a regular file or directory')
    if (typeof process.getuid === 'function' && before.uid !== BigInt(process.getuid())) throw new Error('Original path is not owned by the current user')
    if (before.size < 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Original size exceeds a safe integer')
    let sha256
    if (before.isFile()) {
      const handle = await open(path, constants.O_RDONLY | NOFOLLOW)
      try {
        if (stamp(await handle.stat({ bigint: true })) !== stamp(before)) throw new Error('Original changed while opening')
        const hash = createHash('sha256')
        for await (const bytes of handle.createReadStream({ autoClose: false })) hash.update(bytes)
        sha256 = hash.digest('hex')
        if (stamp(await handle.stat({ bigint: true })) !== stamp(before)) throw new Error('Original changed while hashing')
      } finally { await handle.close() }
    }
    const keys = before.isDirectory() ? directoryKeys : stampKeys
    if (stamp(await lstat(path, { bigint: true }), keys) !== stamp(before, keys)) throw new Error('Original changed while reading')
    for (const [ancestor, expected] of checked) {
      const info = await lstat(ancestor, { bigint: true })
      if (!info.isDirectory() || info.isSymbolicLink() || stamp(info, directoryKeys) !== expected) throw new Error('Original ancestor changed while reading')
    }
    return { path, state: 'present', kind: before.isDirectory() ? 'directory' : 'file', bytes: before.isDirectory() ? 0 : Number(before.size),
      identity: stamp(before, keys), links: String(before.nlink), ...(sha256 === undefined ? {} : { sha256 }) }
  } catch (error) {
    return { path, state: absent(error) ? 'missing' : 'unknown', reason: reasonOf(error) }
  }
}

const sourceSelected = (source, scope) => scope === 'all' || (source === 'attachments' ? scope === 'attachments' : scope === 'generated')
const keyOf = row => JSON.stringify([row.source, row.id])
const normalizedRows = rows => [...rows].sort((a, b) => keyOf(a).localeCompare(keyOf(b)))
const originalShape = row => ({ source: row.source, id: row.id, paths: row.originals })
const originalFingerprint = rows => JSON.stringify(normalizedRows(rows).map(originalShape))
const fingerprint = rows => JSON.stringify(normalizedRows(rows).map(row => ({
  ...originalShape(row), disposition: row.disposition ?? null, reasonCode: row.reasonCode ?? null,
})))

/** Freeze original sources only: creating the required final backup is an expected change. */
async function snapshot(group, backupsRoot) {
  const files = []
  const frozen = []
  const cache = new Map()
  for (const file of group.files) {
    const paths = [...new Set([...(file.originalPaths ?? []), ...(file.sourcePath ? [file.sourcePath] : []), ...(file.paths ?? [])])]
      .filter(path => typeof path === 'string' && isAbsolute(path) && !within(backupsRoot, resolve(path))).sort()
    const originals = []
    for (const path of paths) {
      if (!cache.has(path)) cache.set(path, await inspectDeletionPath(path))
      originals.push(cache.get(path))
    }
    const unknown = originals.find(item => item.state === 'unknown')
    const present = originals.filter(item => item.state === 'present')
    let disposition = file.disposition
    let reasonCode = file.reasonCode
    let reason = file.reason
    if (unknown || ['unsafe', 'unverified'].includes(file.status)) {
      disposition = 'unknown'; reasonCode = 'source-unverified'; reason = unknown?.reason ?? file.reason ?? 'The existing source verifier could not approve this object'
    } else if (originals.length > 0 && present.length === 0) {
      disposition = 'missing'; reasonCode = 'original-missing'; reason = 'The original is missing; any retained backup copy remains'
    } else if (!disposition) {
      disposition = file.readOnly === true ? 'retained' : 'candidate'
      reasonCode = disposition === 'retained' ? 'read-only-source' : 'verify-at-execution'
      reason = reason ?? (disposition === 'candidate'
        ? 'Candidate only; final backup, ownership, content and reference checks run during deletion'
        : 'This source is retained by the existing ownership and backup checks')
    }
    const hasBackupCopy = (file.paths ?? []).some(path => typeof path === 'string' && isAbsolute(path) && within(backupsRoot, resolve(path)))
    const next = { ...file, bytes: Number.isSafeInteger(file.bytes) ? file.bytes : present.reduce((sum, item) => sum + item.bytes, 0),
      available: file.available !== false && (present.length > 0 || (hasBackupCopy && file.available === true)),
      disposition, reasonCode, reason }
    delete next.originalPaths
    files.push(next)
    frozen.push({ source: file.source, id: file.id, originals, disposition: next.disposition, reasonCode: next.reasonCode })
  }
  return { group: { ...group, files }, frozen: normalizedRows(frozen) }
}

/** The caller supplies its existing group lock and read-only inventory. */
export function createDeletionPreviewService({ readGroup, readFinalRows, lock = (_id, run) => run(), backupRoot, assertSessionId,
  now = Date.now, lifetime = 5 * 60_000, maximum = 10000 } = {}) {
  const plans = new Map()
  const prune = () => {
    for (const [token, plan] of plans) if (plan.expiresAt <= now()) plans.delete(token)
    while (plans.size >= 256) plans.delete(plans.keys().next().value)
  }
  const collect = async sessionId => {
    const group = await readGroup(sessionId)
    if (group.files.length > maximum) throw previewStale('Too many files for one deletion preview; use a smaller session selection')
    const result = await snapshot(group, resolve(backupRoot))
    return result
  }
  const preview = async request => {
    if (!request || !Array.isArray(request.sessionIds) || request.sessionIds.length < 1 || request.sessionIds.length > 100) {
      throw Object.assign(new Error('sessionIds must contain between 1 and 100 session ids'), { code: 'session-backup/bad-request', status: 400 })
    }
    const ids = [...new Set(request.sessionIds.map(assertSessionId))]
    prune()
    const groups = []
    for (const sessionId of ids) {
      groups.push(await lock(sessionId, async () => {
        const { group, frozen } = await collect(sessionId)
        const token = randomUUID()
        const expiresAt = now() + lifetime
        plans.set(token, structuredClone({ sessionId, frozen, group, expiresAt }))
        return { ...group, token, expiresAt, backupPolicy: 'refresh-latest' }
      }))
    }
    return { groups, errors: [] }
  }
  const begin = async (sessionId, token, scope) => {
    const plan = typeof token === 'string' ? plans.get(token) : undefined
    if (!plan || plan.sessionId !== sessionId || plan.expiresAt <= now()) {
      if (typeof token === 'string') plans.delete(token)
      throw previewStale()
    }
    const selected = rows => rows.filter(row => sourceSelected(row.source, scope))
    const complete = group => {
      if (scope === 'session') return
      if ((group.errors ?? []).some(error => error.source === 'backups' || sourceSelected(error.source, scope))
          || group.files.some(file => sourceSelected(file.source, scope) && file.disposition === 'unknown')) {
        throw previewStale('The selected cleanup sources could not be fully verified; refresh the preview or delete only the session')
      }
    }
    complete(plan.group)
    const check = async () => {
      if (plan.expiresAt <= now()) throw previewStale()
      const current = await collect(sessionId)
      complete(current.group)
      if (fingerprint(selected(current.frozen)) !== fingerprint(selected(plan.frozen))) throw previewStale()
    }
    await check()
    const attachmentRows = selected(plan.group.files).filter(file => file.source === 'attachments')
    const missingAttachments = attachmentRows.filter(file => file.disposition === 'missing').length
    const attachmentRetention = {
      removed: 0, bytes: 0, missing: missingAttachments,
      retained: attachmentRows.every(file => file.disposition === 'missing' || file.available === true)
        ? attachmentRows.length - missingAttachments : null,
      reason: 'Uploads remain subject to final-backup reference checks; no automatic cleanup was queued', failed: [],
    }
    return {
      attachmentRetention,
      authorization: { expiresAt: plan.expiresAt, frozen: structuredClone(selected(plan.frozen)) },
      selection: {
        artifacts: selected(plan.frozen).filter(row => row.source === 'artifacts').map(row => row.id),
        delivered: selected(plan.frozen).filter(row => row.source === 'delivered').map(row => row.id),
        attachments: selected(plan.frozen).filter(row => row.source === 'attachments').map(row => row.id),
      },
      check,
      consume: () => plans.delete(token),
      /** The log is now absent; recheck frozen originals and mutable registries, never infer new targets. */
      checkFiles: async () => {
        if (plan.expiresAt <= now()) throw previewStale()
        for (const row of selected(plan.frozen)) {
          const current = []
          for (const original of row.originals) current.push(await inspectDeletionPath(original.path))
          if (JSON.stringify(current) !== JSON.stringify(row.originals)) throw previewStale()
        }
        if (typeof readFinalRows === 'function') {
          const rows = await readFinalRows(sessionId, scope)
          for (const row of rows) if (sourceSelected(row.source, scope)) {
            const planned = plan.frozen.find(planned => planned.source === row.source && planned.id === row.id)
            if (!planned || ['unsafe', 'unverified'].includes(row.status)) throw previewStale()
            const current = await snapshot({ files: [row] }, resolve(backupRoot))
            if (originalFingerprint(current.frozen) !== originalFingerprint([planned])) throw previewStale()
          }
        }
      },
    }
  }
  return { preview, begin }
}
