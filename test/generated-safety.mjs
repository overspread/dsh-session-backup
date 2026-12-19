/** Safety regressions mutate only private, identity-checked temporary fixtures. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import {
  captureGeneratedFiles, cleanupGeneratedFiles as cleanupGeneratedFilesStrict, describeGeneratedFiles,
  inputFileReferences, readGeneratedReferences, restoreGeneratedFiles,
  validateGeneratedFiles, writeGeneratedRestoreReceipt,
} from '../generated-files.js'
import { recordingTrashItem, removeFixtureEntry } from './fixtures/fake-trash.mjs'

/** Existing cleanup behavior tests use a synchronous fixture Trash adapter. */
const cleanupGeneratedFiles = (backupDir, payload, options = {}) => cleanupGeneratedFilesStrict(backupDir, payload, { trashItem: removeFixtureEntry, ...options })

const PREFIX = 'dsh-generated-safety-'
const hash = value => createHash('sha256').update(value).digest('hex')
const identity = (info, keys) => Object.fromEntries(keys.map(key => [key, String(info[key])]))
const presented = path => ({ type: 'deliverables/presented', data: { files: [{ path }] } })
const changedRoot = cwd => ({ type: 'workspace-root/change', data: { cwd } })
const input = text => ({ type: 'user/message', data: { content: [{ type: 'text', text }] } })
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  const original = await lstat(root)
  const owned = async path => {
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
    const current = await lstat(root)
    assert.equal(await realpath(root), root)
    assert.equal(current.dev, original.dev)
    assert.equal(current.ino, original.ino)
    return target
  }
  const home = join(root, 'home')
  const cwd = join(root, 'workspace')
  const worktree = join(root, 'worktree')
  for (const path of [home, cwd, worktree]) await mkdir(await owned(path), { mode: 0o700 })
  const file = async (path, contents = 'fixture generated content') => {
    await owned(path)
    assert.equal(await realpath(dirname(path)), dirname(path))
    await writeFile(path, contents, { mode: 0o600 })
    return path
  }
  const logs = async (directory, events) => {
    await owned(directory)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const header = { type: 'session', id: 'safety-session', cwd, version: 4 }
    await file(join(directory, 'session.v4.jsonl'), [header, ...events].map(JSON.stringify).join('\n') + '\n')
  }
  const prepare = async (name, events) => {
    const source = join(root, `${name}-source`)
    const backup = join(root, `${name}-backup`)
    await logs(source, events)
    await logs(backup, events)
    return { source, backup }
  }
  const remove = async path => rm(await owned(path))
  const createEvents = async (path, directory, callId = 'create', argument = path) => [
    { type: 'tool/call', data: { callId, name: 'write', arguments: JSON.stringify({ file_path: argument, content: 'fixture generated content' }) } },
    { type: 'tool/result', data: {
      message: { toolCallId: callId, source: { kind: 'tool', callId } },
      meta: {
        path, operation: 'create',
        sessionBackupCreatedFiles: [{ path, stamp: identity(await lstat(path, { bigint: true }), ['dev', 'ino', 'mode', 'nlink']) }],
        sessionBackupCreatedDirectories: directory ? [{ path: directory, stamp: identity(await lstat(directory, { bigint: true }), ['dev', 'ino', 'mode']) }] : [],
      },
    } },
  ]
  try { await run({ root, home, cwd, worktree, owned, file, logs, prepare, remove, createEvents }) }
  finally {
    assert.equal(await realpath(root), root)
    const current = await lstat(root)
    assert.equal(current.ino, original.ino)
    assert.equal(current.dev, original.dev)
    assert.equal(dirname(root), parent)
    assert.ok(basename(root).startsWith(PREFIX))
    await rm(root, { recursive: true, force: true })
  }
}

