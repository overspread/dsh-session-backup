/** Generated-file capture/restore tests. Every filesystem mutation stays in one mkdtemp fixture. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import {
  GENERATED_DIRECTORY, captureGeneratedFiles, cleanupGeneratedFiles as cleanupGeneratedFilesStrict, describeGeneratedFiles,
  inputFileReferences, readGeneratedReferences, restoreGeneratedFiles, validateGeneratedFiles,
} from '../generated-files.js'
import { removeFixtureEntry } from './fixtures/fake-trash.mjs'

/** Existing cleanup behavior tests use a synchronous fixture Trash adapter. */
const cleanupGeneratedFiles = (backupDir, payload, options = {}) => cleanupGeneratedFilesStrict(backupDir, payload, { trashItem: removeFixtureEntry, ...options })

const PREFIX = 'dsh-generated-file-tests-'
const hash = value => createHash('sha256').update(value).digest('hex')
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const header = (id, cwd) => ({ type: 'session', id, cwd, version: 4, createdAt: 1, isSeeded: false, delegationDepth: 0 })
const presented = (...paths) => paths.map(path => ({ type: 'deliverables/presented', data: { files: [{ path }] } }))
const jsonl = rows => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith(PREFIX))
  const home = join(root, '.dsh')
  const cwd = join(root, 'project')
  const sessionDir = join(root, 'session')
  const backupDir = join(root, 'backup')
  await mkdir(home, { mode: 0o700 })
  await mkdir(cwd, { mode: 0o700 })
  await mkdir(sessionDir, { mode: 0o700 })
  await mkdir(backupDir, { mode: 0o700 })
  const owned = async path => {
    const absolute = resolve(path)
    const rel = relative(root, absolute)
    assert.ok(isAbsolute(absolute) && rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `fixture-only mutation: ${absolute}`)
    assert.equal(await realpath(root), root)
    assert.equal(await realpath(dirname(absolute)), dirname(absolute), 'fixture mutation does not traverse a linked parent')
    return absolute
  }
  const writeLogs = async (dir, events, { id = 'fixture-session', working = cwd, name = 'session.v4.jsonl' } = {}) => {
    const path = await owned(join(dir, name))
    await writeFile(path, jsonl([header(id, working), ...events]), { mode: 0o600 })
    return path
  }
  const prepare = async (name, events, options) => {
    const session = join(root, `source-${name}`)
    const prepared = join(root, `backup-${name}`)
    await mkdir(session, { mode: 0o700 })
    await mkdir(prepared, { mode: 0o700 })
    const log = await writeLogs(session, events, options)
    await writeFile(join(prepared, basename(log)), await readFile(log), { mode: 0o600 })
    return { session, prepared, log }
  }
  try { await run({ root, home, cwd, sessionDir, backupDir, owned, writeLogs, prepare }) }
  finally {
    const current = await realpath(root)
    assert.equal(current, root)
    assert.equal(dirname(current), parent)
    assert.ok(basename(current).startsWith(PREFIX))
    await rm(current, { recursive: true, force: true })
  }
}

test('captures, verifies, describes, deletes and restores an explicit generated deliverable', () => fixture(async f => {
  const output = join(f.cwd, 'report.txt')
  await writeFile(await f.owned(output), 'generated output', { mode: 0o640 })
  const fixtureData = await f.prepare('roundtrip', presented(output))
  const payload = await captureGeneratedFiles(fixtureData.session, fixtureData.prepared, { home: f.home })
  assert.equal(payload.cwd, f.cwd)
  assert.equal(payload.entries.length, 1)
  assert.equal(payload.entries[0].path, output)
  assert.equal(await readFile(join(fixtureData.prepared, payload.entries[0].payload), 'utf8'), 'generated output')
  await validateGeneratedFiles(fixtureData.prepared, payload, { home: f.home })
  const [row] = await describeGeneratedFiles(fixtureData.prepared, payload, { home: f.home })
  assert.deepEqual([row.kind, row.status, row.readOnly, row.available], ['delivered', 'backed-up', false, true])
  assert.equal(row.id, hash(output))
  const cleaned = await cleanupGeneratedFiles(fixtureData.prepared, payload, { home: f.home })
  assert.deepEqual([cleaned.removed, cleaned.bytes, cleaned.retained], [1, Buffer.byteLength('generated output'), 0])
  assert.equal(await exists(output), false)
  const [backupOnly] = await describeGeneratedFiles(fixtureData.prepared, payload, { home: f.home })
  assert.equal(backupOnly.status, 'backup-only')
  assert.equal(backupOnly.readOnly, true)
  const restored = await restoreGeneratedFiles(fixtureData.prepared, payload, { home: f.home })
  assert.deepEqual([restored.restored, restored.existing], [1, 0])
  assert.equal(await readFile(output, 'utf8'), 'generated output')
  await restored.rollback()
  assert.equal(await exists(output), false)
}))

