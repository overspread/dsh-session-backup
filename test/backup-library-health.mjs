/** Whole-library backup scans report uncertainty and never change stored files. */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import test from 'node:test'
import { backupRoot, createBackup, listBackupContents, restoreBackup, scanBackupLibrary, verifyBackup } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'

const PREFIX = 'dsh-backup-library-health-'
const hash = value => createHash('sha256').update(value).digest('hex')
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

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

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith(PREFIX))
  const home = join(root, 'home')
  await mkdir(home, { recursive: true, mode: 0o700 })
  try { await run({ root, home, backupRoot: backupRoot(home) }) }
  finally {
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true, force: true })
  }
}

async function createFixtureBackup(home, sessionId, stamp) {
  const dir = join(home, 'sessions', 'project', sessionId)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeFile(join(dir, 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', id: sessionId, cwd: '/fixture' })}\n`, { mode: 0o600 })
  return createBackup({}, sessionId, { home, stamp })
}

test('an absent backup root and a readable empty root are distinct read-only states', () => fixture(async f => {
  const absent = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(absent.status, 'empty')
  assert.equal(absent.rootStatus, 'absent')
  assert.equal(absent.summary.discovered, 0)
  await mkdir(f.backupRoot, { recursive: true, mode: 0o700 })
  const empty = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(empty.status, 'empty')
  assert.equal(empty.rootStatus, 'present')
  assert.deepEqual(empty.backups, [])
}))

test('a symlinked backup root is unavailable and is never followed', () => fixture(async f => {
  const outside = join(f.root, 'outside')
  await mkdir(outside, { mode: 0o700 })
  await mkdir(dirname(f.backupRoot), { recursive: true, mode: 0o700 })
  await symlink(outside, f.backupRoot)
  const before = await snapshot(f.root)
  const scan = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(scan.status, 'unavailable')
  assert.equal(scan.rootStatus, 'unavailable')
  assert.equal(scan.issues[0].kind, 'backup-root')
  assert.deepEqual(await snapshot(f.root), before)
}))

test('legacy backups still ignore metadata at every scan level without changing stored files', () => fixture(async f => {
  const backup = await createFixtureBackup(f.home, 'session-health-metadata', '20261204-130001')
  const manifestPath = join(backup.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  delete manifest.logInventoryPolicy
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 })
  const pending = join(f.backupRoot, '.pending')
  const nested = join(backup.path, 'metadata-only')
  await mkdir(pending, { recursive: true, mode: 0o700 })
  await mkdir(nested, { mode: 0o700 })
  const metadata = []
  for (const dir of [f.backupRoot, dirname(backup.path), pending, backup.path, nested]) {
    for (const name of ['.DS_Store', 'session.lock']) {
      const path = join(dir, name)
      await writeFile(path, 'ignored metadata', { mode: 0o600 })
      metadata.push(path)
    }
  }

  const before = await snapshot(f.root)
  const scan = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(scan.status, 'healthy')
  assert.deepEqual(scan.summary, { discovered: 1, healthy: 1, limited: 0, invalid: 0, unreadable: 0, pending: 0, issues: 0 })
  assert.deepEqual(scan.issues, [])
  assert.equal(scan.backups[0].path, backup.path)
  assert.deepEqual(await snapshot(f.root), before, 'metadata is ignored, not removed or rewritten')

  for (const path of metadata) await rm(path)
  const removed = await snapshot(f.root)
  const rescanned = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(rescanned.status, 'healthy')
  assert.deepEqual(rescanned.summary, scan.summary)
  assert.deepEqual(rescanned.issues, [])
  assert.deepEqual(await snapshot(f.root), removed, 'rescanning after metadata removal stays read-only')
}))

test('session-files inventory ignores library metadata and Finder files added after backup creation', () => fixture(async f => {
  const backup = await createFixtureBackup(f.home, 'session-health-session-files', '20261205-020001')
  const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
  assert.equal(manifest.logInventoryPolicy, 'session-files-v1')
  const pending = join(f.backupRoot, '.pending')
  await mkdir(pending, { recursive: true, mode: 0o700 })
  for (const directory of [f.backupRoot, dirname(backup.path), pending]) {
    for (const name of ['.DS_Store', 'session.lock']) {
      await writeFile(join(directory, name), 'library metadata', { mode: 0o600 })
    }
  }
  const clean = await snapshot(f.root)
  const healthy = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(healthy.status, 'healthy')
  assert.deepEqual(healthy.summary, { discovered: 1, healthy: 1, limited: 0, invalid: 0, unreadable: 0, pending: 0, issues: 0 })
  assert.deepEqual(healthy.issues, [], 'library metadata is never treated as a session group or staged backup')
  assert.deepEqual(await snapshot(f.root), clean)

  await writeFile(join(backup.path, '.DS_Store'), 'undeclared backup content', { mode: 0o600 })
  const changed = await snapshot(f.root)
  const scan = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(scan.status, 'healthy')
  assert.deepEqual(scan.summary, healthy.summary)
  assert.deepEqual(scan.issues, [])
  assert.equal(scan.backups[0].path, backup.path)
  assert.equal(scan.backups[0].checks.logs.status, 'healthy')
  assert.deepEqual(scan.backups[0].errors, [])
  assert.deepEqual(await snapshot(f.root), changed, 'the scan leaves the extra metadata and saved fingerprints untouched')
}))

test('a root and pending directory containing only ignored metadata remain empty', () => fixture(async f => {
  const pending = join(f.backupRoot, '.pending')
  await mkdir(pending, { recursive: true, mode: 0o700 })
  await writeFile(join(f.backupRoot, '.DS_Store'), 'root metadata', { mode: 0o600 })
  await writeFile(join(pending, '.DS_Store'), 'staging metadata', { mode: 0o600 })
  const before = await snapshot(f.root)
  const scan = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(scan.status, 'empty')
  assert.equal(scan.rootStatus, 'present')
  assert.deepEqual(scan.summary, { discovered: 0, healthy: 0, limited: 0, invalid: 0, unreadable: 0, pending: 0, issues: 0 })
  assert.deepEqual(await snapshot(f.root), before)
}))

test('explicitly captured .DS_Store deliverables, artifacts, and uploads survive scan and restore while root metadata is ignored', () => fixture(async f => {
  const store = new SessionArtifactStore(f.home)
  const cases = []
  for (const category of ['generated', 'artifacts', 'attachments']) {
    // Upload-name protection is session-scoped, so each source kind has its own
    // session rather than confusing an upload with a same-name deliverable.
    const sessionId = 'session-health-explicit-' + category
    const session = join(f.home, 'sessions', 'project', sessionId)
    const cwd = join(f.root, 'workspace-' + category)
    const bytes = Buffer.from('explicit ' + category + ' .DS_Store contents')
    const events = [{ type: 'session', version: 4, id: sessionId, cwd, createdAt: 1, isSeeded: false, delegationDepth: 0 }]
    await mkdir(session, { recursive: true, mode: 0o700 })
    await mkdir(cwd, { mode: 0o700 })
    let original, alias, artifact
    if (category === 'generated') {
      original = join(cwd, '.DS_Store')
      await writeFile(original, bytes, { mode: 0o600 })
      events.push({ type: 'deliverables/presented', data: { files: [{ path: original }] } })
    } else if (category === 'artifacts') {
      artifact = await store.save(sessionId, '.DS_Store', bytes)
      original = artifact.path
    } else {
      const sha256 = hash(bytes)
      const attachmentRoot = join(f.home, 'attachments', 'v1')
      original = join(attachmentRoot, 'file-objects', sha256.slice(0, 2), sha256)
      alias = join(attachmentRoot, 'files', sha256.slice(0, 2), sha256, '.DS_Store')
      await mkdir(dirname(original), { recursive: true, mode: 0o700 })
      await mkdir(dirname(alias), { recursive: true, mode: 0o700 })
      await writeFile(original, bytes, { mode: 0o600 })
      await link(original, alias)
      events.push({ type: 'user/message', data: { content: [{ attachment: {
        attachmentId: 'sha256:' + sha256, bytes: bytes.length, mediaType: 'application/octet-stream', name: '.DS_Store',
      } }] } })
    }
    await writeFile(join(session, 'session.v4.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 })
    const backup = await createBackup({}, sessionId, { home: f.home, stamp: '20261205-010001' })
    const manifest = JSON.parse(await readFile(join(backup.path, 'backup.json'), 'utf8'))
    const payloadKey = { generated: 'generatedFiles', artifacts: 'artifactFiles', attachments: 'attachmentFiles' }[category]
    assert.equal(manifest[payloadKey].entries.length, 1, 'explicit ' + category + ' content is captured despite its metadata-like name')
    const entry = manifest[payloadKey].entries[0]
    assert.deepEqual(await readFile(join(backup.path, entry.payload)), bytes)
    if (alias) assert.deepEqual(await readFile(join(backup.path, entry.aliases[0].payload)), bytes)
    const contents = await listBackupContents(backup.path, f.backupRoot)
    const file = contents.items.find(item => item.category === category)
    assert.deepEqual(file.names, ['.DS_Store'])
    assert.equal(file.included, true)
    assert.equal(file.bytes, bytes.length)
    assert.equal(contents.includedCounts[category], 1)
    const verification = await verifyBackup(backup.path, { home: f.home, backupRoot: f.backupRoot })
    assert.equal(verification.status, 'healthy')
    assert.deepEqual(verification.checks[category], { status: 'healthy', count: 1, skipped: 0 })
    cases.push({ category, sessionId, session, bytes, original, alias, artifact, backup })
  }

  const rootMetadata = join(f.backupRoot, '.DS_Store')
  await writeFile(rootMetadata, 'ordinary backup-root metadata', { mode: 0o600 })
  const before = await snapshot(f.root)
  const scan = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(scan.status, 'healthy')
  assert.equal(scan.summary.discovered, 3)
  assert.equal(scan.summary.healthy, 3)
  assert.deepEqual(scan.issues, [], 'the root metadata file is not a session group')
  assert.deepEqual(await snapshot(f.root), before, 'scanning preserves captured payloads and ordinary root metadata')

  for (const item of cases) {
    await rm(item.session, { recursive: true })
    await rm(item.original)
    if (item.alias) await rm(item.alias)
    if (item.artifact) await rm(join(f.home, 'session-artifacts', 'registry', item.sessionId + '.json'))
    assert.equal(await exists(item.original), false)
    const restored = await restoreBackup(item.backup.path, { home: f.home, backupRoot: f.backupRoot })
    const resultKey = { generated: 'generatedFiles', artifacts: 'artifactFiles', attachments: 'attachmentFiles' }[item.category]
    assert.equal(restored[resultKey].restored, 1)
    assert.equal(restored.backupConsumed, true)
    assert.deepEqual(await readFile(item.original), item.bytes, 'restoration recovers actual ' + item.category + ' content')
    if (item.alias) {
      assert.equal(basename(item.alias), '.DS_Store')
      assert.deepEqual(await readFile(item.alias), item.bytes)
    } else if (item.artifact) {
      const files = await store.files(item.sessionId)
      assert.equal(files[0].name, '.DS_Store')
      assert.ok(files[0].paths.includes(item.original))
    } else assert.equal(basename(item.original), '.DS_Store')
    const renewed = await createBackup({}, item.sessionId, { home: f.home, stamp: '20261205-010002' })
    const contents = await listBackupContents(renewed.path, f.backupRoot)
    assert.deepEqual(contents.items.find(file => file.category === item.category).names, ['.DS_Store'], 'restored file details retain the exact captured name')
  }
  assert.equal(await readFile(rootMetadata, 'utf8'), 'ordinary backup-root metadata')
  const rescanned = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(rescanned.status, 'healthy')
  assert.equal(rescanned.summary.healthy, 3)
  assert.deepEqual(rescanned.issues, [])
}))

test('unknown regular files, hidden files, and symlinks are still reported', () => fixture(async f => {
  const backup = await createFixtureBackup(f.home, 'session-health-unknown', '20261204-130002')
  const invalidPaths = [
    join(f.backupRoot, 'unexpected-file'),
    join(f.backupRoot, '.unexpected-hidden'),
    join(dirname(backup.path), 'unexpected-file'),
    join(dirname(backup.path), '.unexpected-hidden'),
  ]
  for (const path of invalidPaths) await writeFile(path, 'unexpected contents', { mode: 0o600 })
  const linked = join(f.backupRoot, '.unexpected-link')
  await symlink(dirname(backup.path), linked)
  invalidPaths.push(linked)
  const pending = join(f.backupRoot, '.pending')
  await mkdir(pending, { recursive: true, mode: 0o700 })
  await writeFile(join(pending, '.unknown-pending'), 'unfinished', { mode: 0o600 })

  const before = await snapshot(f.root)
  const scan = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(scan.status, 'invalid')
  assert.equal(scan.summary.healthy, 1)
  assert.equal(scan.summary.unreadable, invalidPaths.length)
  assert.equal(scan.summary.pending, 1)
  for (const path of invalidPaths) {
    assert.ok(scan.issues.some(issue => issue.path === path && issue.code === 'session-backup/unsafe-path' && issue.severity === 'invalid'), path)
  }
  assert.deepEqual(await snapshot(f.root), before, 'unknown entries remain visible and untouched')
}))

test('the full scan distinguishes healthy, legacy-limited, corrupt, malformed, unsafe, and pending entries', () => fixture(async f => {
  const healthy = await createFixtureBackup(f.home, 'session-health-good', '20261202-120001')
  const legacy = await createFixtureBackup(f.home, 'session-health-legacy', '20261202-120002')
  const corrupt = await createFixtureBackup(f.home, 'session-health-corrupt', '20261202-120003')
  const missingManifest = await createFixtureBackup(f.home, 'session-health-manifest', '20261202-120004')

  const legacyPath = join(legacy.path, 'backup.json')
  const legacyManifest = JSON.parse(await readFile(legacyPath, 'utf8'))
  legacyManifest.version = 2
  delete legacyManifest.inventory
  delete legacyManifest.generatedFiles
  delete legacyManifest.artifactFiles
  delete legacyManifest.attachmentFiles
  await writeFile(legacyPath, JSON.stringify(legacyManifest), { mode: 0o600 })

  const corruptLog = join(corrupt.path, 'session.v4.jsonl')
  await writeFile(corruptLog, (await readFile(corruptLog, 'utf8')).replace('fixture', 'changed'), { mode: 0o600 })
  await rm(join(missingManifest.path, 'backup.json'))

  const invalidGroup = join(f.backupRoot, 'invalid group')
  await mkdir(invalidGroup, { recursive: true, mode: 0o700 })
  await mkdir(join(invalidGroup, 'not-a-backup'), { mode: 0o700 })
  const unsafeGroup = join(f.backupRoot, 'session-health-link')
  await symlink(join(f.backupRoot, 'session-health-good'), unsafeGroup)
  const unsafeEntry = join(f.backupRoot, 'session-health-good', '20261202-120005-linked')
  await symlink(healthy.path, unsafeEntry)
  const staged = join(f.backupRoot, '.pending', randomUUID(), 'new')
  await mkdir(staged, { recursive: true, mode: 0o700 })
  await writeFile(join(staged, 'partial'), 'not published', { mode: 0o600 })

  const before = await snapshot(f.root)
  const scan = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(scan.rootStatus, 'present')
  assert.equal(scan.status, 'invalid')
  assert.ok(Number.isFinite(Date.parse(scan.scannedAt)))
  assert.equal(scan.summary.healthy, 1)
  assert.equal(scan.summary.limited, 1)
  assert.equal(scan.summary.invalid, 2, 'corrupt and malformed discovered backups are invalid')
  assert.ok(scan.summary.unreadable >= 2, 'unsafe paths and invalid group names remain separately visible')
  assert.equal(scan.summary.pending, 1)
  const healthyResult = scan.backups.find(item => item.path === healthy.path)
  assert.equal(healthyResult.status, 'healthy')
  for (const part of ['generated', 'artifacts', 'attachments']) {
    assert.deepEqual(healthyResult.checks[part], { status: 'absent', count: 0, skipped: 0 }, `${part} has no archived contents to verify`)
  }
  assert.equal(scan.backups.find(item => item.path === legacy.path).status, 'limited')
  assert.equal(scan.backups.find(item => item.path === corrupt.path).status, 'invalid')
  assert.equal(scan.backups.find(item => item.path === missingManifest.path).status, 'invalid')
  assert.ok(scan.issues.some(issue => issue.kind === 'session-group-name'))
  assert.ok(scan.issues.some(issue => issue.code === 'session-backup/unsafe-path'))
  assert.deepEqual(await snapshot(f.root), before, 'health scans do not modify, move, repair, or delete anything')
}))

test('valid skipped file records limit verification and scan counts without changing stored contents', () => fixture(async f => {
  const healthy = await createFixtureBackup(f.home, 'session-health-complete', '20261204-120001')
  const skipped = await createFixtureBackup(f.home, 'session-health-skipped', '20261204-120002')
  const manifestPath = join(skipped.path, 'backup.json')
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  manifest.generatedFiles.skipped = [{
    path: join(f.root, 'workspace', 'missing-report.txt'),
    reason: 'Generated source is missing and no valid prior copy exists',
  }]
  manifest.artifactFiles.skipped = [{
    id: 'a'.repeat(32), name: 'missing-artifact.txt',
    reason: 'Registered artifact is missing and has no previous backup copy',
  }]
  await writeFile(manifestPath, JSON.stringify(manifest), { mode: 0o600 })

  const before = await snapshot(f.root)
  const scan = await scanBackupLibrary({ home: f.home, backupRoot: f.backupRoot })
  assert.equal(scan.status, 'limited')
  assert.deepEqual(scan.summary, { discovered: 2, healthy: 1, limited: 1, invalid: 0, unreadable: 0, pending: 0, issues: 0 })
  assert.equal(scan.backups.find(item => item.path === healthy.path).status, 'healthy')
  const result = scan.backups.find(item => item.path === skipped.path)
  assert.equal(result.status, 'limited', 'missing captured contents cannot be reported as a fully verified backup')
  assert.equal(result.checks.logs.status, 'healthy')
  assert.ok(result.checks.logs.count > 0)
  assert.deepEqual(result.checks.generated, { status: 'limited', count: 0, skipped: 1 })
  assert.deepEqual(result.checks.artifacts, { status: 'limited', count: 0, skipped: 1 })
  assert.deepEqual(result.checks.attachments, { status: 'absent', count: 0, skipped: 0 })
  assert.deepEqual(result.errors, [], 'valid skipped metadata is a recovery limitation rather than corruption')
  assert.deepEqual(await snapshot(f.root), before, 'scan and verification leave manifests, logs and archived files unchanged')
}))