test('explicit local reference spellings protect originals, including spaces and punctuation ambiguity', () => fixture(async f => {
  const path = await f.file(join(f.cwd, '原始 file (draft).txt'))
  const plain = await f.file(join(f.cwd, 'plain.txt'))
  const spellings = [
    [plain, plain], [`@${plain}`, plain], [`"${path}"`, path], [`@"${path}"`, path],
    [`'${path}'`, path], ['`' + path + '`', path], [`[original](<${path}>)`, path],
    [`[original](${path})`, path], ['`原始 file (draft).txt`', path],
    [`[original](file://${encodeURI(path).replaceAll('(', '%28').replaceAll(')', '%29')})`, path],
    [`[original](./plain.txt#L12)`, plain], [`@plain.txt`, plain], [`${plain}.`, plain],
  ]
  for (const [index, [spelling, expected]] of spellings.entries()) {
    const event = input(`Inspect ${spelling}`)
    assert.ok(inputFileReferences(event, f.cwd).paths.includes(expected), spelling)
    const data = await f.prepare(`reference-${index}`, [event, presented(expected)])
    const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
    assert.equal(payload.entries.length, 0, spelling)
    assert.equal(await exists(expected), true)
  }
  assert.ok(inputFileReferences({ type: 'user/message', data: `@"${path}"` }, f.cwd).paths.includes(path))
  assert.deepEqual(inputFileReferences(input('ordinary filename.txt prose and https://example.invalid/path'), f.cwd), { paths: [], names: [] })
  const ambiguous = inputFileReferences(input(`${plain}.`), f.cwd)
  assert.ok(ambiguous.paths.includes(`${plain}.`), 'literal punctuation remains protected as well')
  assert.ok(inputFileReferences(input('@"relative original.txt"'), undefined).names.includes('relative original.txt'), 'unresolved explicit paths keep conservative filename protection')
}))

for (const version of [1, 2]) {
  test(`legacy v${version} input payload stays verifiable/restorable but cannot authorize source deletion`, () => fixture(async f => {
    const path = await f.file(join(f.cwd, 'user-original.txt'), 'user original')
    const events = [presented(path)]
    const data = await f.prepare(`legacy-${version}`, events)
    const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
    payload.version = version
    if (version === 1) delete payload.directories
    // This spelling was accepted into old archives because the old input parser missed it.
    await f.logs(data.backup, [input(`Inspect @"${path}"`), ...events])
    await validateGeneratedFiles(data.backup, payload, { home: f.home })
    const [row] = await describeGeneratedFiles(data.backup, payload, { home: f.home })
    assert.equal(row.readOnly, true)
    const cleanup = await cleanupGeneratedFiles(data.backup, payload, { home: f.home })
    assert.equal(cleanup.removed, 0)
    assert.equal(cleanup.retained, 1)
    assert.equal(await readFile(path, 'utf8'), 'user original')
    await f.remove(path)
    const restored = await restoreGeneratedFiles(data.backup, payload, { home: f.home })
    assert.equal(restored.restored, 1)
    assert.equal(await readFile(path, 'utf8'), 'user original')
    await restored.rollback()
  }))
}

test('single switched work root keeps v2 and resolves relative present paths at that event', () => fixture(async f => {
  const path = await f.file(join(f.worktree, 'report.txt'))
  const events = [changedRoot(f.worktree), presented('report.txt'), presented(path)]
  const data = await f.prepare('single-switch', events)
  const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
  assert.equal(payload.version, 2)
  assert.equal(payload.cwd, f.worktree)
  assert.deepEqual(payload.entries.map(entry => entry.path), [path])
  await validateGeneratedFiles(data.backup, payload, { home: f.home })
  assert.equal((await cleanupGeneratedFiles(data.backup, payload, { home: f.home })).removed, 1)
  assert.equal((await restoreGeneratedFiles(data.backup, payload, { home: f.home })).restored, 1)
}))