for (const changedCheck of [1, 2]) {
  test(`cleanup retains an empty generated directory when ownership changes at check ${changedCheck}`, () => fixture(async f => {
    const directory = join(f.cwd, 'owned-project')
    const output = join(directory, 'report.txt')
    await mkdir(directory, { mode: 0o700 })
    await writeFile(await f.owned(output), 'generated output', { mode: 0o600 })
    const stamp = (info, keys) => Object.fromEntries(keys.map(key => [key, String(info[key])]))
    const events = [
      { type: 'tool/call', data: { callId: 'owned-create', name: 'write', arguments: JSON.stringify({ file_path: output, content: 'generated output' }) } },
      { type: 'tool/result', data: {
        message: { role: 'tool', toolCallId: 'owned-create', source: { kind: 'tool', callId: 'owned-create' }, content: [] },
        meta: {
          path: output, operation: 'create', diffs: [],
          sessionBackupCreatedFiles: [{ path: output, stamp: stamp(await lstat(output, { bigint: true }), ['dev', 'ino', 'mode', 'nlink']) }],
          sessionBackupCreatedDirectories: [{ path: directory, stamp: stamp(await lstat(directory, { bigint: true }), ['dev', 'ino', 'mode']) }],
        },
      } },
    ]
    const data = await f.prepare(`owner-check-${changedCheck}`, events)
    const payload = await captureGeneratedFiles(data.session, data.prepared, { home: f.home })
    assert.equal(payload.directories.length, 1)
    await rm(await f.owned(output))
    const original = await readFile(new URL('../generated-files.js', import.meta.url), 'utf8')
    const fsImport = original.match(/^import \{ ([^}]+) \} from 'node:fs\/promises'$/m)
    assert.ok(fsImport, 'The isolated ownership fixture must identify the filesystem import')
    const names = fsImport[1].split(', ')
    assert.ok(names.includes('lstat'), 'The ownership hook must replace exactly the imported lstat')
    const source = original.replace(fsImport[0], `import { ${names.map(name => name === 'lstat' ? 'lstat as nativeLstat' : name).join(', ')} } from 'node:fs/promises'`) + [
      '',
      'let observedDirectoryChecks = 0',
      'async function lstat(path, ...args) {',
      '  const info = await nativeLstat(path, ...args)',
      `  if (path !== ${JSON.stringify(directory)} || ++observedDirectoryChecks !== ${changedCheck}) return info`,
      '  return new Proxy(info, { get(target, key) {',
      "    if (key === 'uid') return typeof target.uid === 'bigint' ? target.uid + 1n : target.uid + 1",
      '    const value = Reflect.get(target, key)',
      "    return typeof value === 'function' ? value.bind(target) : value",
      '  } })',
      '}',
    ].join('\n')
    const isolated = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`)
    const result = await isolated.cleanupGeneratedFiles(data.prepared, payload, { home: f.home, ids: [hash(directory)] })
    assert.equal(result.removed, 0)
    assert.equal(result.directoriesRetained, 1)
    assert.equal(await exists(directory), true)
    assert.match(result.failed[0].reason, /own/iu)
  }))
}

test('legacy version 1 payloads validate, clean, restore and reuse without directory ownership', () => fixture(async f => {
  const output = join(f.cwd, 'legacy-report.txt')
  await writeFile(await f.owned(output), 'legacy generated output', { mode: 0o600 })
  const first = await f.prepare('legacy-v1', presented(output))
  const captured = await captureGeneratedFiles(first.session, first.prepared, { home: f.home })
  const { directories, ...legacy } = captured
  assert.deepEqual(directories, [])
  legacy.version = 1
  await validateGeneratedFiles(first.prepared, legacy, { home: f.home })
  const cleaned = await cleanupGeneratedFiles(first.prepared, legacy, { home: f.home })
  assert.equal(cleaned.removed, 1)
  assert.equal(await exists(output), false)
  const second = await f.prepare('legacy-reuse', presented(output))
  const reused = await captureGeneratedFiles(second.session, second.prepared, {
    home: f.home, previousBackups: [{ path: first.prepared, generatedFiles: legacy }],
  })
  assert.equal(reused.version, 2)
  assert.deepEqual(reused.directories, [])
  assert.equal(reused.entries.length, 1)
  const restored = await restoreGeneratedFiles(first.prepared, legacy, { home: f.home })
  assert.equal(restored.restored, 1)
  assert.equal(restored.receipt, undefined)
  assert.equal(await readFile(output, 'utf8'), 'legacy generated output')
  await restored.rollback()
  assert.equal(await exists(output), false)
}))

test('protects user input paths and attachment names from capture and shares the parser', () => fixture(async f => {
  const uploadPath = join(f.cwd, 'uploaded.txt')
  const sameName = join(f.cwd, 'generated-uploaded.txt')
  await writeFile(await f.owned(uploadPath), 'original upload')
  await writeFile(await f.owned(sameName), 'generated but same uploaded name')
  const input = {
    type: 'user/message',
    data: { content: [
      { type: 'file', path: uploadPath, name: 'uploaded.txt' },
      { type: 'file', attachment: { attachmentId: `sha256:${'a'.repeat(64)}`, name: 'generated-uploaded.txt', bytes: 3 } },
      { type: 'text', text: `please inspect ${uploadPath}` },
    ] },
  }
  const refs = inputFileReferences(input, f.cwd)
  assert.ok(refs.paths.includes(uploadPath))
  assert.ok(refs.names.includes('uploaded.txt'))
  assert.ok(refs.names.includes('generated-uploaded.txt'))
  const fixtureData = await f.prepare('input-protection', [input, ...presented(uploadPath, sameName)])
  const payload = await captureGeneratedFiles(fixtureData.session, fixtureData.prepared, { home: f.home })
  assert.equal(payload.entries.length, 0)
  assert.equal(payload.skipped.length, 2)
  assert.equal(await readFile(uploadPath, 'utf8'), 'original upload')
  const refsFromLog = await readGeneratedReferences(fixtureData.session)
  assert.deepEqual(refsFromLog.inputs, refs)
}))

test('captures native write creates without observer stamps only while content still matches the call', () => fixture(async f => {
  const output = join(f.cwd, 'native-write.txt')
  await writeFile(await f.owned(output), 'native write content', { mode: 0o600 })
  const writeEvents = (path, content, callId) => [
    { type: 'tool/call', data: { callId, name: 'write', arguments: JSON.stringify({ file_path: path, content }) } },
    { type: 'tool/result', data: {
      message: { role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, content: [] },
      meta: { path, operation: 'create', diffs: [] },
    } },
  ]
  const good = await f.prepare('native-write-match', writeEvents(output, 'native write content', 'native-match'))
  const captured = await captureGeneratedFiles(good.session, good.prepared, { home: f.home })
  assert.equal(captured.entries.length, 1)
  assert.equal(captured.entries[0].path, output)
  assert.equal(captured.entries[0].sha256, hash('native write content'))

  const changed = join(f.cwd, 'native-write-changed.txt')
  await writeFile(await f.owned(changed), 'changed after tool creation', { mode: 0o600 })
  const bad = await f.prepare('native-write-mismatch', writeEvents(changed, 'content at creation', 'native-changed'))
  const rejected = await captureGeneratedFiles(bad.session, bad.prepared, { home: f.home })
  assert.equal(rejected.entries.length, 0)
  assert.match(rejected.skipped[0].reason, /Write\/create content does not match/)
}))

test('parses PTC write creates only from matching successful dispatches', () => fixture(async f => {
  const unmatched = join(f.cwd, 'ptc-unmatched.txt')
  const failed = join(f.cwd, 'ptc-failed.txt')
  const update = join(f.cwd, 'ptc-update.txt')
  const mismatch = join(f.cwd, 'ptc-mismatch.txt')
  const argumentMismatch = join(f.cwd, 'ptc-argument-mismatch.txt')
  const unverified = join(f.cwd, 'ptc-unverified.txt')
  const duplicateStamp = join(f.cwd, 'ptc-duplicate-stamp.txt')
  const verified = join(f.cwd, 'ptc-verified.txt')
  await writeFile(await f.owned(verified), 'verified create', { mode: 0o600 })
  const identity = await lstat(verified, { bigint: true })
  const stamp = Object.fromEntries(['dev', 'ino', 'mode', 'nlink'].map(key => [key, String(identity[key])]))
  const start = (subCallId, filePath) => ({ type: 'tool/ptc-dispatch-start', data: {
    subCallId, name: 'write', arguments: { file_path: filePath, content: 'created' },
  } })
  const finish = (subCallId, filePath, { isError = false, operation = 'create', path = filePath, argumentPath = filePath, sessionBackupCreatedFiles } = {}) => ({
    type: 'tool/ptc-dispatch', data: {
      subCallId, name: 'write', arguments: { file_path: argumentPath, content: 'created' }, isError,
      meta: { operation, path, ...(sessionBackupCreatedFiles === undefined ? {} : { sessionBackupCreatedFiles }) },
    },
  })
  const events = [
    start('unmatched-start', unmatched), finish('unmatched-finish', unmatched),
    start('failed', failed), finish('failed', failed, { isError: true }),
    start('update', update), finish('update', update, { operation: 'update' }),
    start('mismatch', mismatch), finish('mismatch', mismatch, { path: join(f.cwd, 'different-path.txt') }),
    start('argument-mismatch', argumentMismatch), finish('argument-mismatch', argumentMismatch, { argumentPath: join(f.cwd, 'different-argument-path.txt') }),
    start('unverified', unverified), finish('unverified', unverified),
    start('duplicate-stamp', duplicateStamp), finish('duplicate-stamp', duplicateStamp, { sessionBackupCreatedFiles: [
      { path: duplicateStamp, stamp }, { path: duplicateStamp, stamp },
    ] }),
    start('verified', verified), finish('verified', verified, { sessionBackupCreatedFiles: [{ path: verified, stamp }] }),
  ]
  const data = await f.prepare('ptc-write-events', events)
  const refs = await readGeneratedReferences(data.session)
  assert.deepEqual(refs.paths, [duplicateStamp, unverified, verified].sort())
  assert.deepEqual(refs.createdFiles, [
    { path: duplicateStamp, stamp: null, restoredStamp: null },
    { path: unverified, stamp: null, restoredStamp: null },
    { path: verified, stamp, restoredStamp: null },
  ].sort((left, right) => left.path.localeCompare(right.path)))
  assert.deepEqual(refs.unverifiedCreatedPaths, [duplicateStamp, unverified].sort())
}))

test('validates copied logs as the authority for cwd, presented paths and input exclusions', () => fixture(async f => {
  const output = join(f.cwd, 'safe.txt')
  const unrelated = join(f.cwd, 'unpresented.txt')
  await writeFile(await f.owned(output), 'safe generated')
  const fixtureData = await f.prepare('manifest-boundary', presented(output))
  const payload = await captureGeneratedFiles(fixtureData.session, fixtureData.prepared, { home: f.home })
  const altered = structuredClone(payload)
  const entry = altered.entries[0]
  entry.path = unrelated
  entry.id = hash(unrelated)
  entry.name = basename(unrelated)
  entry.payload = `${GENERATED_DIRECTORY}/${entry.id}`
  const oldCopy = join(fixtureData.prepared, payload.entries[0].payload)
  const copyBytes = await readFile(oldCopy)
  await rm(await f.owned(oldCopy))
  await writeFile(await f.owned(join(fixtureData.prepared, entry.payload)), copyBytes, { mode: 0o600 })
  await assert.rejects(validateGeneratedFiles(fixtureData.prepared, altered, { home: f.home }))
  const widened = structuredClone(payload)
  widened.cwd = f.root
  await assert.rejects(validateGeneratedFiles(fixtureData.prepared, widened, { home: f.home }))
}))

test('reuses a verified prior copy for a missing source and rolls back failed outer restoration', () => fixture(async f => {
  const output = join(f.cwd, 'reused.txt')
  await writeFile(await f.owned(output), 'prior data', { mode: 0o600 })
  const first = await f.prepare('previous', presented(output))
  const oldPayload = await captureGeneratedFiles(first.session, first.prepared, { home: f.home })
  await rm(await f.owned(output))
  const second = await f.prepare('reuse-current', presented(output))
  const payload = await captureGeneratedFiles(second.session, second.prepared, {
    home: f.home, previousBackups: [{ path: first.prepared, generatedFiles: oldPayload }],
  })
  assert.equal(payload.entries.length, 1)
  assert.equal(await readFile(join(second.prepared, payload.entries[0].payload), 'utf8'), 'prior data')
  const restored = await restoreGeneratedFiles(second.prepared, payload, { home: f.home })
  assert.equal(restored.restored, 1)
  await restored.rollback()
  assert.equal(await exists(output), false)
  assert.deepEqual(await restoreGeneratedFiles(first.prepared, undefined, { home: f.home }).then(({ restored: count, existing }) => [count, existing]), [0, 0])
}))

test('restore preflights all conflicts and preserves identical existing files', () => fixture(async f => {
  const one = join(f.cwd, 'one.txt')
  const two = join(f.cwd, 'two.txt')
  await writeFile(await f.owned(one), 'one')
  await writeFile(await f.owned(two), 'two')
  const fixtureData = await f.prepare('conflict', presented(one, two))
  const payload = await captureGeneratedFiles(fixtureData.session, fixtureData.prepared, { home: f.home })
  await rm(await f.owned(one))
  await writeFile(await f.owned(two), 'conflict', { mode: 0o600 })
  await assert.rejects(restoreGeneratedFiles(fixtureData.prepared, payload, { home: f.home }), error => error.status === 409)
  assert.equal(await exists(one), false)
  assert.equal(await readFile(two, 'utf8'), 'conflict')
  await writeFile(await f.owned(two), 'two', { mode: 0o600 })
  const restored = await restoreGeneratedFiles(fixtureData.prepared, payload, { home: f.home })
  assert.deepEqual([restored.restored, restored.existing], [1, 1])
  assert.equal(await readFile(one, 'utf8'), 'one')
}))

for (const check of [1, 2]) {
  for (const code of ['shared-reference', 'user-input-reference']) {
    test(`cleanup reports confirmed ${code} at check ${check} as retained rather than failed`, () => fixture(async f => {
      const output = join(f.cwd, 'referenced.txt')
      await writeFile(await f.owned(output), 'keep referenced file', { mode: 0o600 })
      const data = await f.prepare('referenced', presented(output))
      const payload = await captureGeneratedFiles(data.session, data.prepared, { home: f.home })
      let calls = 0
      const protection = { code, sessionId: 'consumer-session', reason: 'A verified session reference protects this file' }
      const result = await cleanupGeneratedFiles(data.prepared, payload, {
        home: f.home, protect: async () => ++calls === check ? protection : undefined,
      })
      assert.equal(calls, check)
      assert.equal(result.removed, 0)
      assert.equal(result.retained, 1)
      assert.deepEqual(result.failed, [])
      assert.deepEqual(result.retainedDetails, [{ id: hash(output), path: output, ...protection }])
      assert.equal(await readFile(output, 'utf8'), 'keep referenced file')
    }))
  }
}

test('unknown reference checks remain failures and never claim verified retention', () => fixture(async f => {
  const output = join(f.cwd, 'unknown-reference.txt')
  await writeFile(await f.owned(output), 'keep on uncertainty', { mode: 0o600 })
  const data = await f.prepare('unknown-reference', presented(output))
  const payload = await captureGeneratedFiles(data.session, data.prepared, { home: f.home })
  for (const protection of ['References cannot be verified', { code: 'verification-failed', sessionId: 'consumer', reason: 'References cannot be verified' }]) {
    const result = await cleanupGeneratedFiles(data.prepared, payload, { home: f.home, protect: async () => protection })
    assert.equal(result.removed, 0)
    assert.equal(result.retained, 1)
    assert.match(result.failed[0].reason, /cannot be verified/)
    assert.equal(result.retainedDetails, undefined)
    assert.equal(await readFile(output, 'utf8'), 'keep on uncertainty')
  }
}))

test('cleanup rechecks protect immediately before unlink and skips symlink or hardlink targets', () => fixture(async f => {
  const output = join(f.cwd, 'protect.txt')
  await writeFile(await f.owned(output), 'protected')
  const fixtureData = await f.prepare('protect', presented(output))
  const payload = await captureGeneratedFiles(fixtureData.session, fixtureData.prepared, { home: f.home })
  let calls = 0
  const protectedResult = await cleanupGeneratedFiles(fixtureData.prepared, payload, {
    home: f.home, protect: async () => (++calls === 2 ? 'another session references this file' : undefined),
  })
  assert.equal(calls, 2)
  assert.equal(protectedResult.removed, 0)
  assert.equal(protectedResult.retained, 1)
  assert.equal(await exists(output), true)
  const symlinkTarget = join(f.cwd, 'symlink.txt')
  const hardlinkTarget = join(f.cwd, 'hardlink.txt')
  await symlink(output, symlinkTarget)
  await link(output, hardlinkTarget)
  const unsafe = await f.prepare('unsafe-links', presented(symlinkTarget, hardlinkTarget))
  const unsafePayload = await captureGeneratedFiles(unsafe.session, unsafe.prepared, { home: f.home })
  assert.equal(unsafePayload.entries.length, 0)
  assert.equal(unsafePayload.skipped.length, 2)
}))

test('refuses to discard the only previous payload when recapture logs fail or omit a missing source', () => fixture(async f => {
  const output = join(f.cwd, 'only-copy.txt')
  await writeFile(await f.owned(output), 'only verified copy', { mode: 0o600 })
  const previous = await f.prepare('only-copy-previous', presented(output))
  const priorPayload = await captureGeneratedFiles(previous.session, previous.prepared, { home: f.home })
  await rm(await f.owned(output))

  const broken = await f.prepare('only-copy-broken', [])
  await writeFile(await f.owned(broken.log), 'not valid session JSONL')
  await assert.rejects(captureGeneratedFiles(broken.session, broken.prepared, {
    home: f.home, previousBackups: [{ path: previous.prepared, generatedFiles: priorPayload }],
  }), error => error.status === 409)

  const omitted = await f.prepare('only-copy-omitted', [])
  await assert.rejects(captureGeneratedFiles(omitted.session, omitted.prepared, {
    home: f.home, previousBackups: [{ path: previous.prepared, generatedFiles: priorPayload }],
  }), error => error.status === 409)
  await validateGeneratedFiles(previous.prepared, priorPayload, { home: f.home })
  assert.equal(await readFile(join(previous.prepared, priorPayload.entries[0].payload), 'utf8'), 'only verified copy')
}))

test('skips DSH_HOME candidates and treats unreliable legacy logs as empty safe payloads', () => fixture(async f => {
  const protectedHome = join(f.cwd, '.dsh')
  await mkdir(await f.owned(protectedHome), { mode: 0o700 })
  const insideHome = join(protectedHome, 'settings.json')
  await writeFile(await f.owned(insideHome), 'private config')
  const fixtureData = await f.prepare('home-protected', presented(insideHome))
  const protectedPayload = await captureGeneratedFiles(fixtureData.session, fixtureData.prepared, { home: protectedHome })
  assert.equal(protectedPayload.entries.length, 0)
  assert.equal(protectedPayload.skipped.length, 1)
  const malformedSession = join(f.root, 'legacy-session')
  const malformedBackup = join(f.root, 'legacy-backup')
  await mkdir(await f.owned(malformedSession), { mode: 0o700 })
  await mkdir(await f.owned(malformedBackup), { mode: 0o700 })
  await writeFile(await f.owned(join(malformedSession, 'session.jsonl')), 'historical placeholder')
  const legacy = await captureGeneratedFiles(malformedSession, malformedBackup, { home: f.home })
  assert.equal(legacy.entries.length, 0)
  assert.ok(legacy.skipped.length > 0)
  await validateGeneratedFiles(malformedBackup, legacy, { home: f.home })
  assert.deepEqual(await validateGeneratedFiles(malformedBackup, undefined), undefined)
}))
