/** Backup health and restore-policy regressions; every mutation stays in mkdtemp fixtures. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { backupRoot, createBackup, restoreBackup, verifyBackup } from '../index.js'
import { ARTIFACT_BACKUP_DIRECTORY, SessionArtifactStore } from '../artifacts.js'
import { GENERATED_DIRECTORY, GENERATED_RESTORE_RECEIPT_FILE } from '../generated-files.js'
import { ATTACHMENT_BACKUP_DIRECTORY } from '../attachment-payload.js'

const SESSION = 'session-verification-fixture'
const PREFIX = 'dsh-backup-verification-'
const hash = value => createHash('sha256').update(value).digest('hex')
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const SESSION_FILES_POLICY = 'session-files-v1'
const POLICY_FILES = {
  '.DS_Store': Buffer.from([0, 255, 16, 128, 32, 0]),
  'inner/.DS_Store': Buffer.from([0, 254, 17, 129, 33, 0]),
  'inner/session.lock': Buffer.from('nested lock belongs to session bytes\n'),
  'session.lock': Buffer.from('root runtime lock is excluded\n'),
}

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

async function fixture(run, { nativeOwnership = false, generated = true, artifacts = true, attachments = true,
  skippedGenerated = false, skippedArtifact = false, outputContent = 'generated report', sessionFiles = {} } = {}) {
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
    await writeFile(await owned(output), outputContent, { mode: 0o600 })
    const store = new SessionArtifactStore(home)
    const artifact = artifacts ? await store.save(SESSION, 'registered.bin', Buffer.from([0, 17, 255, 32, 128])) : undefined
    if (skippedArtifact) {
      const missing = await store.save(SESSION, 'missing.bin', Buffer.from('missing artifact'))
      await unlink(await owned(missing.path))
    }
    const imageBytes = Buffer.from('fixture image payload')
    const imageHash = hash(imageBytes)
    const image = join(home, 'attachments', 'v1', 'objects', imageHash.slice(0, 2), imageHash)
    if (attachments) {
      await mkdir(dirname(image), { recursive: true, mode: 0o700 })
      await writeFile(await owned(image), imageBytes, { mode: 0o600 })
    }
    const log = join(session, 'session.v4.jsonl')
    const events = [
      { type: 'session', version: 4, id: SESSION, cwd, createdAt: 1, isSeeded: false, delegationDepth: 0 },
      { type: 'fixture', data: { marker: 'original' } },
    ]
    const presented = []
    if (generated) presented.push({ path: output })
    if (skippedGenerated) presented.push({ path: join(cwd, 'missing-report.txt') })
    if (presented.length > 0) events.push({ type: 'deliverables/presented', data: { files: presented } })
    if (attachments) events.push({ type: 'user/message', data: { content: [{ attachment: { attachmentId: `sha256:${imageHash}`, bytes: imageBytes.length, mediaType: 'image/png', width: 1, height: 1 } }] } })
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
    for (const [path, bytes] of Object.entries(sessionFiles)) {
      await writeFile(await owned(join(session, path)), bytes, { mode: 0o600 })
    }
    const backup = await createBackup({}, SESSION, { home, title: 'Verification fixture', stamp: '20261202-120000' })
    const manifestPath = join(backup.path, 'backup.json')
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
    assert.equal(manifest.version, 4)
    for (const [key, included] of [['generatedFiles', generated], ['artifactFiles', artifacts], ['attachmentFiles', attachments]]) {
      assert.equal(manifest[key].entries.length, Number(included), `fixture includes expected ${key}`)
    }
    assert.equal(manifest.generatedFiles.skipped.length, Number(skippedGenerated))
    assert.equal(manifest.artifactFiles.skipped.length, Number(skippedArtifact))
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

/** Reproduce the omitted files and unmarked inventory of a pre-policy v4 backup. */
async function legacyInventoryBackup(f) {
  const legacy = structuredClone(f.manifest)
  delete legacy.logInventoryPolicy
  const removed = legacy.inventory.filter(line => ['.DS_Store', 'session.lock'].includes(basename(line.slice(0, line.lastIndexOf(':')))))
  legacy.inventory = legacy.inventory.filter(line => !removed.includes(line))
  for (const line of removed) {
    const path = join(f.backup.path, line.slice(0, line.lastIndexOf(':')))
    const bytes = (await readFile(path)).length
    await unlink(await f.owned(path))
    legacy.files -= 1
    legacy.bytes -= bytes
  }
  await writeFile(await f.owned(f.manifestPath), JSON.stringify(legacy), { mode: 0o600 })
  return legacy
}