test('multiple work roots roundtrip capture, receipts, reuse and cleanup without manifest widening', () => fixture(async f => {
  const first = await f.file(join(f.cwd, 'first.txt'))
  const directory = join(f.worktree, 'created')
  await mkdir(await f.owned(directory), { mode: 0o700 })
  const second = await f.file(join(directory, 'second.txt'))
  const thirdRoot = join(f.root, 'third')
  await mkdir(await f.owned(thirdRoot), { mode: 0o700 })
  const third = await f.file(join(thirdRoot, 'third.txt'))
  const events = [
    presented('first.txt'), changedRoot(f.worktree), ...(await f.createEvents(second, directory, 'second', 'created/second.txt')),
    changedRoot(thirdRoot), presented('third.txt'), changedRoot(f.cwd), presented(first),
  ]
  const data = await f.prepare('multi-root', events)
  const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
  assert.equal(payload.version, 3)
  assert.deepEqual(payload.roots, [f.cwd, f.worktree, thirdRoot].sort())
  assert.deepEqual(payload.entries.map(entry => entry.path).sort(), [first, second, third].sort())
  assert.equal(payload.entries.find(entry => entry.path === second).root, f.worktree)
  assert.equal(payload.directories[0].root, f.worktree)
  await validateGeneratedFiles(data.backup, payload, { home: f.home })
  const forged = structuredClone(payload)
  forged.roots = [f.root]
  for (const entry of [...forged.entries, ...forged.directories]) entry.root = f.root
  await assert.rejects(validateGeneratedFiles(data.backup, forged, { home: f.home }))
  const clean = await cleanupGeneratedFiles(data.backup, payload, { home: f.home })
  assert.equal(clean.removed, 4)
  assert.equal(clean.directoriesRemoved, 1)
  assert.equal(await exists(directory), false)
  const restored = await restoreGeneratedFiles(data.backup, payload, { home: f.home })
  assert.equal(restored.restored, 3)
  assert.equal(restored.receipt.version, 2)
  await writeGeneratedRestoreReceipt(data.source, restored.receipt, { home: f.home })
  assert.ok((await readGeneratedReferences(data.source, { home: f.home })).createdFiles.find(entry => entry.path === second).restoredStamp)
  const again = await f.prepare('multi-root-again', events)
  await f.file(join(again.backup, '.session-backup-generated-restore.jsonl'), await readFile(join(data.source, '.session-backup-generated-restore.jsonl'), 'utf8'))
  const recaptured = await captureGeneratedFiles(data.source, again.backup, { home: f.home })
  assert.equal(recaptured.entries.length, 3)
  assert.equal(recaptured.directories.length, 1)
  assert.equal((await cleanupGeneratedFiles(again.backup, recaptured, { home: f.home })).removed, 4)
  const reusedData = await f.prepare('multi-root-reused', events)
  await f.file(join(reusedData.backup, '.session-backup-generated-restore.jsonl'), await readFile(join(data.source, '.session-backup-generated-restore.jsonl'), 'utf8'))
  const reused = await captureGeneratedFiles(data.source, reusedData.backup, {
    home: f.home, previousBackups: [{ path: again.backup, generatedFiles: recaptured }],
  })
  assert.equal(reused.entries.length, 3)
  assert.equal(reused.directories.length, 1)
  const twice = await restoreGeneratedFiles(reusedData.backup, reused, { home: f.home })
  await writeGeneratedRestoreReceipt(data.source, twice.receipt, { home: f.home })
  assert.ok((await readGeneratedReferences(data.source, { home: f.home })).directories[0].restoredStamp)
}))

test('write creation binds to call-time root even if root changes before its result', () => fixture(async f => {
  const directory = join(f.worktree, 'created')
  await mkdir(await f.owned(directory), { mode: 0o700 })
  const path = await f.file(join(directory, 'report.txt'))
  const [call, result] = await f.createEvents(path, directory, 'delayed', 'created/report.txt')
  const data = await f.prepare('call-root', [changedRoot(f.worktree), call, changedRoot(f.cwd), result])
  const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
  assert.deepEqual(payload.entries.map(entry => entry.path), [path])
  assert.equal(payload.directories.length, 1)
  assert.equal(payload.cwd, f.worktree)
  const forged = structuredClone(payload)
  forged.cwd = f.root
  await assert.rejects(validateGeneratedFiles(data.backup, forged, { home: f.home }))
  assert.equal((await cleanupGeneratedFiles(data.backup, payload, { home: f.home })).removed, 2)
  const restored = await restoreGeneratedFiles(data.backup, payload, { home: f.home })
  assert.equal(restored.receipt.version, 1)
  assert.equal(restored.receipt.cwd, f.worktree)
  await writeGeneratedRestoreReceipt(data.source, restored.receipt, { home: f.home })
  assert.ok((await readGeneratedReferences(data.source, { home: f.home })).createdFiles[0].restoredStamp)
}))

