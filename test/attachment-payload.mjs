/** Isolated attachment payload backup/restore tests; all mutations stay in mkdtemp fixtures. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { ATTACHMENT_BACKUP_DIRECTORY, captureAttachmentPayload, restoreAttachmentPayload, validateAttachmentPayload } from '../attachment-payload.js'

const digest = data => createHash('sha256').update(data).digest('hex')
const exists = async path => { try { await lstat(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error } }
const ref = (data, kind, name) => ({ attachmentId: `sha256:${digest(data)}`, bytes: Buffer.byteLength(data), ...(kind === 'image' ? { mediaType: 'image/png', width: 1, height: 1 } : { mediaType: 'text/plain', name }) })
const line = value => `${JSON.stringify(value)}\n`

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, 'dsh-attachment-payload-'))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const session = join(home, 'sessions', 'project', 'session-a')
  const backup = join(home, 'backups', 'sessions', 'session-a', '20261130-010203-demo')
  const attachmentRoot = join(home, 'attachments', 'v1')
  await Promise.all([home, workspace, attachmentRoot, session, backup].map(path => mkdir(path, { recursive: true, mode: 0o700 })))
  const owned = async path => {
    assert.equal(await realpath(root), root)
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`), `fixture-only path: ${target}`)
    return target
  }
  try { await run({ root, home, workspace, session, backup, attachmentRoot, owned }) }
  finally { assert.equal(await realpath(root), root); await rm(root, { recursive: true, force: true }) }
}

async function putImage(f, data = 'image-bytes') {
  const sha256 = digest(data)
  const path = join(f.attachmentRoot, 'objects', sha256.slice(0, 2), sha256)
  await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, data, { mode: 0o600 })
  return { data, sha256, path, ref: ref(data, 'image') }
}
async function putFile(f, data = 'file-bytes', name = 'résumé.txt') {
  const sha256 = digest(data)
  const canonical = join(f.attachmentRoot, 'file-objects', sha256.slice(0, 2), sha256)
  const alias = join(f.attachmentRoot, 'files', sha256.slice(0, 2), sha256, name)
  await mkdir(dirname(canonical), { recursive: true, mode: 0o700 }); await mkdir(dirname(alias), { recursive: true, mode: 0o700 })
  await writeFile(canonical, data, { mode: 0o600 }); await link(canonical, alias)
  return { data, sha256, path: canonical, alias, name, ref: ref(data, 'file', name) }
}
async function makeLog(f, refs) {
  const content = refs.map(item => line({ type: 'user/message', data: { content: [{ attachment: item.ref }] } })).join('')
  await writeFile(join(f.session, 'session.v4.jsonl'), content, { mode: 0o600 })
  await writeFile(join(f.backup, 'session.v4.jsonl'), content, { mode: 0o600 })
}
const entry = (manifest, kind) => manifest.entries.find(item => item.kind === kind)

await test('captures canonical image/file objects and referenced Unicode aliases', () => fixture(async f => {
  const image = await putImage(f); const file = await putFile(f); await makeLog(f, [image, file])
  const manifest = await captureAttachmentPayload(f.session, f.backup, { home: f.home, storagesRoot: join(f.home, 'storages') })
  assert.equal(ATTACHMENT_BACKUP_DIRECTORY, '.attachment-files'); assert.equal(manifest.version, 1); assert.equal(manifest.entries.length, 2)
  const imageEntry = entry(manifest, 'image'); const fileEntry = entry(manifest, 'file')
  assert.equal(imageEntry.aliases.length, 0); assert.deepEqual(fileEntry.aliases.map(alias => alias.name), [file.name])
  await validateAttachmentPayload(f.backup, manifest, { home: f.home })
  assert.deepEqual(await readFile(join(f.backup, imageEntry.payload)), Buffer.from(image.data))
  assert.deepEqual(await readFile(join(f.backup, fileEntry.payload)), Buffer.from(file.data))
  assert.deepEqual(await readFile(join(f.backup, fileEntry.aliases[0].payload)), Buffer.from(file.data))
}))

await test('restores deleted public objects and aliases, reuses identical objects, and rolls back only new paths', () => fixture(async f => {
  const image = await putImage(f, 'image-to-restore'); const file = await putFile(f, 'file-to-restore', '报告.txt'); await makeLog(f, [image, file])
  const manifest = await captureAttachmentPayload(f.session, f.backup, { home: f.home }); await unlink(image.path); await unlink(file.path); await unlink(file.alias)
  const restored = await restoreAttachmentPayload(f.backup, manifest, { home: f.home }); assert.deepEqual({ restored: restored.restored, existing: restored.existing }, { restored: 2, existing: 0 })
  assert.equal(await readFile(image.path, 'utf8'), image.data); assert.equal(await readFile(file.path, 'utf8'), file.data); assert.equal(await readFile(file.alias, 'utf8'), file.data)
  assert.equal((await lstat(file.path)).ino, (await lstat(file.alias)).ino)
  const existing = await restoreAttachmentPayload(f.backup, manifest, { home: f.home }); assert.deepEqual({ restored: existing.restored, existing: existing.existing }, { restored: 0, existing: 2 })
  await restored.rollback(); assert.equal(await exists(image.path), false); assert.equal(await exists(file.path), false); assert.equal(await exists(file.alias), false)
}))

await test('legacy undefined payload is a no-op with an explicit legacy marker', () => fixture(async f => {
  const result = await restoreAttachmentPayload(f.backup, undefined, { home: f.home }); assert.deepEqual({ restored: result.restored, existing: result.existing, legacy: result.legacy }, { restored: 0, existing: 0, legacy: true }); assert.deepEqual(await validateAttachmentPayload(f.backup, undefined, { home: f.home }), { legacy: true, entries: [] })
}))

await test('capture fails closed when a referenced object is missing or changed', () => fixture(async f => {
  const image = await putImage(f, 'missing-source'); await makeLog(f, [image]); await unlink(image.path); await assert.rejects(captureAttachmentPayload(f.session, f.backup, { home: f.home })); assert.equal(await exists(join(f.backup, ATTACHMENT_BACKUP_DIRECTORY)), false)
  const changed = await putImage(f, 'changed-source'); await makeLog(f, [changed]); await writeFile(changed.path, 'different', { mode: 0o600 }); await assert.rejects(captureAttachmentPayload(f.session, f.backup, { home: f.home })); assert.equal(await exists(join(f.backup, ATTACHMENT_BACKUP_DIRECTORY)), false)
}))

await test('validation rejects corruption, symlinks, unexpected members, and traversal', () => fixture(async f => {
  const image = await putImage(f, 'unsafe-payload'); await makeLog(f, [image]); const manifest = await captureAttachmentPayload(f.session, f.backup, { home: f.home }); const payload = join(f.backup, manifest.entries[0].payload)
  await writeFile(payload, 'corrupt', { mode: 0o600 }); await assert.rejects(validateAttachmentPayload(f.backup, manifest, { home: f.home })); await writeFile(payload, image.data, { mode: 0o600 })
  const moved = join(f.root, 'payload-outside'); await rename(payload, moved); await symlink(moved, payload); await assert.rejects(validateAttachmentPayload(f.backup, manifest, { home: f.home })); await unlink(payload); await rename(moved, payload)
  await writeFile(join(f.backup, ATTACHMENT_BACKUP_DIRECTORY, 'unexpected'), 'x', { mode: 0o600 }); await assert.rejects(validateAttachmentPayload(f.backup, manifest, { home: f.home }))
  const traversal = structuredClone(manifest); traversal.entries[0].payload = `${ATTACHMENT_BACKUP_DIRECTORY}/../escape`; await assert.rejects(validateAttachmentPayload(f.backup, traversal, { home: f.home }), { code: 'ATTACHMENT_PAYLOAD_INVALID' })
}))

await test('restore rejects a different existing object without overwriting it', () => fixture(async f => {
  const image = await putImage(f, 'conflict-source'); await makeLog(f, [image]); const manifest = await captureAttachmentPayload(f.session, f.backup, { home: f.home }); await unlink(image.path); await writeFile(image.path, 'wrong-bytes', { mode: 0o600 })
  await assert.rejects(restoreAttachmentPayload(f.backup, manifest, { home: f.home }), error => error.code === 'ATTACHMENT_PAYLOAD_CHANGED'); assert.equal(await readFile(image.path, 'utf8'), 'wrong-bytes'); assert.equal(await exists(join(f.backup, manifest.entries[0].payload)), true)
}))

await test('archives maximum-length ASCII and Unicode alias names with fixed payload member lengths', () => fixture(async f => {
  const ascii = await putFile(f, 'ascii-long', 'a'.repeat(255)); const unicode = await putFile(f, 'unicode-long', '界'.repeat(80)); await makeLog(f, [ascii, unicode]); const manifest = await captureAttachmentPayload(f.session, f.backup, { home: f.home })
  for (const item of manifest.entries.filter(entry => entry.kind === 'file')) { assert.equal(item.aliases.length, 1); assert.ok(basename(item.aliases[0].payload).length < 255) }
  await validateAttachmentPayload(f.backup, manifest, { home: f.home })
}))

await test('validation requires exact log references and aliases even with intact payload members', () => fixture(async f => {
  const image = await putImage(f, 'coverage-image')
  const file = await putFile(f, 'coverage-file', 'upload.txt')
  await makeLog(f, [image, file])
  const manifest = await captureAttachmentPayload(f.session, f.backup, { home: f.home })
  for (const refs of [[image], [], [image, { ...file, ref: { ...file.ref, name: 'unarchived-name.txt' } }]]) {
    await makeLog(f, refs)
    await assert.rejects(validateAttachmentPayload(f.backup, manifest, { home: f.home }), { code: 'ATTACHMENT_PAYLOAD_INVALID' })
  }
  await makeLog(f, [image, file])
  await validateAttachmentPayload(f.backup, manifest, { home: f.home })
}))

await test('an empty manifest cannot conceal referenced uploads after its payload is removed', () => fixture(async f => {
  const image = await putImage(f, 'omitted-reference')
  await makeLog(f, [image])
  await captureAttachmentPayload(f.session, f.backup, { home: f.home })
  await unlink(await f.owned(image.path))
  const payload = await f.owned(join(f.backup, ATTACHMENT_BACKUP_DIRECTORY))
  const moved = await f.owned(join(f.root, 'moved-payload'))
  await rename(payload, moved)
  const omitted = { version: 1, entries: [] }
  await assert.rejects(validateAttachmentPayload(f.backup, omitted, { home: f.home }), { code: 'ATTACHMENT_PAYLOAD_INVALID' })
  await assert.rejects(restoreAttachmentPayload(f.backup, omitted, { home: f.home }), { code: 'ATTACHMENT_PAYLOAD_INVALID' })
  assert.equal(await exists(image.path), false)
  assert.equal(await exists(moved), true)
}))

await test('rollback retains newly admitted attachments when its guard refuses removal', () => fixture(async f => {
  const image = await putImage(f, 'newly-admitted')
  await makeLog(f, [image])
  const manifest = await captureAttachmentPayload(f.session, f.backup, { home: f.home })
  await unlink(await f.owned(image.path))
  let blocked = false
  const restored = await restoreAttachmentPayload(f.backup, manifest, {
    home: f.home,
    canRollback(value) {
      assert.deepEqual(value, { kind: 'image', sha256: image.sha256, bytes: Buffer.byteLength(image.data) })
      return !blocked
    },
  })
  blocked = true
  await assert.rejects(restored.rollback(), AggregateError)
  assert.equal(await readFile(image.path, 'utf8'), image.data)
  blocked = false
  await restored.rollback()
  await restored.rollback()
  assert.equal(await exists(image.path), false)
  assert.equal(await readFile(join(f.backup, manifest.entries[0].payload), 'utf8'), image.data)
}))

await test('rollback refuses a replaced parent directory without following its symlink', () => fixture(async f => {
  const image = await putImage(f, 'rollback-parent')
  await makeLog(f, [image])
  const manifest = await captureAttachmentPayload(f.session, f.backup, { home: f.home })
  await unlink(await f.owned(image.path))
  const restored = await restoreAttachmentPayload(f.backup, manifest, { home: f.home })
  const parent = await f.owned(dirname(image.path))
  const moved = await f.owned(join(f.root, 'moved-object-parent'))
  await rename(parent, moved)
  await symlink(moved, parent)
  await assert.rejects(restored.rollback(), AggregateError)
  assert.equal(await readFile(join(moved, image.sha256), 'utf8'), image.data)
}))
