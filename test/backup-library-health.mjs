/** Whole-library backup scans report uncertainty and never change stored files. */
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import test from 'node:test'
import { backupRoot, createBackup, scanBackupLibrary } from '../index.js'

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
  assert.equal(scan.backups.find(item => item.path === healthy.path).status, 'healthy')
  assert.equal(scan.backups.find(item => item.path === legacy.path).status, 'limited')
  assert.equal(scan.backups.find(item => item.path === corrupt.path).status, 'invalid')
  assert.equal(scan.backups.find(item => item.path === missingManifest.path).status, 'invalid')
  assert.ok(scan.issues.some(issue => issue.kind === 'session-group-name'))
  assert.ok(scan.issues.some(issue => issue.code === 'session-backup/unsafe-path'))
  assert.deepEqual(await snapshot(f.root), before, 'health scans do not modify, move, repair, or delete anything')
}))