for (const directoryOnly of [false, true]) {
  test(`cleanup retains ${directoryOnly ? 'directory' : 'file'} replaced during final asynchronous parent checks`, () => fixture(async f => {
    const directory = join(f.cwd, 'created')
    await mkdir(await f.owned(directory), { mode: 0o700 })
    const path = await f.file(join(directory, 'report.txt'))
    const data = await f.prepare(`late-replacement-${directoryOnly}`, await f.createEvents(path, directory))
    const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
    if (directoryOnly) await f.remove(path)
    const target = directoryOnly ? directory : path
    const saved = `${target}.original`
    await f.owned(target)
    await f.owned(saved)
    const original = await readFile(new URL('../generated-files.js', import.meta.url), 'utf8')
    const fsImport = original.match(/^import \{ ([^}]+) \} from 'node:fs\/promises'$/m)
    assert.ok(fsImport)
    const names = fsImport[1].split(', ')
    const source = original.replace(fsImport[0], `import { ${names.map(name => name === 'lstat' ? 'lstat as nativeLstat' : name).join(', ')}, rename as fixtureRename, writeFile as fixtureWrite } from 'node:fs/promises'`) + [
      '',
      'let armed = false',
      'let parentReads = 0',
      'export function armReplacement() { armed = true }',
      'async function lstat(path, ...args) {',
      '  const info = await nativeLstat(path, ...args)',
      `  if (!armed || path !== ${JSON.stringify(dirname(target))} || ++parentReads !== ${directoryOnly ? 3 : 5}) return info`,
      `  await fixtureRename(${JSON.stringify(target)}, ${JSON.stringify(saved)})`,
      directoryOnly
        ? `  await mkdir(${JSON.stringify(target)}, { mode: 0o700 })`
        : `  await fixtureWrite(${JSON.stringify(target)}, 'fixture generated content', { mode: 0o600 })`,
      '  return info',
      '}',
    ].join('\n')
    const isolated = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
    let scans = 0
    const protect = async () => undefined
    protect.prepare = async () => {
      if (++scans === 2) isolated.armReplacement()
      return { check() {} }
    }
    const result = await isolated.cleanupGeneratedFiles(data.backup, payload, { home: f.home, protect, ids: [hash(target)] })
    assert.equal(await exists(saved), true, 'the fixture actually replaced the target during the final parent check')
    assert.equal(result.removed, 0)
    assert.equal(result.retained, 1)
    assert.equal(await exists(target), true)
    assert.match(result.failed[0].reason, /identity changed/)
  }))

  test(`prepared ticket detects reference changes during asynchronous ${directoryOnly ? 'directory' : 'file'} checks`, () => fixture(async f => {
    const directory = join(f.cwd, 'created')
    await mkdir(await f.owned(directory), { mode: 0o700 })
    const path = await f.file(join(directory, 'report.txt'))
    const data = await f.prepare(`ticket-${directoryOnly}`, await f.createEvents(path, directory))
    const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
    if (directoryOnly) await f.remove(path)
    let current = 0
    let prepared = 0
    let checked = 0
    const protect = async () => { throw new Error('prepare must be used when available') }
    protect.prepare = async () => {
      const expected = current
      prepared += 1
      // Change membership on the next I/O turn, after the reference scan has returned.
      setImmediate(() => { current += 1 })
      return { check() { checked += 1; assert.equal(current, expected, 'live references changed') } }
    }
    const result = await cleanupGeneratedFiles(data.backup, payload, {
      home: f.home, protect, ids: [hash(directoryOnly ? directory : path)],
    })
    assert.ok(prepared > 0)
    assert.equal(checked, 1)
    assert.equal(result.removed, 0)
    assert.match(result.failed[0].reason, /live references changed/)
    assert.equal(await exists(directoryOnly ? directory : path), true)
  }))

  test(`ticket and backup verification share one synchronous ${directoryOnly ? 'rmdir' : 'unlink'} boundary`, () => fixture(async f => {
    const directory = join(f.cwd, 'created')
    await mkdir(await f.owned(directory), { mode: 0o700 })
    const path = await f.file(join(directory, 'report.txt'))
    const data = await f.prepare(`boundary-${directoryOnly}`, await f.createEvents(path, directory))
    const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
    if (directoryOnly) await f.remove(path)
    const target = directoryOnly ? directory : path
    let checks = 0
    const observations = []
    const protect = async () => { throw new Error('expected prepare') }
    protect.prepare = async () => ({ check() { checks += 1 } })
    const result = await cleanupGeneratedFiles(data.backup, payload, {
      home: f.home, protect, ids: [hash(target)],
      verifyBackup() {
        assert.equal(checks, 1)
        queueMicrotask(() => observations.push(existsSync(target)))
      },
    })
    assert.equal(result.removed, 1)
    assert.deepEqual(observations, [false], 'queued work cannot run before the delete syscall')
  }))
}

