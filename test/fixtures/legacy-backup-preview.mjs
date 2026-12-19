/** Test-only writer of the version 1 format; never import this from production. */
import assert from 'node:assert/strict'
import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, realpath, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const hash = value => createHash('sha256').update(value).digest('hex')
const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'nlink']
const identity = info => Object.fromEntries(fields.map(key => [key, String(info[key])]))
const objectId = info => ({ dev: String(info.dev), ino: String(info.ino) })
const HASH = /^[a-f0-9]{64}$/u
const RECORD = '.preview.json'

function inside(root, target, equal = false) {
  assert.equal(typeof target, 'string')
  assert.equal(resolve(target), target, 'fixture paths must be absolute and normalized')
  assert.ok(!/[\u0000-\u001f\u007f]/u.test(target))
  const rel = relative(root, target)
  assert.ok((equal && rel === '') || (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)), `fixture-only target: ${target}`)
  return target
}

async function directory(path, privateDirectory = false) {
  const info = await lstat(path, { bigint: true })
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'fixture directories must be real directories')
  assert.equal(await realpath(path), path, 'fixture directories must be canonical')
  if (typeof process.getuid === 'function') assert.equal(info.uid, BigInt(process.getuid()))
  if (privateDirectory) assert.equal(info.mode & 0o077n, 0n, 'fixture directories must be private')
  return info
}

async function directoryPath(root, target) {
  inside(root, target, true)
  await directory(root)
  let current = root
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part)
    await directory(current)
  }
}

/**
 * Create one legacy payload + immutable ownership record inside a private
 * mkdtemp fixture under canonical tmpdir(). The caller owns fixture teardown.
 * This constructs historical data only; it is not a preview/reuse API.
 */
export async function createLegacyBackupPreview(home, backupRoot, backup, description, entry) {
  const temporary = await realpath(tmpdir())
  inside(temporary, home)
  const fixture = join(temporary, relative(temporary, home).split(sep)[0])
  await directory(fixture, true)
  await directoryPath(fixture, home)
  inside(home, backupRoot)
  inside(backupRoot, backup)
  const parts = relative(backupRoot, backup).split(sep)
  assert.equal(parts.length, 2, 'legacy backup paths must have session/backup components')
  assert.match(parts[0], /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u)
  assert.ok(!parts[0].endsWith('.') && !parts[1].startsWith('.'))
  assert.ok(['attachments', 'generated', 'artifacts'].includes(description.category))
  assert.match(description.itemToken, HASH)
  const kind = entry.kind ?? description.kind
  assert.ok(['file', 'image', 'artifact'].includes(kind))
  if (description.category === 'attachments') assert.ok(['file', 'image'].includes(kind))
  assert.ok(Number.isSafeInteger(entry.bytes) && entry.bytes >= 0)
  assert.match(entry.sha256, HASH)
  assert.equal(typeof entry.payload, 'string')
  assert.ok(entry.payload && !isAbsolute(entry.payload) && !/[\\\u0000-\u001f\u007f]/u.test(entry.payload))
  const source = inside(backup, resolve(backup, entry.payload))
  await directoryPath(home, dirname(source))
  const sourceInfo = await lstat(source, { bigint: true })
  assert.ok(sourceInfo.isFile() && !sourceInfo.isSymbolicLink() && sourceInfo.nlink === 1n)
  if (typeof process.getuid === 'function') assert.equal(sourceInfo.uid, BigInt(process.getuid()))
  const input = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  let data
  try {
    assert.deepEqual(identity(await input.stat({ bigint: true })), identity(sourceInfo))
    data = await input.readFile()
    assert.deepEqual(identity(await input.stat({ bigint: true })), identity(sourceInfo))
    assert.deepEqual(identity(await lstat(source, { bigint: true })), identity(sourceInfo))
  } finally { await input.close() }
  assert.equal(data.length, entry.bytes)
  assert.equal(hash(data), entry.sha256)
  let name = description.names?.[0] ?? (kind === 'image' ? 'image' : 'file')
  assert.equal(typeof name, 'string')
  assert.ok(name && name !== '.' && name !== '..' && basename(name) === name && !/[\\/\u0000-\u001f\u007f]/u.test(name))
  if (name === RECORD) name = 'file.preview.json'
  assert.ok(Buffer.byteLength(name) <= 200)

  const root = inside(home, join(home, 'session-backup-previews'))
  try { await mkdir(root, { mode: 0o700 }) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
  const rootId = objectId(await directory(root, true))
  const folder = await mkdtemp(join(root, '.legacy-fixture-'))
  const folderId = objectId(await directory(folder, true))
  const payload = inside(folder, join(folder, name))
  await writeFile(payload, data, { flag: 'wx', mode: 0o600 })
  const fileId = identity(await lstat(payload, { bigint: true }))
  const recordHandle = await open(join(folder, RECORD), 'wx', 0o600)
  let recordBytes
  try {
    const record = { version: 1, backup, backupRoot, sessionId: parts[0], category: description.category, kind,
      itemToken: description.itemToken, payload: entry.payload, bytes: entry.bytes, sha256: entry.sha256, name,
      rootId, folderId, fileId, recordId: objectId(await recordHandle.stat({ bigint: true })) }
    recordBytes = Buffer.from(JSON.stringify(record) + '\n')
    assert.ok(recordBytes.length <= 16 * 1024)
    await recordHandle.writeFile(recordBytes)
  } finally { await recordHandle.close() }
  const published = inside(root, join(root, `file-${hash(parts[0])}-${description.category}-${hash(backup)}-${hash(recordBytes)}`))
  await rename(folder, published)
  return join(published, name)
}
