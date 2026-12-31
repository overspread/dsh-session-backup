import { constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { zstdDecompressSync } from 'node:zlib'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

export const SESSION_TRASH_RETENTION_MS = 168 * 60 * 60 * 1000
const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const nodeKeys = ['dev', 'ino', 'mode', 'uid']
const stampKeys = [...nodeKeys, 'nlink', 'size', 'mtimeNs', 'ctimeNs']
const contentKeys = stampKeys.filter(key => key !== 'nlink' && key !== 'ctimeNs')
const readStat = path => {
  try { return lstatSync(path, { bigint: true }) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
export const trashStamp = info => Object.fromEntries(stampKeys.map(key => [key, String(info[key])]))
const matches = (info, stamp, keys = nodeKeys) => info !== undefined && !info.isSymbolicLink()
  && keys.every(key => String(info[key]) === stamp?.[key])
const refuse = message => Object.assign(new Error(message), { code: 'session-backup/trash-conflict', status: 409 })

function pathChain(path, result = []) {
  if (!isAbsolute(path) || resolve(path) !== path) throw refuse('Invalid path: ' + path)
  const parent = dirname(path)
  if (parent !== path) pathChain(parent, result)
  const info = readStat(path)
  if (!info?.isDirectory() || info.isSymbolicLink()) throw refuse('Unsafe directory: ' + path)
  result.push([path, Object.fromEntries(nodeKeys.map(key => [key, String(info[key])]))])
  return result
}

export function trashPathPlan(path, category, expected) {
  const parents = pathChain(dirname(path))
  const info = readStat(path)
  if (!info || info.isSymbolicLink() || !(info.isFile() || info.isDirectory())
      || (expected && !Object.entries(expected).every(([key, value]) => String(info[key]) === String(value)))) {
    throw refuse('Session trash source changed or is unsafe: ' + path)
  }
  return { path, category, parents, stamp: trashStamp(info), directory: info.isDirectory() }
}

export function checkTrashPaths(moves) {
  for (const move of moves) {
    for (const [path, stamp] of move.parents) if (!matches(readStat(path), stamp)) throw refuse('Parent directory changed: ' + path)
    if (!matches(readStat(move.path), move.stamp, stampKeys)) throw refuse('Source changed: ' + move.path)
  }
}

// A directory's identity alone does not authorize removing its descendants.
function treeAt(root) {
  const entries = []
  const scan = (path, names) => {
    for (const name of readdirSync(path).sort()) {
      const child = join(path, name)
      const info = readStat(child)
      if (!info || info.isSymbolicLink() || !(info.isDirectory() || info.isFile())) throw refuse('Unsafe trash member: ' + child)
      const parts = [...names, name]
      entries.push({ parts, stamp: trashStamp(info), directory: info.isDirectory() })
      if (info.isDirectory()) scan(child, parts)
    }
  }
  scan(root, [])
  return entries
}

// Recovery reviews only read bounded, private, single-link files. A filename
// alone never authorizes removing a file outside the recorded inventory.
function inspectFile(path, limit) {
  const info = readStat(path)
  if (!info?.isFile() || info.nlink !== 1n || info.size > BigInt(limit)
      || (process.getuid && info.uid !== BigInt(process.getuid()))) throw refuse('Unsafe trash file: ' + path)
  const stamp = trashStamp(info)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const check = () => {
      if (!matches(fstatSync(fd, { bigint: true }), stamp, stampKeys)) throw refuse('Trash file changed: ' + path)
    }
    check()
    const bytes = readFileSync(fd)
    check()
    return { bytes, stamp }
  } finally { closeSync(fd) }
}

function finderFile(path) {
  const { bytes, stamp } = inspectFile(path, 8 * 1024 * 1024)
  if (bytes.length < 32 || bytes.readUInt32BE(0) !== 1 || bytes.toString('latin1', 4, 8) !== 'Bud1') {
    throw refuse('Unrecognized Finder metadata: ' + path)
  }
  return { path, stamp, directory: false, metadata: true }
}

function snapshotNames(root, removing = []) {
  return readdirSync(root).filter(name => {
    if (name !== '.DS_Store') return true
    removing.push(finderFile(join(root, name)))
    return false
  })
}

function checkedTree(root, expected, partial = false, snapshot = false) {
  if (!Array.isArray(expected)) throw refuse('Missing ownership list: ' + root)
  const observed = treeAt(root)
  const key = entry => JSON.stringify(entry.parts)
  const owned = new Map(expected.map(entry => [key(entry), entry]))
  const metadata = new Set()
  const finderParents = new Set()
  if (snapshot) for (const entry of observed) {
    if (entry.parts.at(-1) !== '.DS_Store' || owned.has(key(entry))) continue
    const file = finderFile(join(root, ...entry.parts))
    if (!stampKeys.every(field => file.stamp[field] === entry.stamp[field])) throw refuse('Finder metadata changed')
    metadata.add(entry)
    finderParents.add(JSON.stringify(entry.parts.slice(0, -1)))
  }
  if (!partial && observed.length - metadata.size !== owned.size) throw refuse('Trash members changed: ' + root)
  for (const entry of observed) {
    if (metadata.has(entry)) continue
    const saved = owned.get(key(entry))
    const keys = entry.directory && (partial || finderParents.has(key(entry))) ? nodeKeys : partial ? contentKeys : stampKeys
    if (!saved || saved.directory !== entry.directory || !keys.every(field => saved.stamp?.[field] === entry.stamp[field])) {
      throw refuse('Unrecognized or changed trash member: ' + join(root, ...entry.parts))
    }
  }
  return observed.reverse().map(entry => ({ path: join(root, ...entry.parts), ...entry, metadata: metadata.has(entry) }))
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function readRecord(path) {
  const fd = openSync(join(path, 'record.json'), constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 * 1024) throw refuse('Unsafe session trash record: ' + path)
    const record = JSON.parse(readFileSync(fd, 'utf8'))
    if (record.version !== 1 || record.id !== basename(path) || !matches(readStat(path), record.owner) || !Array.isArray(record.moves)
        || !['preparing', 'moving', 'deleted', 'restoring', 'restored', 'purging'].includes(record.state)
        || !record.moves.every((move, index) => move.slot === String(index) && isAbsolute(move.path) && resolve(move.path) === move.path
          && Array.isArray(move.parents) && move.parents.at(-1)?.[0] === dirname(move.path))) throw refuse('Invalid session trash record: ' + path)
    return record
  } finally { closeSync(fd) }
}

function writeRecord(path, record) {
  const scratch = join(path, '.record-' + randomUUID())
  const fd = openSync(scratch, 'wx', 0o600)
  try { writeFileSync(fd, JSON.stringify(record)); fsyncSync(fd) }
  finally { closeSync(fd) }
  renameSync(scratch, join(path, 'record.json'))
  syncDirectory(path)
}

function relocate(path, move, toTrash, { preparing = false } = {}) {
  const slot = join(path, 'moved', move.slot)
  const original = readStat(move.path)
  const recycled = readStat(slot)
  const source = toTrash ? original : recycled
  const target = toTrash ? recycled : original
  const sourcePath = toTrash ? move.path : slot
  const targetPath = toTrash ? slot : move.path
  // During restore recovery a child and its parent may both still be stored.
  if (toTrash && !source && matches(target, move.stamp)) return
  for (const [parent, stamp] of move.parents) {
    if (!matches(readStat(parent), stamp)) throw refuse('Parent directory changed: ' + parent)
  }
  if (!source && matches(target, move.stamp)) return
  if (target || !matches(source, move.stamp)) throw refuse('Cannot move or recover a changed object: ' + move.path)
  if (preparing && move.category === 'generated' && move.directory && readdirSync(sourcePath).length) {
    throw refuse('Generated directory still contains other files: ' + move.path)
  }
  renameSync(sourcePath, targetPath)
  syncDirectory(dirname(sourcePath))
  syncDirectory(dirname(targetPath))
}

export class SessionTrashStore {
  constructor(root, { now = Date.now, move = relocate } = {}) {
    this.root = root
    this.now = now
    this.move = move
  }

  begin(sessions, scope) {
    pathChain(dirname(this.root))
    mkdirSync(this.root, { mode: 0o700, recursive: true })
    pathChain(this.root)
    const id = randomUUID()
    const path = join(this.root, id)
    mkdirSync(path, { mode: 0o700 })
    mkdirSync(join(path, 'moved'), { mode: 0o700 })
    const record = { version: 1, id, owner: trashStamp(readStat(path)), vault: trashStamp(readStat(join(path, 'moved'))), sessions, scope, state: 'preparing', moves: [] }
    writeRecord(path, record)
    syncDirectory(this.root)
    return { path, record }
  }

  update(id, changes) {
    const { path, record } = this.lookup(id)
    Object.assign(record, changes)
    writeRecord(path, record)
    return record
  }

  verifySnapshots(id) {
    const { path, record } = this.lookup(id)
    const root = join(path, 'snapshots')
    if (!matches(readStat(root), record.snapshotsRoot) || !Array.isArray(record.snapshots)
        || snapshotNames(root).length !== record.snapshots.length) throw refuse('Session snapshots changed: ' + id)
    for (const row of record.snapshots) {
      if (typeof row.name !== 'string' || basename(row.name) !== row.name || row.name === '.' || row.name === '..') throw refuse('Unsafe snapshot name')
      const child = join(root, row.name)
      if (!matches(readStat(child), row.stamp)) throw refuse('Session snapshot changed: ' + row.name)
      const members = checkedTree(child, row.tree, false, true)
      const finderAdded = members.some(entry => entry.metadata && entry.parts.length === 1)
      if (!matches(readStat(child), row.stamp, finderAdded ? nodeKeys : stampKeys)) throw refuse('Session snapshot changed: ' + row.name)
    }
  }

  recordSnapshots({ path, record }, snapshots) {
    record.snapshotsRoot = trashStamp(readStat(join(path, 'snapshots')))
    record.snapshots = snapshots.map(({ path: source, stamp }) => ({ name: basename(source), stamp, tree: treeAt(source) }))
    writeRecord(path, record)
  }

  *commitSteps(transaction, planned, check) {
    const { path, record } = transaction
    const vault = readStat(join(path, 'moved'))
    if (planned.some(move => move.stamp.dev !== String(vault.dev))) throw refuse('Session trash and all selected sources must be on the same volume')
    record.moves = planned.map((move, index) => ({ ...move, slot: String(index),
      ...(move.directory ? { tree: move.category === 'generated' ? [] : treeAt(move.path) } : {}) }))
    record.state = 'moving'
    writeRecord(path, record)
    let attempted = 0
    try {
      checkTrashPaths(planned)
      check()
      let verified = false
      for (const move of record.moves) {
        if (!verified && move.category === 'session') { yield; verified = true }
        attempted++
        this.move(path, move, true, { preparing: true })
      }
      for (const move of record.moves) {
        const slot = join(path, 'moved', move.slot)
        if (move.directory) checkedTree(slot, move.tree)
        // All hard-link aliases have moved, so their shared ctime has settled.
        move.recycled = trashStamp(readStat(slot))
      }
      if (!verified) yield
      record.deletedAt = this.now()
      record.state = 'deleted'
      writeRecord(path, record)
    } catch (error) {
      try {
        for (const move of record.moves.slice(0, attempted).reverse()) relocate(path, move, false)
        record.moves = record.moves.slice(0, attempted).filter(move => move.artifactId).map((move, index) => ({ ...move, slot: String(index) }))
        delete record.deletedAt
        record.state = 'preparing'
        writeRecord(path, record)
      } catch (rollback) {
        throw new AggregateError([error, rollback], 'Session trash rollback needs attention at ' + path)
      }
      throw error
    }
    return this.summary(record)
  }

  commit(transaction, planned, check) {
    const steps = this.commitSteps(transaction, planned, check)
    steps.next()
    return steps.next().value
  }

  summary(record) {
    return { id: record.id, state: record.state, sessions: record.sessions, scope: record.scope, warnings: record.warnings,
      generatedCount: record.moves.filter(move => move.category === 'generated').length,
      restoreComplete: record.restoreComplete === true, deletedAt: record.deletedAt, expiresAt: record.deletedAt === undefined ? undefined : record.deletedAt + SESSION_TRASH_RETENTION_MS }
  }

  lookup(id) {
    if (typeof id !== 'string' || !ID.test(id)) throw refuse('Invalid session trash ID')
    pathChain(this.root)
    const path = join(this.root, id)
    pathChain(path)
    pathChain(join(path, 'moved'))
    const record = readRecord(path)
    if (!matches(readStat(join(path, 'moved')), record.vault)) throw refuse('Trash move directory was replaced: ' + path)
    return { path, record }
  }

  list(onError = () => {}) {
    if (!readStat(this.root)) return []
    pathChain(this.root)
    return readdirSync(this.root).filter(id => ID.test(id)).flatMap(id => {
      try { return [this.summary(this.lookup(id).record)] }
      catch (error) { onError(id, error); return [] }
    })
      .sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
  }

  // The journal precedes each synchronous series of renames. After interruption
  // the two locations identify which moves happened. Never replace a new path.
  reconcile(id) {
    const { path, record } = this.lookup(id)
    if (record.state === 'moving') {
      for (const move of record.moves.slice().reverse()) relocate(path, move, false)
      record.state = 'preparing'
      record.moves = record.moves.filter(move => move.artifactId).map((move, index) => ({ ...move, slot: String(index) }))
      delete record.deletedAt
      writeRecord(path, record)
    } else if (record.state === 'restoring') {
      for (const move of record.moves) relocate(path, move, true)
      this.refreshMovedStamps(path, record)
      record.state = 'deleted'
      writeRecord(path, record)
    }
    return record.state
  }

  verifyRestoredLogs(id) {
    const { record } = this.lookup(id)
    for (const { original } of record.sessions) {
      const move = record.moves.find(move => move.category === 'session' && move.path === original)
      if (record.state !== 'restored' || !move || !matches(readStat(original), move.stamp)
          || move.parents.some(([path, stamp]) => !matches(readStat(path), stamp))) {
        throw refuse('The restored log directory changed: ' + original)
      }
    }
  }

  refreshMovedStamps(path, record) {
    for (const move of record.moves) {
      const info = readStat(join(path, 'moved', move.slot))
      // Rollback can change ctime while retaining the original payload.
      if (!matches(info, move.recycled, contentKeys)) throw refuse('Moved object changed: ' + move.path)
      move.recycled = trashStamp(info)
    }
  }

  restore(id, check) {
    const { path, record } = this.lookup(id)
    if (record.state !== 'deleted' || this.now() >= record.deletedAt + SESSION_TRASH_RETENTION_MS) throw refuse('Session trash entry is unavailable or expired')
    // Only a parent moved by this transaction may be absent. Renames restore
    // parents before children and refuse every unexpected destination.
    const movedPaths = new Set(record.moves.map(move => move.path))
    if (!Number.isFinite(record.deletedAt)) throw refuse('Missing deletion time')
    for (const move of record.moves) {
      if (!matches(readStat(join(path, 'moved', move.slot)), move.recycled, stampKeys) || readStat(move.path)
          || move.parents.some(([parent, stamp]) => !movedPaths.has(parent) && !matches(readStat(parent), stamp))) {
        throw refuse('A restore destination or stored object changed: ' + move.path)
      }
      if (move.directory) checkedTree(join(path, 'moved', move.slot), move.tree)
    }
    check?.(record)
    record.state = 'restoring'
    writeRecord(path, record)
    const attempted = []
    try {
      for (const move of record.moves.slice().reverse()) {
        attempted.push(move)
        this.move(path, move, false)
      }
      record.state = 'restored'
      writeRecord(path, record)
    } catch (error) {
      try {
        for (const move of attempted.reverse()) relocate(path, move, true)
        this.refreshMovedStamps(path, record)
        record.state = 'deleted'
        writeRecord(path, record)
      } catch (rollback) { throw new AggregateError([error, rollback], 'Session trash restore rollback needs attention at ' + path) }
      throw error
    }
    return this.summary(record)
  }

  // Only interrupted, empty-inventory snapshots containing one matching v4
  // log can be reviewed. Never adopt a whole directory or change it on list.
  reviewInterrupted(id, { path, record } = this.lookup(id)) {
    const sessionId = record.sessions?.[0]?.sessionId
    const snapshot = record.snapshots?.[0]
    const root = join(path, 'snapshots')
    const fail = () => { throw refuse('Interrupted snapshot needs manual review: ' + id) }
    if (record.state !== 'preparing' || !record.warnings?.length || record.moves.length || record.deletedAt != null
        || record.sessions.length !== 1 || typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)
        || record.snapshots?.length !== 1 || snapshot.name !== sessionId || !Array.isArray(snapshot.tree) || snapshot.tree.length
        || readdirSync(join(path, 'moved')).length || !matches(readStat(root), record.snapshotsRoot)) fail()
    const metadata = []
    if (snapshotNames(path, metadata).sort().join('/') !== 'moved/record.json/snapshots'
        || snapshotNames(root, metadata).join('/') !== sessionId) fail()
    const folder = join(root, sessionId)
    if (!matches(readStat(folder), snapshot.stamp)) fail()
    const name = snapshotNames(folder, metadata).join('/')
    if (!['session.v4.jsonl.zstd', 'session.v4.jsonl'].includes(name)) fail()
    const file = join(folder, name)
    const { bytes, stamp } = inspectFile(file, 16 * 1024 * 1024)
    const data = name.endsWith('.zstd') ? zstdDecompressSync(bytes, { maxOutputLength: 64 * 1024 * 1024 }) : bytes
    const lines = new TextDecoder('utf-8', { fatal: true }).decode(data).trimEnd().split('\n')
    const header = JSON.parse(lines[0])
    if (header?.type !== 'session' || header.version !== 4 || header.id !== sessionId || !Number.isSafeInteger(header.createdAt)) fail()
    for (let i = 1; i < lines.length; i++) {
      const event = JSON.parse(lines[i])
      if (typeof event?.type !== 'string' || !event.type || event.type === 'session') fail()
    }
    const digest = createHash('sha256').update(bytes).digest('hex')
    const tree = [{ parts: [name], directory: false, stamp }]
    const version = createHash('sha256').update(JSON.stringify([id, record.owner, record.snapshotsRoot,
      snapshot, sessionId, tree, digest, metadata])).digest('hex')
    return { version, digest, file, bytes: bytes.length, tree, sessionId }
  }

  purge(id, { early = false, interruptedVersion } = {}) {
    const { path, record } = this.lookup(id)
    if (record.state === 'deleted' && !Number.isFinite(record.deletedAt)) throw refuse('Missing deletion time')
    if (record.state === 'deleted' && !early && this.now() < record.deletedAt + SESSION_TRASH_RETENTION_MS) return false
    if (!['deleted', 'preparing', 'restored', 'purging'].includes(record.state)) throw refuse('Close the interrupted trash operation before purging it')
    if (record.state === 'preparing' && record.moves.length) throw refuse('Artifact identity repair is still pending')
    if (interruptedVersion !== undefined) {
      if (!early || record.state !== 'preparing' || !interruptedVersion) throw refuse('Invalid interrupted snapshot confirmation')
      const review = this.reviewInterrupted(id, { path, record })
      if (review.version !== interruptedVersion) throw refuse('Interrupted snapshot changed. Refresh and review it again.')
      // Persist this exact file only when committing the approved purge, so
      // interrupted removal can resume with the normal purging checks.
      record.snapshots[0].tree = review.tree
    }
    const partial = record.state === 'purging'
    const removing = []
    const addTree = (target, tree, snapshot = false) => {
      for (const entry of checkedTree(target, tree, partial, snapshot)) removing.push(entry)
    }
    const vault = join(path, 'moved')
    // Verify all members before deleting any. Retries accept missing entries
    // and the metadata changes caused by unlinking directory children.
    for (const slot of readdirSync(vault)) {
      const move = record.moves.find(move => move.slot === slot)
      const target = join(vault, slot)
      const fields = !partial ? stampKeys : move?.directory ? nodeKeys : contentKeys
      if (!move || !matches(readStat(target), move.recycled, fields)) throw refuse('Unrecognized object in trash: ' + slot)
      if (move.directory) addTree(target, move.tree)
      removing.push({ path: target, stamp: move.recycled, directory: move.directory })
    }
    for (const member of snapshotNames(path, removing)) {
      if (member === 'record.json' || member === 'moved') continue
      const target = join(path, member)
      const info = readStat(target)
      if (member === 'snapshots' && matches(info, record.snapshotsRoot)) {
        for (const name of snapshotNames(target, removing)) {
          const snapshot = record.snapshots?.find(row => row.name === name)
          const child = join(target, name)
          if (!snapshot || !matches(readStat(child), snapshot.stamp)) throw refuse('Unrecognized snapshot: ' + name)
          addTree(child, snapshot.tree, true)
          removing.push({ path: child, stamp: snapshot.stamp, directory: true })
        }
        removing.push({ path: target, stamp: record.snapshotsRoot, directory: true })
      } else {
        throw refuse('Unrecognized member in trash: ' + member)
      }
    }
    record.state = 'purging'
    writeRecord(path, record)
    for (const entry of removing) {
      const info = readStat(entry.path)
      const keys = entry.directory ? nodeKeys : (entry.metadata || interruptedVersion) ? stampKeys : contentKeys
      if (!matches(info, entry.stamp, keys)) throw refuse('Trash member changed during purge: ' + entry.path)
      if (entry.directory) rmdirSync(entry.path)
      else unlinkSync(entry.path)
      syncDirectory(dirname(entry.path))
    }
    // Keep the journal until all recorded content is gone.
    unlinkSync(join(path, 'record.json'))
    rmdirSync(vault)
    rmdirSync(path)
    syncDirectory(this.root)
    return true
  }
}