async function rollbackFixture(f, name) {
  const directory = join(f.cwd, 'restored-folder')
  await mkdir(await f.owned(directory), { mode: 0o700 })
  const path = await f.file(join(directory, 'report.txt'))
  const data = await f.prepare(name, [presented(path)])
  const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
  await f.remove(path)
  await rmdir(await f.owned(directory))
  return { ...data, payload, path, directory }
}

for (const directoryOnly of [false, true]) {
  for (const mode of ['new-reference', 'missing-check', 'checkpoint-failed', 'prepare-failed', 'prepare-missing', 'check-missing']) {
    test(`generated rollback retains ${directoryOnly ? 'directory' : 'file'} on ${mode} and freshens a later retry`, () => fixture(async f => {
      const data = await rollbackFixture(f, `rollback-${directoryOnly}-${mode}`)
      const target = directoryOnly ? data.directory : data.path
      const state = { blocked: false, sequence: 0, calls: [] }
      const restored = await restoreGeneratedFiles(data.backup, data.payload, {
        home: f.home,
        prepareRollback: async path => {
          state.calls.push(path)
          if (!state.blocked || path !== target) return { check() {} }
          if (mode === 'new-reference') return { reason: { code: 'shared-reference', reason: 'Consumer newly references restored output' } }
          if (mode === 'missing-check') return {}
          if (mode.startsWith('prepare-')) throw Object.assign(new Error('Rollback reference inventory unavailable'), mode === 'prepare-missing' ? { code: 'ENOENT' } : {})
          if (mode === 'check-missing') return { check() { throw Object.assign(new Error('Rollback reference checkpoint missing'), { code: 'ENOENT' }) } }
          const expected = state.sequence
          setImmediate(() => { state.sequence += 1 })
          return { check() { assert.equal(state.sequence, expected, 'Rollback reference checkpoint changed') } }
        },
      })
      assert.deepEqual(state.calls, [], 'reference proof is acquired at rollback time, never cached before restoration')
      if (directoryOnly) await f.remove(data.path)
      state.blocked = true
      const expectedReason = mode === 'new-reference' ? /Consumer newly references/ : mode === 'missing-check' ? /check|ticket/i : mode.startsWith('prepare-') ? /inventory unavailable/ : mode === 'check-missing' ? /checkpoint missing/ : /checkpoint changed/
      await assert.rejects(restored.rollback(), error => error instanceof AggregateError && error.errors.some(item => expectedReason.test(item.message)))
      assert.equal(await exists(target), true)
      assert.ok(state.calls.includes(target))
      const callsBeforeRetry = state.calls.length
      state.blocked = false
      await restored.rollback()
      assert.ok(state.calls.length > callsBeforeRetry, 'a retry obtains new tickets for retained objects')
      assert.equal(await exists(data.path), false)
      assert.equal(await exists(data.directory), false)
      const completedCalls = state.calls.length
      await restored.rollback()
      assert.equal(state.calls.length, completedCalls, 'successful rollback is idempotent')
    }))
  }

  test(`generated rollback checks references and deletes ${directoryOnly ? 'directory' : 'file'} within one synchronous boundary`, () => fixture(async f => {
    const data = await rollbackFixture(f, `rollback-boundary-${directoryOnly}`)
    const target = directoryOnly ? data.directory : data.path
    const observations = []
    let checks = 0
    const restored = await restoreGeneratedFiles(data.backup, data.payload, {
      home: f.home,
      prepareRollback: async path => ({ check() {
        if (path !== target) return
        checks += 1
        queueMicrotask(() => observations.push(existsSync(target)))
      } }),
    })
    if (directoryOnly) await f.remove(data.path)
    await restored.rollback()
    assert.equal(checks, 1)
    assert.deepEqual(observations, [false])
    assert.equal(await exists(data.directory), false)
  }))

  test(`generated rollback retains ${directoryOnly ? 'directory' : 'file'} replaced during its final parent check`, () => fixture(async f => {
    const data = await rollbackFixture(f, `rollback-replaced-${directoryOnly}`)
    const target = directoryOnly ? data.directory : data.path
    const saved = `${target}.original`
    await f.owned(target)
    await f.owned(saved)
    const original = await readFile(new URL('../generated-files.js', import.meta.url), 'utf8')
    const fsImport = original.match(/^import \{ ([^}]+) \} from 'node:fs\/promises'$/m)
    assert.ok(fsImport)
    const names = fsImport[1].split(', ')
    const source = original.replace(fsImport[0], `import { ${names.map(name => name === 'lstat' ? 'lstat as nativeLstat' : name).join(', ')}, rename as fixtureRename, writeFile as fixtureWrite } from 'node:fs/promises'`) + [
      '',
      'let armed = false',
      'let parentReads = 0',
      'export function armRollbackReplacement() { armed = true }',
      'async function lstat(path, ...args) {',
      '  const info = await nativeLstat(path, ...args)',
      `  if (!armed || path !== ${JSON.stringify(dirname(target))} || ++parentReads !== ${directoryOnly ? 2 : 4}) return info`,
      `  await fixtureRename(${JSON.stringify(target)}, ${JSON.stringify(saved)})`,
      directoryOnly
        ? `  await mkdir(${JSON.stringify(target)}, { mode: 0o700 })`
        : `  await fixtureWrite(${JSON.stringify(target)}, 'fixture generated content', { mode: 0o600 })`,
      '  return info',
      '}',
    ].join('\n')
    const isolated = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
    const restored = await isolated.restoreGeneratedFiles(data.backup, data.payload, {
      home: f.home,
      prepareRollback: async path => {
        if (path === target) isolated.armRollbackReplacement()
        return { check() {} }
      },
    })
    if (directoryOnly) await f.remove(data.path)
    await assert.rejects(restored.rollback(), error => error instanceof AggregateError && error.errors.some(item => /identity changed/.test(item.message)))
    assert.equal(await exists(saved), true, 'the fixture actually replaced the restored path')
    assert.equal(await exists(target), true, 'rollback retains the replacement inode')
  }))
}

