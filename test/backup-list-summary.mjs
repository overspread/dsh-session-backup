/** Backup-list archive summaries: declared counts without reading payload bytes. */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { listBackups } from '../index.js'

const PREFIX = 'dsh-backup-list-summary-'
const SESSION = 'session-summary'
const objectEntry = name => ({ name, path: `/workspace/${name}`, bytes: 3, sha256: 'a'.repeat(64), payload: `.generated-files/${name}` })

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  try { await run(root) }
  finally {
    assert.equal(dirname(root), parent)
    assert.equal(basename(root).startsWith(PREFIX), true)
    await rm(root, { recursive: true, force: true })
  }
}

async function snapshot(root, dirName, manifest) {
  const path = join(root, SESSION, dirName)
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (manifest !== undefined) {
    await writeFile(join(path, 'backup.json'), JSON.stringify({
      sessionId: SESSION, title: 'Summary fixture', createdAt: '2026-12-20T00:00:00.000Z',
      version: 4, sourcePath: '/workspace/session', consistent: true, ...manifest,
    }, null, 2) + '\n', { mode: 0o600 })
  }
  return path
}

test('backup list reports declared file, folder and skipped counts without reading payloads', () => fixture(async root => {
  await snapshot(root, '2026-12-20-000001-complete', {
    generatedFiles: {
      entries: [objectEntry('report.txt'), null, 'not-an-entry'],
      directories: [{ name: 'output', path: '/workspace/output', bytes: 0 }],
      skipped: [{ name: 'changed.txt', path: '/workspace/changed.txt', reason: 'changed' }],
    },
    artifactFiles: {
      entries: [{ id: `artifact:${'b'.repeat(64)}`, name: 'registered.csv', bytes: 4, sha256: 'b'.repeat(64) }],
      skipped: [{ id: 'artifact:skipped', name: 'gone.csv', reason: 'missing' }],
    },
    attachmentFiles: {
      entries: [
        { id: `file:${'c'.repeat(64)}`, kind: 'file', sha256: 'c'.repeat(64), bytes: 5, aliases: [{ name: 'upload.txt' }] },
        { id: `image:${'d'.repeat(64)}`, kind: 'image', sha256: 'd'.repeat(64), bytes: 6 },
      ],
    },
  })
  await snapshot(root, '2026-12-20-000002-empty', {
    generatedFiles: { entries: [], directories: [], skipped: [] },
    artifactFiles: { entries: [], skipped: [] },
    attachmentFiles: { entries: [] },
  })
  await snapshot(root, '2026-12-20-000003-legacy', {
    generatedFiles: { entries: [objectEntry('legacy.txt')] },
  })
  await snapshot(root, '2026-12-20-000004-unknown', undefined)

  // No payload files exist in this fixture: the summary is declaration-only.
  const rows = await listBackups(root)
  const byDir = new Map(rows.map(row => [row.dirName, row]))
  assert.deepEqual(byDir.get('2026-12-20-000001-complete').fileSummary, { state: 'complete', files: 4, directories: 1, skipped: 2 })
  assert.deepEqual(byDir.get('2026-12-20-000002-empty').fileSummary, { state: 'empty', files: 0, directories: 0, skipped: 0 })
  assert.deepEqual(byDir.get('2026-12-20-000003-legacy').fileSummary, { state: 'partial', files: 1, directories: 0, skipped: 0 })
  assert.deepEqual(byDir.get('2026-12-20-000004-unknown').fileSummary, { state: 'unknown', files: null, directories: null, skipped: null })

  assert.deepEqual(byDir.get('2026-12-20-000001-complete').payloads, { generated: true, artifacts: true, attachments: true })
  assert.deepEqual(byDir.get('2026-12-20-000003-legacy').payloads, { generated: true, artifacts: false, attachments: false })
  assert.deepEqual(byDir.get('2026-12-20-000004-unknown').payloads, { generated: false, artifacts: false, attachments: false })
  assert.deepEqual(new Set(rows.map(row => row.dirName)), new Set([
    '2026-12-20-000001-complete', '2026-12-20-000002-empty', '2026-12-20-000003-legacy', '2026-12-20-000004-unknown',
  ]), 'every snapshot remains listed exactly once')
}))

test('a skipped-only complete manifest is not reported as empty and a manifest without declared lists is partial', () => fixture(async root => {
  await snapshot(root, '2026-12-20-000005-skipped-only', {
    generatedFiles: { entries: [], directories: [], skipped: [{ name: 'skip.txt', path: '/workspace/skip.txt', reason: 'changed' }] },
    artifactFiles: { entries: [], skipped: [] },
    attachmentFiles: { entries: [] },
  })
  await snapshot(root, '2026-12-20-000006-undeclared', { version: 1, files: 1 })
  const byDir = new Map((await listBackups(root)).map(row => [row.dirName, row]))
  assert.deepEqual(byDir.get('2026-12-20-000005-skipped-only').fileSummary, { state: 'complete', files: 0, directories: 0, skipped: 1 })
  assert.deepEqual(byDir.get('2026-12-20-000006-undeclared').fileSummary, { state: 'partial', files: 0, directories: 0, skipped: 0 })
}))
