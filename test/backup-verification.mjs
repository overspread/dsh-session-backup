/** Backup health and restore-policy regressions; every mutation stays in mkdtemp fixtures. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { backupRoot, createBackup, restoreBackup, verifyBackup } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'
import { GENERATED_RESTORE_RECEIPT_FILE } from '../generated-files.js'

const SESSION = 'session-verification-fixture'
const PREFIX = 'dsh-backup-verification-'
const hash = value => createHash('sha256').update(value).digest('hex')
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

/** Content/membership snapshot ignores atime, which read-only verification may update. */
async function snapshot(root, current = root, rows = []) {
  for (const entry of (await readdir(current)).sort()) {
    const path = join(current, entry)
    const info = await lstat(path)
    const row = { path: relative(root, path), mode: info.mode }
    if (info.isSymbolicLink()) row.link = await readlink(path)
    else if (info.isDirectory()) row.directory = true
    else row.sha256 = hash(await readFile(path))
    rows.push(row)
    if (info.isDirectory()) await snapshot(root, path, rows)
  }
  return rows
}

async function fixture(run, { nativeOwnership = false } = {}) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith(PREFIX))
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  const session = join(home, 'sessions', 'fixture-project', SESSION)
  const output = join(cwd, 'report.txt')
  await Promise.all([home, cwd, session].map(path => mkdir(path, { recursive: true, mode: 0o700 })))
  const owned = async path => {
    assert.equal(await realpath(root), root)
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `fixture-only mutation: ${target}`)
    assert.equal(await realpath(dirname(target)), dirname(target), 'mutation does not traverse a linked parent')
    return target
  }
  try {
    await writeFile(await owned(output), 'generated report', { mode: 0o600 })
    const store = new SessionArtifactStore(home)
    const artifact = await store.save(SESSION, 'registered.bin', Buffer.from([0, 17, 255, 32, 128]))
    const imageBytes = Buffer.from('fixture image payload')
    const imageHash = hash(imageBytes)
    const image = join(home, 'attachments', 'v1', 'objects', imageHash.slice(0, 2), imageHash)
    await mkdir(dirname(image), { recursive: true, mode: 0o700 })
    await writeFile(await owned(image), imageBytes, { mode: 0o600 })
    const log = join(session, 'session.v4.jsonl')
    const events = [
      { type: 'session', version: 4, id: SESSION, cwd, createdAt: 1, isSeeded: false, delegationDepth: 0 },
      { type: 'deliverables/presented', data: { files: [{ path: output }] } },
      { type: 'user/message', data: { content: [{ attachment: { attachmentId: `sha256:${imageHash}`, bytes: imageBytes.length, mediaType: 'image/png', width: 1, height: 1 } }] } },
      { type: 'fixture', data: { marker: 'original' } },
    ]
    if (nativeOwnership) {
      const info = await lstat(output, { bigint: true })
      const callId = 'fixture-native-create'
      events.push(
        { type: 'tool/call', data: { callId, name: 'write', arguments: JSON.stringify({ file_path: output, content: 'generated report' }) } },
        { type: 'tool/result', data: {
          message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [] },
          meta: { path: output, operation: 'create', diffs: [],
            sessionBackupCreatedFiles: [{ path: output, stamp: Object.fromEntries(['dev', 'ino', 'mode', 'nlink'].map(key => [key, String(info[key])])) }],
            sessionBackupCreatedDirectories: [] },
        } },
      )
    }
    await writeFile(await owned(log), `${events.map(row => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 })
    await mkdir(join(session, 'inner'), { mode: 0o700 })
    await writeFile(await owned(join(session, 'inner', 'metadata.json')), '{"retained":true}\n', { mode: 0o600 })
    const backup = await createBackup({}, SESSION, { home, title: 'Verification fixture', stamp: '20261202-120000' })
    const manifestPath = join(backup.path, 'backup.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.equal(manifest.version, 4)
    for (const key of ['generatedFiles', 'artifactFiles', 'attachmentFiles']) assert.equal(manifest[key].entries.length, 1, `fixture includes ${key}`)
    await run({ root, home, cwd, session, output, artifact, image, imageBytes, log, backup, manifest, manifestPath, owned })
  } finally {
    assert.equal(await realpath(root), root)
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith(PREFIX))
    await rm(root, { recursive: true, force: true })
  }
}

async function verifyReadOnly(f, path = f.backup.path) {
  const before = await snapshot(f.root)
  const result = await verifyBackup(path, { home: f.home, backupRoot: backupRoot(f.home) })
  assert.deepEqual(await snapshot(f.root), before, 'verification never restores, consumes, edits, or removes files')
  assert.equal(result.path, path)
  assert.equal(result.sessionId, SESSION)
  assert.ok(Number.isFinite(Date.parse(result.verifiedAt)), 'verification records a valid timestamp')
  assert.deepEqual(Object.keys(result.checks).sort(), ['artifacts', 'attachments', 'generated', 'logs'])
  return result
}

async function expectInvalid(f, part) {
  const result = await verifyReadOnly(f)
  assert.equal(result.status, 'invalid')
  assert.equal(result.checks[part].status, 'invalid', `the ${part} failure is identified`)
  assert.ok(result.errors.some(error => error.part === part && typeof error.reason === 'string' && error.reason.length > 0))
  return result
}

await test('a healthy v4 backup verifies all logs and three real payloads without changing any files', () => fixture(async f => {
  const result = await verifyReadOnly(f)
  assert.equal(result.status, 'healthy')
  assert.deepEqual(result.errors, [])
  for (const part of Object.values(result.checks)) assert.equal(part.status, 'healthy')
}))

await test('log verification detects a same-size content change', () => fixture(async f => {
  const path = join(f.backup.path, 'session.v4.jsonl')
  const original = await readFile(path, 'utf8')
  const changed = original.replace('original', 'modified')
  assert.notEqual(changed, original)
  assert.equal(Buffer.byteLength(changed), Buffer.byteLength(original))
  await writeFile(await f.owned(path), changed, { mode: 0o600 })
  await expectInvalid(f, 'logs')
}))

await test('log verification detects missing and unexpected inventory members', () => fixture(async f => {
  await unlink(await f.owned(join(f.backup.path, 'inner', 'metadata.json')))
  await expectInvalid(f, 'logs')
  await writeFile(await f.owned(join(f.backup.path, 'inner', 'metadata.json')), '{"retained":true}\n', { mode: 0o600 })
  await writeFile(await f.owned(join(f.backup.path, 'unexpected.json')), '{}\n', { mode: 0o600 })
  await expectInvalid(f, 'logs')
}))

for (const [part, key] of [['generated', 'generatedFiles'], ['artifacts', 'artifactFiles'], ['attachments', 'attachmentFiles']]) {
  await test(`verification identifies corrupted ${part} payloads without changing originals`, () => fixture(async f => {
    await writeFile(await f.owned(join(f.backup.path, f.manifest[key].entries[0].payload)), 'damaged payload', { mode: 0o600 })
    await expectInvalid(f, part)
    assert.equal(await readFile(f.output, 'utf8'), 'generated report')
    assert.deepEqual(await readFile(f.image), f.imageBytes)
    assert.deepEqual(await readFile(f.artifact.path), Buffer.from([0, 17, 255, 32, 128]))
  }))
}

await test('a v4 backup without its log fingerprint cannot claim verified health', () => fixture(async f => {
  const changed = structuredClone(f.manifest)
  delete changed.inventory
  await writeFile(await f.owned(f.manifestPath), `${JSON.stringify(changed)}\n`, { mode: 0o600 })
  await expectInvalid(f, 'logs')
}))

await test('legacy logs and absent payload manifests are explicitly unverified, not healthy', () => fixture(async f => {
  const legacyPath = join(backupRoot(f.home), SESSION, '20261201-010203-legacy')
  await mkdir(legacyPath, { mode: 0o700 })
  await writeFile(await f.owned(join(legacyPath, 'session.v4.jsonl')), 'legacy log bytes', { mode: 0o600 })
  await writeFile(await f.owned(join(legacyPath, 'backup.json')), JSON.stringify({
    version: 1, sessionId: SESSION, createdAt: '2026-12-01T01:02:03.000Z', sourcePath: f.session, consistent: true,
  }), { mode: 0o600 })
  const result = await verifyReadOnly(f, legacyPath)
  assert.equal(result.status, 'limited')
  assert.deepEqual(result.errors, [])
  for (const part of Object.values(result.checks)) {
    assert.equal(part.status, 'unverified')
    assert.equal(part.legacy, true)
    assert.ok(part.reason)
  }
}))

await test('missing backup manifests and paths outside the backup root are rejected without mutation', () => fixture(async f => {
  const missing = join(backupRoot(f.home), SESSION, '20261201-010203-missing')
  await mkdir(missing, { mode: 0o700 })
  const before = await snapshot(f.root)
  await assert.rejects(verifyBackup(missing, { home: f.home }), error => error.status === 400)
  await assert.rejects(verifyBackup(f.cwd, { home: f.home }), error => error.status === 400)
  assert.deepEqual(await snapshot(f.root), before)
}))

await test('a linked backup directory is rejected without following it', () => fixture(async f => {
  const linked = join(backupRoot(f.home), SESSION, '20261201-010203-linked')
  await symlink(f.backup.path, await f.owned(linked))
  const before = await snapshot(f.root)
  await assert.rejects(verifyBackup(linked, { home: f.home }), error => error.code === 'session-backup/unsafe-path')
  assert.deepEqual(await snapshot(f.root), before)
}))

await test('keepBackup restores a verified session while retaining its recovery copy', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  const result = await restoreBackup(f.backup.path, { home: f.home, keepBackup: true })
  assert.equal(result.backupConsumed, false)
  assert.equal(await exists(f.backup.path), true)
  assert.deepEqual(await readFile(join(f.session, 'session.v4.jsonl')), await readFile(join(f.backup.path, 'session.v4.jsonl')))
  assert.equal((await verifyReadOnly(f)).status, 'healthy')
}))

await test('the default restore policy still consumes its verified backup', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  const result = await restoreBackup(f.backup.path, { home: f.home })
  assert.equal(result.backupConsumed, true)
  assert.equal(await exists(f.backup.path), false)
  assert.equal(await exists(join(f.session, 'session.v4.jsonl')), true)
}))

await test('restoring a generated file with native ownership preserves its new provenance receipt', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  await unlink(await f.owned(f.output))
  const result = await restoreBackup(f.backup.path, { home: f.home, keepBackup: true })
  assert.equal(result.generatedFiles.restored, 1)
  assert.equal(result.backupConsumed, false)
  assert.equal(await readFile(f.output, 'utf8'), 'generated report')
  assert.equal(await exists(join(f.session, GENERATED_RESTORE_RECEIPT_FILE)), true, 'restored ownership is saved after verifying the copied log bytes')
  const next = await createBackup({}, SESSION, { home: f.home })
  const manifest = JSON.parse(await readFile(join(next.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.generatedFiles.entries.length, 1, 'a subsequent backup can still prove and capture the restored output')
}, { nativeOwnership: true }))

await test('restore refuses corrupt log fingerprints before exposing a session or consuming the backup', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  const path = join(f.backup.path, 'session.v4.jsonl')
  const text = await readFile(path, 'utf8')
  await writeFile(await f.owned(path), text.replace('original', 'modified'), { mode: 0o600 })
  const before = await snapshot(f.root)
  await assert.rejects(restoreBackup(f.backup.path, { home: f.home }))
  assert.equal(await exists(f.session), false)
  assert.equal(await exists(f.backup.path), true)
  assert.deepEqual(await snapshot(f.root), before, 'refused restore leaves backup and original payloads untouched')
}))

await test('post-copy log verification rolls back a corrupted restore and keeps its backup', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  const moduleUrl = new URL('../index.js', import.meta.url)
  let source = await readFile(moduleUrl, 'utf8')
  assert.ok(source.includes('copyFile, cp, lstat,'), 'fault injection addresses the current filesystem import')
  source = source.replace('copyFile, cp, lstat,', 'copyFile, cp as nativeCp, lstat,')
  source = source.replace(/from (['"])(\.\/[^'"]+)\1/g, (_match, _quote, specifier) => `from ${JSON.stringify(new URL(specifier, moduleUrl).href)}`)
  source += `\nlet injectedRestoreCopyFailure = false\nasync function cp(source, destination, options) {\n  const result = await nativeCp(source, destination, options)\n  if (destination === ${JSON.stringify(join(f.session, 'session.v4.jsonl'))} && !injectedRestoreCopyFailure) {\n    injectedRestoreCopyFailure = true\n    const content = await readFile(destination, 'utf8')\n    await writeFile(destination, content.replace('original', 'modified'))\n  }\n  return result\n}\n`
  const isolated = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  await assert.rejects(isolated.restoreBackup(f.backup.path, { home: f.home }))
  assert.equal(await exists(f.session), false, 'newly created session directory was rolled back')
  assert.equal(await exists(f.backup.path), true, 'last recovery copy remains available')
  assert.equal((await verifyReadOnly(f)).status, 'healthy', 'the source backup was never damaged by restore rollback')
}))