await test('a healthy v4 backup verifies all logs and three real payloads without changing any files', () => fixture(async f => {
  const result = await verifyReadOnly(f)
  assert.equal(result.status, 'healthy')
  assert.deepEqual(result.errors, [])
  for (const part of Object.values(result.checks)) assert.equal(part.status, 'healthy')
}))

await test('session-files-v1 preserves raw root and nested metadata and nested locks through backup and restore', () => fixture(async f => {
  assert.equal(f.manifest.logInventoryPolicy, SESSION_FILES_POLICY)
  for (const [path, bytes] of Object.entries(POLICY_FILES)) {
    const captured = join(f.backup.path, path)
    if (path === 'session.lock') {
      assert.equal(await exists(captured), false, 'only the runtime lock at the session root is omitted')
      assert.ok(!f.manifest.inventory.some(line => line.startsWith('session.lock:')))
    } else {
      assert.deepEqual(await readFile(captured), bytes, path + ' keeps its exact bytes in the backup')
      assert.ok(f.manifest.inventory.includes(path + ':' + hash(bytes)), path + ' is covered by the log inventory')
    }
  }
  assert.equal((await verifyReadOnly(f)).checks.logs.status, 'healthy')
  await rm(await f.owned(f.session), { recursive: true })
  const restored = await restoreBackup(f.backup.path, { home: f.home })
  assert.equal(restored.backupConsumed, true)
  for (const [path, bytes] of Object.entries(POLICY_FILES)) {
    if (path === 'session.lock') assert.equal(await exists(join(f.session, path)), false)
    else assert.deepEqual(await readFile(join(f.session, path)), bytes, path + ' is restored without filtering or text conversion')
  }
}, { generated: false, artifacts: false, attachments: false, sessionFiles: POLICY_FILES }))

await test('changes to the root runtime session.lock alone still reuse the same backup', () => fixture(async f => {
  await writeFile(await f.owned(join(f.session, 'session.lock')), 'changed runtime lease with different size\n', { mode: 0o600 })
  const current = await createBackup({}, SESSION, { home: f.home, title: 'Root lock changed', stamp: '20261205-000001', beforeDelete: false })
  assert.equal(current.reused, true)
  assert.equal(current.updated, false)
  assert.equal(current.path, f.backup.path)
  assert.equal(current.logInventoryPolicy, SESSION_FILES_POLICY)
  assert.equal((await verifyReadOnly(f)).status, 'healthy')
}, { generated: false, artifacts: false, attachments: false, sessionFiles: POLICY_FILES }))

for (const path of ['.DS_Store', 'inner/.DS_Store', 'inner/session.lock']) {
  await test('same-size changes to ' + path + ' create a new snapshot and are detected when archived bytes are damaged', () => fixture(async f => {
    const original = POLICY_FILES[path]
    const changed = Buffer.from(original)
    changed[0] ^= 0xff
    assert.equal(changed.length, original.length)
    assert.notDeepEqual(changed, original)
    await writeFile(await f.owned(join(f.session, path)), changed, { mode: 0o600 })
    const current = await createBackup({}, SESSION, { home: f.home, title: 'Metadata changed', stamp: '20261205-000002', beforeDelete: false })
    assert.equal(current.reused, false, 'unchanged names and sizes cannot authorize reuse when bytes differ')
    assert.notEqual(current.path, f.backup.path)
    assert.deepEqual(await readFile(join(f.backup.path, path)), original, 'the preceding snapshot stays intact')
    assert.deepEqual(await readFile(join(current.path, path)), changed)
    assert.equal((await verifyReadOnly(f, current.path)).checks.logs.status, 'healthy')
    await writeFile(await f.owned(join(current.path, path)), original, { mode: 0o600 })
    const result = await verifyReadOnly(f, current.path)
    assert.equal(result.status, 'invalid')
    assert.equal(result.checks.logs.status, 'invalid')
    await rm(await f.owned(f.session), { recursive: true })
    const before = await snapshot(f.root)
    await assert.rejects(restoreBackup(current.path, { home: f.home }))
    assert.equal(await exists(f.session), false)
    assert.deepEqual(await snapshot(f.root), before, 'a damaged metadata or nested lock copy cannot be restored')
  }, { generated: false, artifacts: false, attachments: false, sessionFiles: POLICY_FILES }))
}

