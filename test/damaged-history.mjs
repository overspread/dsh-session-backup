/** History failures are isolated without discarding the only declared payload. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { backupRoot, createBackup, verifyBackup } from '../index.js'
import { SessionArtifactStore } from '../artifacts.js'

const PREFIX = 'dsh-damaged-history-'
const SESSION = 'session-history'
const categories = { generated: 'generatedFiles', artifacts: 'artifactFiles', attachments: 'attachmentFiles' }

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  const home = join(root, 'home')
  const workspace = join(root, 'workspace')
  const source = join(home, 'sessions', 'fixture', SESSION)
  const owned = async path => {
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    assert.equal(await realpath(root), root)
    assert.equal(await realpath(dirname(target)), dirname(target))
    return target
  }
  const remove = async (path, options) => rm(await owned(path), options)
  try {
    for (const path of [home, workspace, source]) await mkdir(path, { recursive: true, mode: 0o700 })
    const generated = join(workspace, 'report.txt')
    await writeFile(generated, 'healthy generated file', { mode: 0o600 })
    const store = new SessionArtifactStore(home)
    const artifact = await store.save(SESSION, 'registered.txt', 'healthy registered object')
    const data = 'healthy uploaded image'
    const sha256 = createHash('sha256').update(data).digest('hex')
    const attachment = join(home, 'attachments', 'v1', 'objects', sha256.slice(0, 2), sha256)
    await mkdir(dirname(attachment), { recursive: true, mode: 0o700 })
    await writeFile(attachment, data, { mode: 0o600 })
    const log = join(source, 'session.v4.jsonl')
    const records = [
      { type: 'session', id: SESSION, cwd: workspace, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 },
      { type: 'deliverables/presented', data: { files: [{ path: generated }] } },
      { type: 'message', content: [{ attachmentId: `sha256:${sha256}`, bytes: Buffer.byteLength(data), mediaType: 'image/png', width: 1, height: 1 }] },
    ]
    await writeFile(log, records.map(JSON.stringify).join('\n') + '\n', { mode: 0o600 })
    const create = options => createBackup({}, SESSION, { home, ...options })
    const group = join(backupRoot(home), SESSION)
    const damage = async (copy, part) => {
      assert.equal(copy[categories[part]].entries.length, 1, JSON.stringify(copy[categories[part]]))
      const path = join(copy.path, copy[categories[part]].entries[0].payload)
      await writeFile(await owned(path), 'damaged archived bytes', { mode: 0o600 })
      return path
    }
    await run({ root, home, source, log, group, generated, artifact: artifact.path, attachment, owned, remove, create, damage })
  } finally {
    assert.equal(await realpath(root), root)
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith(PREFIX))
    await rm(root, { recursive: true, force: true })
  }
}

function warned(result, part, path) {
  assert.ok(result.warnings?.some(message => typeof message === 'string' && message.includes(part) && message.includes(path)), JSON.stringify(result.warnings))
}

for (const beforeDelete of [false, true]) {
  for (const part of Object.keys(categories)) {
    test(`${part}: healthy source survives damaged history (beforeDelete=${beforeDelete})`, () => fixture(async f => {
      const first = await f.create()
      const manifest = await readFile(join(first.path, 'backup.json'), 'utf8')
      const damaged = await f.damage(first, part)
      const next = await f.create({ beforeDelete })
      assert.equal(next.reused, false)
      assert.equal(next.updated, false)
      assert.notEqual(next.path, first.path)
      assert.equal((await readdir(f.group)).length, 2)
      assert.equal(await readFile(damaged, 'utf8'), 'damaged archived bytes')
      assert.equal(await readFile(join(first.path, 'backup.json'), 'utf8'), manifest)
      warned(next, part, first.path)
      assert.equal((await verifyBackup(next.path, { home: f.home })).status, 'healthy')
    }))
  }

  for (const part of ['generated', 'artifacts']) {
    test(`${part}: missing source uses older healthy history (beforeDelete=${beforeDelete})`, () => fixture(async f => {
      const first = await f.create()
      await appendFile(await f.owned(f.log), '{"type":"checkpoint","value":2}\n')
      const damaged = await f.create()
      await f.damage(damaged, part)
      await f.remove(f[part === 'generated' ? 'generated' : 'artifact'])
      const next = await f.create({ beforeDelete })
      assert.equal(next.reused, false)
      assert.equal(next.updated, false)
      assert.notEqual(next.path, damaged.path)
      assert.deepEqual(next[categories[part]], first[categories[part]])
      warned(next, part, damaged.path)
      assert.equal((await verifyBackup(next.path, { home: f.home })).status, 'healthy')
      assert.equal((await readdir(f.group)).length, 3)
    }))

    test(`${part}: missing source and sole damaged payload rejects an empty backup (beforeDelete=${beforeDelete})`, () => fixture(async f => {
      const first = await f.create()
      const damaged = await f.damage(first, part)
      await f.remove(f[part === 'generated' ? 'generated' : 'artifact'])
      if (part === 'artifacts') await f.remove(join(f.home, 'session-artifacts', 'registry', `${SESSION}.json`))
      await assert.rejects(f.create({ beforeDelete }), /prior|history|only|recaptur/i)
      assert.equal((await readdir(f.group)).length, 1)
      assert.equal(await readFile(damaged, 'utf8'), 'damaged archived bytes')
      assert.equal((await lstat(f.source)).isDirectory(), true)
    }))
  }

  test(`attachments: missing live source stays strict (beforeDelete=${beforeDelete})`, () => fixture(async f => {
    const first = await f.create()
    await f.damage(first, 'attachments')
    await f.remove(f.attachment)
    await assert.rejects(f.create({ beforeDelete }), /[Mm]issing attachment/)
    assert.equal((await readdir(f.group)).length, 1)
    assert.equal((await lstat(f.source)).isDirectory(), true)
  }))
}

for (const [part, key] of Object.entries(categories)) {
  test(`${part}: missing payload metadata is reported while the healthy source is recaptured`, () => fixture(async f => {
    const first = await f.create()
    const path = join(first.path, 'backup.json')
    const old = JSON.parse(await readFile(path, 'utf8'))
    delete old[key]
    await writeFile(await f.owned(path), JSON.stringify(old), { mode: 0o600 })
    const next = await f.create({ beforeDelete: true })
    assert.notEqual(next.path, first.path)
    assert.equal(next.updated, false)
    warned(next, part, first.path)
    assert.equal((await verifyBackup(next.path, { home: f.home })).status, 'healthy')
  }))
}

test('missing manifest is retained and reported while all live payloads are recaptured', () => fixture(async f => {
  const first = await f.create()
  await f.remove(join(first.path, 'backup.json'))
  const next = await f.create({ beforeDelete: true })
  assert.notEqual(next.path, first.path)
  assert.equal(next.updated, false)
  warned(next, 'metadata', first.path)
  assert.equal((await readdir(f.group)).length, 2)
  assert.equal((await verifyBackup(next.path, { home: f.home })).status, 'healthy')
}))

test('partial metadata without a source path cannot authorize replacing history', () => fixture(async f => {
  const first = await f.create()
  const path = join(first.path, 'backup.json')
  const old = JSON.parse(await readFile(path, 'utf8'))
  delete old.sourcePath
  await writeFile(await f.owned(path), JSON.stringify(old), { mode: 0o600 })
  const next = await f.create({ beforeDelete: true })
  assert.notEqual(next.path, first.path)
  warned(next, 'metadata', first.path)
  assert.equal((await verifyBackup(next.path, { home: f.home })).status, 'healthy')
}))

test('a damaged log cannot be reused or replaced even when the current log is healthy', () => fixture(async f => {
  const first = await f.create()
  await appendFile(await f.owned(join(first.path, 'session.v4.jsonl')), '{"type":"checkpoint","unexpected":true}\n')
  const next = await f.create({ beforeDelete: true })
  assert.notEqual(next.path, first.path)
  warned(next, 'logs', first.path)
  assert.equal((await verifyBackup(next.path, { home: f.home })).status, 'healthy')
}))

test('a matching healthy backup can be reused alongside older damaged history', () => fixture(async f => {
  const first = await f.create()
  await f.damage(first, 'artifacts')
  const next = await f.create()
  const reused = await f.create({ beforeDelete: true })
  assert.equal(reused.path, next.path)
  assert.equal(reused.reused, true)
  warned(reused, 'artifacts', first.path)
  assert.equal((await readdir(f.group)).length, 2)
}))

for (const changedLog of [false, true]) {
  test(`a replacement damaged during capture is retained (changedLog=${changedLog})`, () => fixture(async f => {
    const first = await f.create()
    if (changedLog) await appendFile(await f.owned(f.log), '{"type":"checkpoint","value":2}\n')
    let damaged
    const next = await f.create({ beforeDelete: true, operation: { async checkpoint(stage) {
      if (stage === 'backup-capturing') damaged = await f.damage(first, 'artifacts')
    } } })
    assert.notEqual(next.path, first.path)
    assert.equal(next.reused, false)
    assert.equal(next.updated, false)
    assert.equal(await readFile(damaged, 'utf8'), 'damaged archived bytes')
    warned(next, 'artifacts', first.path)
    assert.equal((await verifyBackup(next.path, { home: f.home })).status, 'healthy')
  }))
}

for (const part of ['generated', 'artifacts']) {
  test(`${part}: missing metadata cannot hide an orphaned payload after its source is lost`, () => fixture(async f => {
    const first = await f.create()
    const path = join(first.path, 'backup.json')
    const old = JSON.parse(await readFile(path, 'utf8'))
    delete old[categories[part]]
    await writeFile(await f.owned(path), JSON.stringify(old), { mode: 0o600 })
    await f.remove(f[part === 'generated' ? 'generated' : 'artifact'])
    await assert.rejects(f.create({ beforeDelete: true }), /prior|history|only|recaptur/i)
    assert.equal((await readdir(f.group)).length, 1)
  }))

  for (const damage of ['malformed', 'empty']) {
    test(`${part}: ${damage} entry metadata cannot hide the only orphaned payload`, () => fixture(async f => {
      const first = await f.create()
      const path = join(first.path, 'backup.json')
      const old = JSON.parse(await readFile(path, 'utf8'))
      old[categories[part]].entries = damage === 'empty' ? [] : [{}]
      await writeFile(await f.owned(path), JSON.stringify(old), { mode: 0o600 })
      await f.remove(f[part === 'generated' ? 'generated' : 'artifact'])
      await assert.rejects(f.create({ beforeDelete: true }), /prior|history|only|recaptur/i)
      assert.equal((await readdir(f.group)).length, 1)
    }))
  }
}

test('healthy history still reuses and refreshes the same path', () => fixture(async f => {
  const first = await f.create()
  const reused = await f.create({ beforeDelete: true })
  assert.equal(reused.path, first.path)
  assert.equal(reused.reused, true)
  assert.equal(reused.warnings, undefined)
  await appendFile(await f.owned(f.log), '{"type":"checkpoint","value":2}\n')
  const updated = await f.create({ beforeDelete: true })
  assert.equal(updated.path, first.path)
  assert.equal(updated.reused, false)
  assert.equal(updated.updated, true)
  assert.equal((await readdir(f.group)).length, 1)
  assert.equal((await verifyBackup(updated.path, { home: f.home })).status, 'healthy')
}))