test('generated restore checkpoint failure reports primary and protected rollback errors without deleting new references', () => fixture(async f => {
  const data = await rollbackFixture(f, 'rollback-internal-failure')
  const original = await readFile(new URL('../generated-files.js', import.meta.url), 'utf8')
  const checkpoint = '    const filesReceipt = []'
  assert.equal(original.split(checkpoint).length, 2)
  const source = original.replace(checkpoint, `    await fixtureRestoreCheckpoint()\n${checkpoint}`) + [
    '',
    'let fixtureRestoreCheckpoint',
    'export function setFixtureRestoreCheckpoint(fn) { fixtureRestoreCheckpoint = fn }',
  ].join('\n')
  const isolated = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
  let referenced = false
  const primary = Object.assign(new Error('fixture restore checkpoint failed'), { code: 'FIXTURE_RESTORE_CHECKPOINT' })
  isolated.setFixtureRestoreCheckpoint(() => { referenced = true; throw primary })
  let scans = 0
  await assert.rejects(isolated.restoreGeneratedFiles(data.backup, data.payload, {
    home: f.home,
    prepareRollback: async () => {
      scans += 1
      assert.equal(referenced, true)
      return { reason: 'A consumer references the newly restored path' }
    },
  }), error => error instanceof AggregateError && error.errors[0] === primary && error.errors[1] instanceof AggregateError)
  assert.ok(scans >= 2, 'both created files and created directories are guarded')
  assert.equal(await readFile(data.path, 'utf8'), 'fixture generated content')
  assert.equal(await exists(data.directory), true)
  assert.equal(await exists(join(data.backup, data.payload.entries[0].payload)), true)
}))

test('legacy generated rollback retains changed files and nonempty created parents without a reference callback', () => fixture(async f => {
  const data = await rollbackFixture(f, 'rollback-legacy-changed')
  const restored = await restoreGeneratedFiles(data.backup, data.payload, { home: f.home })
  await f.file(data.path, 'new user bytes after restoration')
  await restored.rollback()
  assert.equal(await readFile(data.path, 'utf8'), 'new user bytes after restoration')
  assert.equal(await exists(data.directory), true)
}))