await test('Finder metadata added after publication does not invalidate or duplicate an intact backup', () => fixture(async f => {
  for (const path of ['.DS_Store', 'inner/.DS_Store']) {
    await writeFile(await f.owned(join(f.backup.path, path)), POLICY_FILES[path], { mode: 0o600 })
  }
  const before = await snapshot(f.backup.path)
  const result = await verifyReadOnly(f)
  assert.equal(result.status, 'healthy')
  assert.deepEqual(result.checks.logs, { status: 'healthy', count: f.manifest.inventory.length })
  const reused = await createBackup({}, SESSION, { home: f.home, beforeDelete: false })
  assert.equal(reused.reused, true)
  assert.equal(reused.path, f.backup.path)
  assert.deepEqual(await snapshot(f.backup.path), before, 'verification and reuse preserve all backup bytes and its saved inventory')
  await writeFile(await f.owned(join(f.backup.path, 'unexpected.json')), '{}\n', { mode: 0o600 })
  await expectInvalid(f, 'logs')
}, { generated: false, artifacts: false, attachments: false }))

for (const [recorded, added] of [['.DS_Store', 'inner/.DS_Store'], ['inner/.DS_Store', '.DS_Store']]) {
  await test('restore preserves recorded Finder metadata at ' + recorded + ' and omits later additions', () => fixture(async f => {
    await writeFile(await f.owned(join(f.backup.path, added)), POLICY_FILES[added], { mode: 0o600 })
    const logBytes = await readFile(f.log)
    await rm(await f.owned(f.session), { recursive: true })
    const restored = await restoreBackup(f.backup.path, { home: f.home })
    assert.equal(restored.backupConsumed, true)
    assert.deepEqual(await readFile(join(f.session, 'session.v4.jsonl')), logBytes)
    assert.deepEqual(await readFile(join(f.session, recorded)), POLICY_FILES[recorded])
    assert.equal(await exists(join(f.session, added)), false, 'post-backup Finder metadata is not restored as session content')
  }, { generated: false, artifacts: false, attachments: false, sessionFiles: { [recorded]: POLICY_FILES[recorded] } }))

  await test('missing recorded Finder metadata at ' + recorded + ' still fails verification and restore', () => fixture(async f => {
    await unlink(await f.owned(join(f.backup.path, recorded)))
    await expectInvalid(f, 'logs')
    await rm(await f.owned(f.session), { recursive: true })
    const before = await snapshot(f.root)
    await assert.rejects(restoreBackup(f.backup.path, { home: f.home }))
    assert.deepEqual(await snapshot(f.root), before)
  }, { generated: false, artifacts: false, attachments: false, sessionFiles: { [recorded]: POLICY_FILES[recorded] } }))
}

await test('matching changes to recorded Finder metadata in the source and backup cannot authorize reuse', () => fixture(async f => {
  const changed = Buffer.from(POLICY_FILES['.DS_Store'])
  changed[0] ^= 0xff
  for (const directory of [f.session, f.backup.path]) {
    await writeFile(await f.owned(join(directory, '.DS_Store')), changed, { mode: 0o600 })
  }
  await expectInvalid(f, 'logs')
  const before = await snapshot(f.backup.path)
  const current = await createBackup({}, SESSION, { home: f.home, beforeDelete: false })
  assert.equal(current.reused, false, 'matching live bytes cannot replace the saved fingerprints as proof of integrity')
  assert.notEqual(current.path, f.backup.path)
  assert.equal((await verifyReadOnly(f, current.path)).status, 'healthy')
  assert.deepEqual(await snapshot(f.backup.path), before, 'the older backup and its inventory remain untouched')
}, { generated: false, artifacts: false, attachments: false, sessionFiles: { '.DS_Store': POLICY_FILES['.DS_Store'] } }))

