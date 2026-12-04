import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { observeGeneratedWrites } from '../generated-observer.js'

const stampKeys = ['dev', 'ino', 'mode', 'nlink']
const dirStampKeys = ['dev', 'ino', 'mode']
const success = path => ({
  isError: false,
  value: { path, operation: 'create', before: null, after: 'created' },
  content: [],
  meta: { path, operation: 'create', diffs: [] },
})
const errorResult = { isError: true, error: { message: 'failed' }, content: [] }

async function fixture(run) {
  const root = await mkdtemp(join(await realpathTmp(), 'dsh-generated-observer-'))
  const cwd = join(root, 'project')
  const home = join(root, 'dsh-home')
  const outside = join(root, 'outside')
  await Promise.all([mkdir(cwd, { mode: 0o700 }), mkdir(home, { mode: 0o700 }), mkdir(outside, { mode: 0o700 })])
  try { await run({ root, cwd, home, outside }) } finally { await rm(root, { recursive: true, force: true }) }
}

async function realpathTmp() {
  return `${tmpdir()}/`
}

function harness(cwd, home) {
  const handlers = []
  const ctx = {
    on(name, handler) { assert.equal(name, 'tools/execute'); handlers.push(handler); return () => {} },
    get(name) {
      if (name !== 'workingDirectory') return undefined
      return { get: () => cwd }
    },
    logger: { warn() {} },
  }
  observeGeneratedWrites(ctx, { home })
  assert.equal(handlers.length, 1)
  const exec = filePath => ({
    name: 'write',
    arguments: { file_path: filePath, content: 'created' },
    agent: { session: { header: { cwd } } },
    signal: new AbortController().signal,
  })
  return { handler: handlers[0], exec }
}

function assertIdentity(stamp, keys) {
  assert.deepEqual(Object.keys(stamp).sort(), [...keys].sort())
  for (const key of keys) assert.match(stamp[key], /^\d+$/u)
}

test('captures new file and only missing ancestor directories', async () => fixture(async f => {
  const { handler, exec } = harness(f.cwd, f.home)
  const target = join(f.cwd, 'one', 'two', 'created.txt')
  const result = await handler(exec('one/two/created.txt'), async () => {
    await mkdir(join(f.cwd, 'one', 'two'), { recursive: true, mode: 0o700 })
    await writeFile(target, 'created', { mode: 0o600 })
    return success(target)
  })
  const files = result.meta.sessionBackupCreatedFiles
  const dirs = result.meta.sessionBackupCreatedDirectories
  assert.equal(files.length, 1)
  assert.equal(files[0].path, target)
  assertIdentity(files[0].stamp, stampKeys)
  assert.deepEqual(dirs.map(row => row.path), [join(f.cwd, 'one'), join(f.cwd, 'one', 'two')])
  for (const row of dirs) assertIdentity(row.stamp, dirStampKeys)
  assert.deepEqual(result.value, success(target).value)
}))

test('excludes pre-existing directories while capturing a created file', async () => fixture(async f => {
  await mkdir(join(f.cwd, 'existing'), { mode: 0o700 })
  const { handler, exec } = harness(f.cwd, f.home)
  const target = join(f.cwd, 'existing', 'created.txt')
  const result = await handler(exec('existing/created.txt'), async () => {
    await writeFile(target, 'created', { mode: 0o600 })
    return success(target)
  })
  assert.deepEqual(result.meta.sessionBackupCreatedDirectories, [])
  assert.equal(result.meta.sessionBackupCreatedFiles[0].path, target)
}))

test('ignores updates, failures, and non-write calls without changing results', async () => fixture(async f => {
  const { handler, exec } = harness(f.cwd, f.home)
  const target = join(f.cwd, 'updated.txt')
  await writeFile(target, 'old')
  const update = { ...success(target), value: { ...success(target).value, operation: 'update', before: 'old' }, meta: { path: target, operation: 'update', diffs: [] } }
  assert.deepEqual(await handler(exec('updated.txt'), async () => update), update)
  assert.deepEqual(await handler({ ...exec('failed.txt'), name: 'write' }, async () => errorResult), errorResult)
  assert.deepEqual(await handler({ ...exec('other.txt'), name: 'other' }, async () => success(join(f.cwd, 'other.txt'))), success(join(f.cwd, 'other.txt')))
}))

test('rejects symlink ancestors and paths outside cwd or DSH_HOME', async () => fixture(async f => {
  await symlink(f.outside, join(f.cwd, 'linked'))
  const { handler, exec } = harness(f.cwd, f.home)
  const linkedTarget = join(f.cwd, 'linked', 'created.txt')
  const linkedResult = success(linkedTarget)
  const linked = await handler(exec('linked/created.txt'), async () => {
    await writeFile(linkedTarget, 'created')
    return linkedResult
  })
  assert.strictEqual(linked, linkedResult)

  const outsideTarget = join(f.root, 'other', 'created.txt')
  const outsideResult = success(outsideTarget)
  const outside = await handler(exec('../other/created.txt'), async () => outsideResult)
  assert.strictEqual(outside, outsideResult)

  const homeTarget = join(f.home, 'created.txt')
  const homeResult = success(homeTarget)
  const home = await handler(exec('../dsh-home/created.txt'), async () => homeResult)
  assert.strictEqual(home, homeResult)
}))

test('invokes next exactly once when the wrapped tool throws', async () => fixture(async f => {
  const { handler, exec } = harness(f.cwd, f.home)
  let calls = 0
  await assert.rejects(handler({ ...exec('ignored.txt'), name: 'other' }, async () => {
    calls += 1
    throw new Error('dispatch failed')
  }), /dispatch failed/u)
  assert.equal(calls, 1)
}))

test('preserves successful write when an observation check fails', async () => fixture(async f => {
  const { handler } = harness(f.cwd, f.home)
  const result = success(join(f.cwd, 'missing-cwd.txt'))
  const observed = await handler({
    name: 'write', arguments: { file_path: 'missing-cwd.txt' },
    agent: { session: { header: { cwd: join(f.root, 'does-not-exist') } } },
    signal: new AbortController().signal,
  }, async () => result)
  assert.strictEqual(observed, result)
}))

test('drops overlapping provisional directories conservatively', async () => fixture(async f => {
  const { handler, exec } = harness(f.cwd, f.home)
  const first = join(f.cwd, 'shared', 'first.txt')
  const second = join(f.cwd, 'shared', 'second.txt')
  let release
  const gate = new Promise(resolve => { release = resolve })
  const one = handler(exec('shared/first.txt'), async () => {
    await gate
    await mkdir(join(f.cwd, 'shared'), { recursive: true })
    await writeFile(first, 'one')
    return success(first)
  })
  const two = handler(exec('shared/second.txt'), async () => {
    await mkdir(join(f.cwd, 'shared'), { recursive: true })
    await writeFile(second, 'two')
    release()
    return success(second)
  })
  const [a, b] = await Promise.all([one, two])
  assert.deepEqual(a.meta.sessionBackupCreatedDirectories, [])
  assert.deepEqual(b.meta.sessionBackupCreatedDirectories, [])
  assert.equal(a.meta.sessionBackupCreatedFiles.length, 1)
  assert.equal(b.meta.sessionBackupCreatedFiles.length, 1)
}))