test('only user-authored messages contribute explicit file references', () => {
  const path = '/Users/example/work/report.txt'
  const derivedKinds = ['runtime-context', 'compact-checkpoint', 'agent-instructions', 'agent-message', 'goal', 'tool-goal']
  for (const kind of derivedKinds) {
    const event = { type: 'user/message', data: { role: 'user', source: { kind }, content: [{ type: 'text', text: `Working directory /Users/example ${path}` }] } }
    assert.deepEqual(inputFileReferences(event, '/Users/example'), { paths: [], names: [] }, kind)
  }
  const explicit = { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `Keep ${path}` }] } }
  assert.ok(inputFileReferences(explicit, '/Users/example').paths.includes(path))
  const legacyWithoutSource = { type: 'user/message', data: { content: [{ type: 'text', text: `Keep ${path}` }] } }
  assert.ok(inputFileReferences(legacyWithoutSource, '/Users/example').paths.includes(path))
  const rootOnly = { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'The separator is "/" and the file is ./notes.txt' }] } }
  const rootRefs = inputFileReferences(rootOnly, '/Users/example')
  assert.equal(rootRefs.paths.includes('/'), false)
  assert.ok(rootRefs.paths.includes('/Users/example/notes.txt'))
})

test('generated file and directory cleanup refuses permanent removal without a Trash adapter', () => fixture(async f => {
  const directory = join(f.cwd, 'no-trash-dir')
  await mkdir(await f.owned(directory), { mode: 0o700 })
  const path = await f.file(join(directory, 'report.txt'))
  const data = await f.prepare('no-trash-adapter', await f.createEvents(path, directory))
  const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
  const refused = await cleanupGeneratedFilesStrict(data.backup, payload, { home: f.home })
  assert.equal(refused.removed, 0)
  assert.equal(refused.directoriesRemoved, 0)
  assert.equal(refused.retained, 2)
  assert.equal(refused.directoriesRetained, 1)
  assert.equal(refused.failed.length, 2)
  assert.match(refused.failed.find(issue => issue.path === path).reason, /Trash adapter/)
  assert.match(refused.failed.find(issue => issue.path === directory).reason, /Directory contains unowned or retained entries/)
  assert.equal(await exists(path), true)
  assert.equal(await exists(directory), true)
  assert.equal(await readFile(path, 'utf8'), 'fixture generated content')

  const { calls, trashItem } = recordingTrashItem()
  const cleaned = await cleanupGeneratedFilesStrict(data.backup, payload, { home: f.home, trashItem })
  assert.equal(cleaned.removed, 2)
  assert.equal(cleaned.directoriesRemoved, 1)
  assert.equal(cleaned.retained, 0)
  assert.equal(cleaned.failed.length, 0)
  assert.deepEqual(calls.map(call => call.path).sort(), [path, directory].sort())
  assert.ok(calls.every(call => typeof call.expected?.ino === 'bigint'))
  assert.equal(await exists(path), false)
  assert.equal(await exists(directory), false)
}))

test('generated empty-directory cleanup refuses rmdir without a Trash adapter', () => fixture(async f => {
  const directory = join(f.cwd, 'no-trash-empty-dir')
  await mkdir(await f.owned(directory), { mode: 0o700 })
  const path = await f.file(join(directory, 'report.txt'))
  const data = await f.prepare('no-trash-empty-dir', await f.createEvents(path, directory))
  const payload = await captureGeneratedFiles(data.source, data.backup, { home: f.home })
  await f.remove(path)
  const ids = [hash(directory)]
  const refused = await cleanupGeneratedFilesStrict(data.backup, payload, { home: f.home, ids })
  assert.equal(refused.removed, 0)
  assert.equal(refused.directoriesRemoved, 0)
  assert.equal(refused.directoriesRetained, 1)
  assert.equal(refused.retained, 1)
  assert.match(refused.failed.find(issue => issue.path === directory).reason, /Trash adapter/)
  assert.equal(await exists(directory), true)

  const { calls, trashItem } = recordingTrashItem()
  const cleaned = await cleanupGeneratedFilesStrict(data.backup, payload, { home: f.home, ids, trashItem })
  assert.equal(cleaned.removed, 1)
  assert.equal(cleaned.directoriesRemoved, 1)
  assert.equal(cleaned.retained, 0)
  assert.deepEqual(calls.map(call => call.path), [directory])
  assert.equal(await exists(directory), false)
}))