await test('an unrecorded Finder filename cannot hide an unsafe symlink', () => fixture(async f => {
  await symlink(f.log, await f.owned(join(f.backup.path, '.DS_Store')))
  await expectInvalid(f, 'logs')
  await rm(await f.owned(f.session), { recursive: true })
  const before = await snapshot(f.root)
  await assert.rejects(restoreBackup(f.backup.path, { home: f.home }))
  assert.deepEqual(await snapshot(f.root), before)
}, { generated: false, artifacts: false, attachments: false }))

await test('unmarked v4 inventories retain legacy filtering for verification and restore', () => fixture(async f => {
  const legacy = await legacyInventoryBackup(f)
  assert.equal(Object.hasOwn(legacy, 'logInventoryPolicy'), false)
  for (const path of Object.keys(POLICY_FILES)) {
    await writeFile(await f.owned(join(f.backup.path, path)), 'legacy ignored bytes', { mode: 0o600 })
  }
  const result = await verifyReadOnly(f)
  assert.equal(result.status, 'healthy', 'all depths of old .DS_Store and session.lock remain outside old inventories')
  await rm(await f.owned(f.session), { recursive: true })
  const restored = await restoreBackup(f.backup.path, { home: f.home })
  assert.equal(restored.backupConsumed, true)
  assert.equal(await exists(join(f.session, 'session.v4.jsonl')), true)
  assert.equal(await readFile(join(f.session, 'inner', 'metadata.json'), 'utf8'), '{"retained":true}\n')
  for (const path of Object.keys(POLICY_FILES)) assert.equal(await exists(join(f.session, path)), false, path + ' keeps the legacy restore exclusion')
}, { generated: false, artifacts: false, attachments: false, sessionFiles: POLICY_FILES }))

for (const [label, policy] of [['unknown', 'session-files-v2'], ['null', null], ['empty', ''], ['number', 1], ['boolean', false], ['array', []], ['object', {}]]) {
  await test('an explicitly ' + label + ' log inventory policy is invalid and cannot create a restored session', () => fixture(async f => {
    const changed = { ...f.manifest, logInventoryPolicy: policy }
    await writeFile(await f.owned(f.manifestPath), JSON.stringify(changed), { mode: 0o600 })
    await expectInvalid(f, 'logs')
    await rm(await f.owned(f.session), { recursive: true })
    const before = await snapshot(f.root)
    await assert.rejects(restoreBackup(f.backup.path, { home: f.home }))
    assert.equal(await exists(f.session), false)
    assert.equal(await exists(f.backup.path), true)
    assert.deepEqual(await snapshot(f.root), before, 'invalid policy rejection happens before restoration writes')
  }, { generated: false, artifacts: false, attachments: false }))
}

await test('a log-identical unmarked backup cannot be reused by new-policy creation', () => fixture(async f => {
  await legacyInventoryBackup(f)
  assert.equal((await verifyReadOnly(f)).status, 'healthy')
  const current = await createBackup({}, SESSION, { home: f.home, title: 'Policy upgraded', stamp: '20261205-000003', beforeDelete: false })
  assert.equal(current.reused, false, 'matching bytes are insufficient when the old snapshot used a different exclusion policy')
  assert.equal(current.updated, false)
  assert.notEqual(current.path, f.backup.path)
  assert.equal(current.logInventoryPolicy, SESSION_FILES_POLICY)
  assert.equal((await verifyReadOnly(f, current.path)).status, 'healthy')
  assert.equal((await verifyReadOnly(f)).status, 'healthy', 'manual creation retains the legacy recovery copy')
}, { generated: false, artifacts: false, attachments: false }))

await test('beforeDelete safely refreshes an unmarked backup to preserve all current session files', () => fixture(async f => {
  await legacyInventoryBackup(f)
  assert.equal((await verifyReadOnly(f)).status, 'healthy')
  const current = await createBackup({}, SESSION, { home: f.home, beforeDelete: true })
  assert.equal(current.reused, false)
  assert.equal(current.updated, true)
  assert.equal(current.path, f.backup.path, 'the deletion preflight refreshes its existing recovery point')
  const manifest = JSON.parse(await readFile(f.manifestPath, 'utf8'))
  assert.equal(manifest.logInventoryPolicy, SESSION_FILES_POLICY)
  for (const [path, bytes] of Object.entries(POLICY_FILES)) {
    if (path === 'session.lock') assert.equal(await exists(join(current.path, path)), false)
    else {
      assert.deepEqual(await readFile(join(current.path, path)), bytes)
      assert.ok(manifest.inventory.includes(path + ':' + hash(bytes)))
    }
  }
  assert.equal((await verifyReadOnly(f)).status, 'healthy')
}, { generated: false, artifacts: false, attachments: false, sessionFiles: POLICY_FILES }))

for (const [name, included] of [['logs only', undefined], ['only uploads', 'attachments'], ['only generated files', 'generated'], ['only registered objects', 'artifacts']]) {
  await test(`a backup with ${name} marks empty categories absent instead of verified`, () => fixture(async f => {
    const result = await verifyReadOnly(f)
    assert.equal(result.status, 'healthy', 'the contents actually archived are intact')
    assert.deepEqual(result.errors, [])
    assert.deepEqual(result.checks.logs, { status: 'healthy', count: f.manifest.inventory.length })
    for (const part of ['generated', 'artifacts', 'attachments']) {
      assert.deepEqual(result.checks[part], { status: part === included ? 'healthy' : 'absent', count: Number(part === included), skipped: 0 })
    }
  }, { generated: included === 'generated', artifacts: included === 'artifacts', attachments: included === 'attachments' }))
}

for (const [part, flag] of [['generated', 'skippedGenerated'], ['artifacts', 'skippedArtifact']]) {
  for (const included of [false, true]) {
    await test(`${part} with ${included ? 'some' : 'all'} contents skipped is limited and reports the actual archived count`, () => fixture(async f => {
      const result = await verifyReadOnly(f)
      assert.equal(result.status, 'limited')
      assert.deepEqual(result.errors, [], 'a recorded backup omission is distinct from a damaged payload')
      assert.deepEqual(result.checks[part], { status: 'limited', count: Number(included), skipped: 1 })
      for (const empty of ['generated', 'artifacts', 'attachments'].filter(key => key !== part)) {
        assert.deepEqual(result.checks[empty], { status: 'absent', count: 0, skipped: 0 })
      }
    }, { generated: part === 'generated' && included, artifacts: part === 'artifacts' && included, attachments: false, [flag]: true }))
  }
}

await test('a real zero-byte generated file is included and verified', () => fixture(async f => {
  assert.equal(f.manifest.generatedFiles.entries[0].bytes, 0)
  const result = await verifyReadOnly(f)
  assert.equal(result.status, 'healthy')
  assert.deepEqual(result.checks.generated, { status: 'healthy', count: 1, skipped: 0 })
}, { outputContent: '' }))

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
  await test(`a missing declared ${part} copy is invalid rather than absent`, () => fixture(async f => {
    await unlink(await f.owned(join(f.backup.path, f.manifest[key].entries[0].payload)))
    await expectInvalid(f, part)
  }))
  await test(`a required ${part} manifest cannot be treated as an empty category`, () => fixture(async f => {
    const changed = structuredClone(f.manifest)
    delete changed[key]
    await writeFile(await f.owned(f.manifestPath), `${JSON.stringify(changed)}\n`, { mode: 0o600 })
    await expectInvalid(f, part)
  }, { generated: false, artifacts: false, attachments: false }))
}

for (const [part, directory] of [['generated', GENERATED_DIRECTORY], ['artifacts', ARTIFACT_BACKUP_DIRECTORY], ['attachments', ATTACHMENT_BACKUP_DIRECTORY]]) {
  await test(`an empty ${part} manifest cannot hide unexpected payload contents`, () => fixture(async f => {
    await mkdir(await f.owned(join(f.backup.path, directory)), { recursive: true, mode: 0o700 })
    await writeFile(await f.owned(join(f.backup.path, directory, 'unexpected.bin')), 'unexpected bytes', { mode: 0o600 })
    const result = await expectInvalid(f, part)
    assert.equal(result.checks.logs.status, 'healthy', 'the extra payload is identified in its own category')
  }, { generated: false, artifacts: false, attachments: false }))
}

await test('clearing the upload manifest cannot hide attachments still referenced by the logs', () => fixture(async f => {
  const changed = structuredClone(f.manifest)
  changed.attachmentFiles.entries = []
  await rm(await f.owned(join(f.backup.path, ATTACHMENT_BACKUP_DIRECTORY)), { recursive: true, force: true })
  await writeFile(await f.owned(f.manifestPath), `${JSON.stringify(changed)}\n`, { mode: 0o600 })
  const result = await expectInvalid(f, 'attachments')
  assert.equal(result.checks.logs.status, 'healthy')
}))

await test('a v4 backup without its log fingerprint cannot claim verified health', () => fixture(async f => {
  const changed = structuredClone(f.manifest)
  delete changed.inventory
  await writeFile(await f.owned(f.manifestPath), `${JSON.stringify(changed)}\n`, { mode: 0o600 })
  await expectInvalid(f, 'logs')
}))

for (const version of [1, 2, 3, 4]) {
  await test(`version ${version} explicitly malformed log inventories are invalid`, () => fixture(async f => {
    for (const inventory of [null, 'invalid', {}, []]) {
      const changed = { ...f.manifest, version, inventory }
      await writeFile(await f.owned(f.manifestPath), `${JSON.stringify(changed)}\n`, { mode: 0o600 })
      await expectInvalid(f, 'logs')
    }
  }))
}

await test('an empty backup directory with an empty saved inventory cannot claim verified logs', () => fixture(async f => {
  const changed = { ...f.manifest, inventory: [] }
  await unlink(await f.owned(join(f.backup.path, 'session.v4.jsonl')))
  await unlink(await f.owned(join(f.backup.path, 'inner', 'metadata.json')))
  await writeFile(await f.owned(f.manifestPath), `${JSON.stringify(changed)}\n`, { mode: 0o600 })
  await expectInvalid(f, 'logs')
}, { generated: false, artifacts: false, attachments: false }))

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

await test('removed restore-retention requests are rejected without changing the session or backup', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  const before = await snapshot(f.root)
  for (const keepBackup of [true, null, 'true', 1]) {
    await assert.rejects(restoreBackup(f.backup.path, { home: f.home, keepBackup }), error => error.status === 400)
    assert.deepEqual(await snapshot(f.root), before, 'a rejected policy never creates a session or consumes the recovery copy')
  }
}))

await test('the default restore policy still consumes its verified backup', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  const result = await restoreBackup(f.backup.path, { home: f.home })
  assert.equal(result.backupConsumed, true)
  assert.equal(await exists(f.backup.path), false)
  assert.equal(await exists(join(f.session, 'session.v4.jsonl')), true)
}))

await test('an explicit legacy keepBackup false request still consumes its verified backup', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  const result = await restoreBackup(f.backup.path, { home: f.home, keepBackup: false })
  assert.equal(result.backupConsumed, true)
  assert.equal(Object.hasOwn(result, 'backupRetained'), false)
  assert.equal(await exists(f.backup.path), false)
  assert.equal(await exists(join(f.session, 'session.v4.jsonl')), true)
}))

await test('backup removal failure keeps an already-restored session successful and reports the retained copy', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  const warnings = []
  const result = await restoreBackup(f.backup.path, {
    home: f.home,
    operation: { checkpoint(stage) { if (stage === 'remove-backup-starting') throw new Error('fixture checkpoint unavailable') } },
    logger: { warn(message) { warnings.push(message) } },
  })
  assert.equal(result.backupConsumed, false, 'the response does not claim a failed removal succeeded')
  assert.equal(await exists(f.backup.path), true)
  assert.equal(await exists(join(f.session, 'session.v4.jsonl')), true)
  assert.ok(warnings.some(message => message.includes('could not remove the backup')))
}))

await test('restoring a generated file with native ownership preserves its new provenance receipt', () => fixture(async f => {
  await rm(await f.owned(f.session), { recursive: true })
  await unlink(await f.owned(f.output))
  const result = await restoreBackup(f.backup.path, { home: f.home })
  assert.equal(result.generatedFiles.restored, 1)
  assert.equal(result.backupConsumed, true)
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
