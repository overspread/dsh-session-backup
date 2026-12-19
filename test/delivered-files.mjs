/** Delivered-file reads use only private mkdtemp fixtures and stub persistence services. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import * as zlib from 'node:zlib'
import { DeliveredFileStore } from '../delivered-files.js'

const PREFIX = 'dsh-delivered-file-tests-'
const presented = (...paths) => ({ type: 'deliverables/presented', data: { files: paths.map(path => ({ path })) } })
const header = (id, cwd) => ({ type: 'session', version: 4, id, createdAt: 1, isSeeded: false, delegationDepth: 0, ...(cwd === undefined ? {} : { cwd }) })
const jsonl = rows => `${rows.map(row => JSON.stringify(row)).join('\n')}\n`
const hash = path => createHash('sha256').update(path).digest('hex')
const context = persistence => ({ get: key => key === 'sessionPersistence' ? persistence : undefined })

function memory(records = []) {
  const state = { identity: Symbol('test persistence'), records: new Map(records.map(record => [record.header.id, record])), opens: [], reads: [], closes: [] }
  return {
    state,
    get identity() { return state.identity },
    async list() {
      if (state.listError) throw state.listError
      return [...state.records.values()].map(record => ({ header: record.header, revision: record.revision }))
    },
    async open(id, access) {
      assert.equal(access, 'read', 'the store never takes write ownership')
      state.opens.push(id)
      const record = state.records.get(id)
      if (record.openError) throw record.openError
      return {
        header: record.header,
        async read(offset, length) {
          assert.ok(Number.isSafeInteger(offset) && offset >= 0)
          assert.ok(Number.isSafeInteger(length) && length > 0 && length <= 256)
          state.reads.push({ id, offset, length })
          if (record.readError) throw record.readError
          return { events: record.events.slice(offset, offset + Math.min(length, record.pageSize ?? length)) }
        },
        async close() { state.closes.push(id); if (record.closeError) throw record.closeError },
      }
    },
  }
}

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  assert.ok(isAbsolute(root))
  assert.equal(dirname(root), parent)
  assert.ok(basename(root).startsWith(PREFIX))
  const workspace = join(root, 'workspace')
  const backupRoot = join(root, 'backups')
  await mkdir(workspace)
  await mkdir(backupRoot)
  const owned = async path => {
    const absolute = resolve(path)
    const rel = relative(root, absolute)
    assert.ok(isAbsolute(absolute) && rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `fixture-only mutation: ${absolute}`)
    assert.equal(await realpath(root), root)
    assert.equal(await realpath(dirname(absolute)), dirname(absolute), 'fixture mutations do not traverse a linked parent')
    return absolute
  }
  const remove = async (path, options) => rm(await owned(path), options)
  const move = async (from, to) => rename(await owned(from), await owned(to))
  const file = async (name, content = 'fixture content') => {
    const path = join(workspace, name)
    await writeFile(path, content, { mode: 0o600 })
    return path
  }
  const log = async (name, rows, fileName = 'session.v4.jsonl') => {
    const path = join(backupRoot, name, fileName)
    await mkdir(dirname(path), { recursive: true })
    const text = typeof rows === 'string' ? rows : jsonl(rows)
    const data = fileName.endsWith('.zstd') ? zlib.zstdCompressSync(Buffer.from(text)) : text
    await writeFile(path, data, { mode: 0o600 })
    return { path, directory: join(backupRoot, name.split('/')[0]) }
  }
  try { await run({ root, workspace, backupRoot, file, log, owned, remove, move }) }
  finally {
    const target = await realpath(root)
    assert.ok(isAbsolute(target))
    assert.equal(target, root)
    assert.equal(dirname(target), parent)
    assert.ok(basename(target).startsWith(PREFIX))
    await rm(target, { recursive: true, force: true })
  }
}

const record = (id, cwd, events, revision = 'one') => ({ header: { id, ...(cwd === undefined ? {} : { cwd }) }, events, revision })
const rowFor = (rows, path) => rows.find(row => row.paths[0] === path)

async function fixtureTree(root) {
  const result = []
  const pending = [root]
  while (pending.length > 0) {
    const path = pending.pop()
    const info = await lstat(path, { bigint: true })
    result.push([relative(root, path), String(info.ino), String(info.mode), String(info.size), String(info.mtimeNs)])
    if (info.isDirectory()) for (const name of await readdir(path)) pending.push(join(path, name))
  }
  return result.sort((left, right) => left[0].localeCompare(right[0]))
}

test('live persistence reads bounded batches, closes handles and recognizes only explicit events', () => fixture(async f => {
  const path = await f.file('report.docx', 'a real fixture report')
  const ignored = await f.file('unpresented.docx', 'ordinary chat is not a delivery')
  const events = Array.from({ length: 600 }, () => ({ type: 'assistant/message', data: { text: ignored } }))
  events.splice(300, 0, presented('report.docx', path, './report.docx'))
  events.push({ type: 'tool/result', data: { event: presented(ignored), files: [{ path: ignored }] } })
  events.push({ type: 'deliverables/presented-extra', data: { files: [{ path: ignored }] } })
  const source = memory([record('live', f.workspace, events)])
  const store = new DeliveredFileStore(context(source), { backupRoot: f.backupRoot })
  assert.deepEqual(await store.inventory(), [{ sessionId: 'live', count: 1, bytes: Buffer.byteLength('a real fixture report') }])
  assert.deepEqual(source.state.closes, ['live'])
  assert.deepEqual(source.state.reads.map(read => read.offset), [0, 256, 512, 603])
  const files = await store.files('live')
  const info = await lstat(path, { bigint: true })
  const revision = ['dev', 'ino', 'mode', 'size', 'mtimeNs', 'ctimeNs'].map(key => String(info[key])).join(':')
  assert.deepEqual(files, [{ id: hash(path), name: 'report.docx', kind: 'delivered', bytes: Buffer.byteLength('a real fixture report'), paths: [path], available: true, status: 'external', readOnly: true, revision }])
  assert.deepEqual(source.state.opens, ['live'], 'unchanged revision reuses parsed references')
  assert.deepEqual(await store.files('live', { id: files[0].id }), files)
  assert.deepEqual(await store.files('live', { id: hash(ignored) }), [])
  assert.deepEqual(await store.files('unknown'), [])
  assert.deepEqual(await store.files(undefined), [])
}))

test('revision changes, source deletion, service identity replacement and absent revisions cannot leave stale refs', () => fixture(async f => {
  const first = await f.file('first.txt', 'first')
  const second = await f.file('second.txt', 'second')
  const source = memory([record('changing', f.workspace, [presented(first)])])
  const store = new DeliveredFileStore(context(source), {})
  assert.deepEqual((await store.files('changing')).map(row => row.paths[0]), [first])
  source.state.records.set('changing', record('changing', f.workspace, [presented(second)], 'two'))
  assert.deepEqual((await store.files('changing')).map(row => row.paths[0]), [second])
  source.state.records.delete('changing')
  assert.deepEqual(await store.inventory(), [])
  source.state.records.set('changing', record('changing', f.workspace, [presented(first)], 'two'))
  assert.deepEqual((await store.files('changing')).map(row => row.paths[0]), [first])
  source.state.identity = Symbol('replacement backend')
  source.state.records.set('changing', record('changing', f.workspace, [presented(second)], 'two'))
  assert.deepEqual((await store.files('changing')).map(row => row.paths[0]), [second])
  source.state.records.get('changing').revision = undefined
  assert.deepEqual((await store.files('changing')).map(row => row.paths[0]), [second])
  source.state.records.get('changing').events = [presented(first)]
  assert.deepEqual((await store.files('changing')).map(row => row.paths[0]), [first])
  assert.equal(source.state.opens.length, source.state.closes.length)
}))

test('file metadata is fresh even when live revision is unchanged and file ids remain stable', () => fixture(async f => {
  const path = await f.file('moving.txt', 'one')
  const source = memory([record('metadata', f.workspace, [presented(path)])])
  const store = new DeliveredFileStore(context(source), {})
  const [initial] = await store.files('metadata')
  await writeFile(path, 'more bytes')
  assert.deepEqual(await store.inventory(), [{ sessionId: 'metadata', count: 1, bytes: 10 }])
  await f.remove(path)
  const [missing] = await store.files('metadata')
  assert.equal(missing.id, initial.id)
  assert.equal(missing.status, 'missing')
  assert.equal(missing.available, false)
  assert.equal(missing.bytes, 0)
  assert.ok(missing.reason)
  await writeFile(path, 'back')
  assert.equal((await store.files('metadata'))[0].status, 'external')
  assert.equal(source.state.opens.length, 1)
}))

test('short read pages continue until empty and read/close failures stay local to one session', () => fixture(async f => {
  const path = await f.file('healthy.txt', 'healthy')
  const healthy = record('healthy', f.workspace, [presented(path), presented(path), presented(path)])
  healthy.pageSize = 1
  const broken = record('broken', f.workspace, [])
  broken.readError = Object.assign(new Error('fixture read failed'), { code: 'FIXTURE_READ' })
  const failedClose = record('close-fails', f.workspace, [presented(path)])
  failedClose.closeError = Object.assign(new Error('fixture close failed'), { code: 'FIXTURE_CLOSE' })
  const source = memory([broken, healthy, failedClose])
  const store = new DeliveredFileStore(context(source), {})
  const errors = []
  assert.deepEqual(await store.inventory({ onError: error => errors.push(error) }), [{ sessionId: 'healthy', count: 1, bytes: 7 }])
  assert.deepEqual(new Set(source.state.closes), new Set(['healthy', 'broken', 'close-fails']))
  assert.deepEqual(errors.map(error => error.sessionId).sort(), ['broken', 'close-fails'])
  assert.ok(errors.every(error => typeof error.code === 'string' && typeof error.reason === 'string'))
  assert.deepEqual(source.state.reads.filter(read => read.id === 'healthy').map(read => read.offset), [0, 1, 2, 3])
  assert.deepEqual(await store.inventory({ onError() { throw new Error('broken observer') } }), [{ sessionId: 'healthy', count: 1, bytes: 7 }])
}))

test('backup logs accept explicit events from named plain logs, with cwd from the first session header only', () => fixture(async f => {
  const absolute = await f.file('absolute.pdf', 'absolute')
  const relativePath = await f.file('relative.pdf', 'relative')
  const noHeader = await f.file('headerless.pdf', 'headerless')
  const ignored = await f.file('ignored.pdf')
  const backup = await f.log('copy', [header('backed', f.workspace), presented(absolute, 'relative.pdf'), { type: 'assistant/message', data: { text: ignored } }])
  await f.log('copy/history', [presented(noHeader, 'ignored.pdf'), header('backed', f.workspace), presented('ignored.pdf')], 'session.v123.jsonl')
  await f.log('copy', [presented(ignored)], 'not-session.jsonl')
  await f.log('copy', [presented(ignored)], 'session.v4.jsonl.tmp')
  await f.log('copy', [presented(ignored)], 'report.jsonl')
  const source = memory([])
  const errors = []
  let receivedRoot
  const store = new DeliveredFileStore(context(source), { backupRoot: f.backupRoot }, { listBackups: async root => { receivedRoot = root; return [{ sessionId: 'backed', path: backup.directory }] } })
  assert.deepEqual((await store.files('backed')).map(row => row.paths[0]).sort(), [absolute, relativePath, noHeader].sort())
  assert.deepEqual(await store.inventory({ onError: error => errors.push(error) }), [{ sessionId: 'backed', count: 3, bytes: 26 }])
  assert.equal(receivedRoot, f.backupRoot)
  assert.equal(errors.filter(error => error.code === 'DELIVERED_FILES_NO_CWD').length, 2)
}))

test('built-in zstd parsing works for backup events', { skip: typeof zlib.zstdCompressSync !== 'function' || typeof zlib.createZstdDecompress !== 'function' }, () => fixture(async f => {
  const path = await f.file('compressed.txt', 'zstd file')
  const backup = await f.log('compressed', [header('compressed', f.workspace), presented('compressed.txt')], 'session.v4.jsonl.zstd')
  const store = new DeliveredFileStore(context(undefined), { backupRoot: f.backupRoot }, { listBackups: async () => [{ sessionId: 'compressed', path: backup.directory }] })
  assert.deepEqual(await store.inventory(), [{ sessionId: 'compressed', count: 1, bytes: 9 }])
  assert.equal((await store.files('compressed'))[0].paths[0], path)
}))

test('backup updates, removed logs and removed source rows are reflected on every read', () => fixture(async f => {
  const first = await f.file('backup-first.txt', 'one')
  const second = await f.file('backup-second.txt', 'two')
  const backup = await f.log('changing', [header('backup-changing', f.workspace), presented(first)])
  let rows = [{ sessionId: 'backup-changing', path: backup.directory }]
  const store = new DeliveredFileStore(context(undefined), { backupRoot: f.backupRoot }, { listBackups: async () => rows })
  assert.equal((await store.files('backup-changing'))[0].paths[0], first)
  await f.log('changing', [header('backup-changing', f.workspace), presented(second)])
  assert.equal((await store.files('backup-changing'))[0].paths[0], second)
  await f.remove(backup.path)
  assert.deepEqual(await store.inventory(), [])
  await f.log('changing', [header('backup-changing', f.workspace), presented(first)])
  assert.equal((await store.files('backup-changing'))[0].paths[0], first)
  rows = []
  assert.deepEqual(await store.files('backup-changing'), [])
  rows = [{ sessionId: 'backup-changing', path: backup.directory }]
  await f.remove(backup.directory, { recursive: true })
  const errors = []
  assert.deepEqual(await store.inventory({ onError: error => errors.push(error) }), [])
  assert.equal(errors[0].sessionId, 'backup-changing')
}))

test('live and backup references deduplicate per normalized path within each session', () => fixture(async f => {
  const path = await f.file('shared.txt', 'shared')
  const backup = await f.log('dedup', [header('same', f.workspace), presented(path, './shared.txt')])
  const source = memory([record('same', f.workspace, [presented(path, 'shared.txt')]), record('other', f.workspace, [presented(path)])])
  const store = new DeliveredFileStore(context(source), { backupRoot: f.backupRoot }, { listBackups: async () => [{ sessionId: 'same', path: backup.directory }, { sessionId: 'same', path: backup.directory }] })
  assert.deepEqual(await store.inventory(), [{ sessionId: 'other', count: 1, bytes: 6 }, { sessionId: 'same', count: 1, bytes: 6 }])
  assert.equal((await store.files('same')).length, 1)
  assert.equal((await store.files('other'))[0].id, hash(path))
}))

test('live and copied logs resolve presentations after every work-root switch, including across read pages', () => fixture(async f => {
  const first = await f.file('first.txt')
  const worktree = join(f.root, 'worktree')
  await mkdir(await f.owned(worktree))
  const second = join(worktree, 'second.txt')
  await writeFile(await f.owned(second), 'worktree content', { mode: 0o600 })
  const events = [
    presented('first.txt'), { type: 'workspace-root/change', data: { cwd: worktree } },
    presented('second.txt', second), { type: 'workspace-root/change', data: { cwd: f.workspace } },
    presented('first.txt', first),
  ]
  const live = record('switching', f.workspace, events)
  live.pageSize = 1
  const backup = await f.log('switching', [header('switching', f.workspace), ...events])
  const source = memory([live])
  const store = new DeliveredFileStore(context(source), { backupRoot: f.backupRoot }, {
    listBackups: async () => [{ sessionId: 'switching', path: backup.directory }],
  })
  const issues = []
  assert.deepEqual((await store.files('switching', { onError: issue => issues.push(issue) })).map(row => row.paths[0]).sort(), [first, second].sort())
  assert.deepEqual(issues, [])
  source.state.records.clear()
  assert.deepEqual((await store.files('switching')).map(row => row.paths[0]).sort(), [first, second].sort())
}))

test('invalid work-root changes invalidate relative path resolution until the next reliable root', () => fixture(async f => {
  const path = await f.file('report.txt')
  const events = [
    { type: 'workspace-root/change', data: { cwd: 'remote://unreliable' } }, presented('wrong.txt'),
    { type: 'workspace-root/change', data: { cwd: f.workspace } }, presented('report.txt'),
  ]
  const source = memory([record('invalid-switch', f.workspace, events)])
  const issues = []
  const store = new DeliveredFileStore(context(source), {})
  assert.deepEqual((await store.files('invalid-switch', { onError: issue => issues.push(issue) })).map(row => row.paths[0]), [path])
  assert.equal(issues[0].code, 'DELIVERED_FILES_NO_CWD')
}))

test('relative paths without a reliable cwd and malformed explicit paths are ignored, not inferred', () => fixture(async f => {
  const path = await f.file('valid.txt', 'valid')
  const events = [presented(path, 'valid.txt', '', ' ', null, 5, 'nul\u0000name', 'file:///tmp/nope', 'https://example.invalid/x', 'C:\\private\\file')]
  events.push({ type: 'deliverables/presented', data: { files: [{ path, bytes: Number.MAX_VALUE, name: '../../evil', kind: 'artifact' }] } })
  const source = memory([record('cwd-missing', undefined, events), record('cwd-relative', 'relative/workspace', [presented('valid.txt')])])
  const errors = []
  const store = new DeliveredFileStore(context(source), {})
  assert.deepEqual(await store.inventory({ onError: error => errors.push(error) }), [{ sessionId: 'cwd-missing', count: 1, bytes: 5 }])
  const [row] = await store.files('cwd-missing')
  assert.equal(row.name, 'valid.txt')
  assert.equal(row.bytes, 5, 'untrusted event byte counts are never used')
  assert.ok(Number.isSafeInteger(row.bytes))
  assert.ok(errors.some(error => error.code === 'DELIVERED_FILES_NO_CWD'))
  assert.ok(errors.some(error => error.code === 'DELIVERED_FILES_INVALID_PATH'))
  const repeatedErrors = []
  await store.inventory({ onError: error => repeatedErrors.push(error) })
  assert.equal(repeatedErrors.length, errors.length, 'cached parse issues remain observable')
}))

test('original directories, symlinks and symlinked ancestors are unavailable; absent files remain visible', () => fixture(async f => {
  const original = await f.file('original.txt', 'never copied or modified')
  const linked = join(f.workspace, 'linked.txt')
  const dangling = join(f.workspace, 'dangling.txt')
  const missingPath = join(f.workspace, 'missing.txt')
  const directory = join(f.workspace, 'directory')
  const parentLink = join(f.workspace, 'linked-parent')
  await mkdir(directory)
  await symlink(original, linked)
  await symlink(missingPath, dangling)
  await symlink(f.workspace, parentLink)
  const throughLink = join(parentLink, 'original.txt')
  const source = memory([record('unsafe-originals', f.workspace, [presented(original, linked, dangling, missingPath, directory, throughLink)])])
  const store = new DeliveredFileStore(context(source), {})
  const rows = await store.files('unsafe-originals')
  assert.equal(rows.length, 6)
  assert.equal(rowFor(rows, original).status, 'external')
  for (const path of [linked, dangling, directory, throughLink]) {
    assert.equal(rowFor(rows, path).status, 'unsafe')
    assert.equal(rowFor(rows, path).available, false)
    assert.equal(rowFor(rows, path).bytes, 0)
    assert.ok(rowFor(rows, path).reason)
  }
  assert.equal(rowFor(rows, missingPath).status, 'missing')
  assert.ok(rows.every(row => row.readOnly === true))
}))

test('backup traversal rejects symlinked roots, rows, ancestors and logs, and paths outside the backup root', () => fixture(async f => {
  const path = await f.file('protected.txt', 'protected')
  const good = await f.log('good', [header('good', f.workspace), presented(path)])
  const poisoned = await f.log('poisoned', [header('poisoned', f.workspace), presented(path)])
  const outside = join(f.root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'session.v4.jsonl'), jsonl([presented(path)]))
  const linkedRow = join(f.backupRoot, 'linked-row')
  const linkedLog = join(f.backupRoot, 'poisoned', 'session.v9.jsonl')
  const linkedDirectory = join(f.backupRoot, 'poisoned', 'linked-directory')
  await symlink(outside, linkedRow)
  await symlink(join(outside, 'session.v4.jsonl'), linkedLog)
  await symlink(outside, linkedDirectory)
  await f.remove(poisoned.path)
  const rows = [
    { sessionId: 'good', path: good.directory },
    { sessionId: 'outside', path: outside },
    { sessionId: 'dotdot', path: join(f.backupRoot, '..', 'outside') },
    { sessionId: 'linked-row', path: linkedRow },
    { sessionId: 'linked-parent', path: join(linkedRow, 'child') },
    { sessionId: 'poisoned', path: poisoned.directory },
    { sessionId: 'relative-row', path: 'relative/path' },
    { sessionId: 'root-row', path: f.backupRoot },
  ]
  const store = new DeliveredFileStore(context(undefined), { backupRoot: f.backupRoot }, { listBackups: async () => rows })
  const errors = []
  assert.deepEqual(await store.inventory({ onError: error => errors.push(error) }), [{ sessionId: 'good', count: 1, bytes: 9 }])
  assert.ok(errors.length >= 8)
  assert.ok(errors.every(error => typeof error.reason === 'string'))
  const rootLink = join(f.root, 'linked-backups')
  await symlink(f.backupRoot, rootLink)
  let called = false
  const rooted = new DeliveredFileStore(context(undefined), { backupRoot: rootLink }, { listBackups: async () => { called = true; return rows } })
  assert.deepEqual(await rooted.inventory(), [])
  assert.equal(called, false, 'a linked root is rejected before invoking the backup callback')
}))

test('malformed/incomplete logs and mismatched headers do not discard other sessions or healthy logs', () => fixture(async f => {
  const path = await f.file('survivor.txt', 'survives')
  const bad = await f.log('bad', '{invalid json}\n')
  await f.log('bad', jsonl([header('bad', f.workspace), presented(path)]).trimEnd(), 'session.v5.jsonl')
  await f.log('bad', [header('different-session', f.workspace), presented(path)], 'session.v6.jsonl')
  await f.log('bad', [header('bad', f.workspace), presented(path)], 'session.v7.jsonl')
  const healthy = await f.log('healthy', [header('backup-healthy', f.workspace), presented(path)])
  const source = memory([record('live-healthy', f.workspace, [presented(path)])])
  const errors = []
  const store = new DeliveredFileStore(context(source), { backupRoot: f.backupRoot }, { listBackups: async () => [{ sessionId: 'bad', path: bad.directory }, { sessionId: 'backup-healthy', path: healthy.directory }] })
  assert.deepEqual((await store.inventory({ onError: error => errors.push(error) })).map(row => row.sessionId), ['backup-healthy', 'bad', 'live-healthy'])
  assert.equal(errors.length, 3)
  assert.ok(errors.every(error => error.sessionId === 'bad'))
  source.state.listError = new Error('live list unavailable')
  assert.deepEqual((await store.inventory()).map(row => row.sessionId), ['backup-healthy', 'bad'])
}))

test('backup callback failure does not suppress live sessions and an absent root creates nothing', () => fixture(async f => {
  const path = await f.file('live-only.txt', 'live')
  const source = memory([record('live-only', f.workspace, [presented(path)])])
  const errors = []
  const store = new DeliveredFileStore(context(source), { backupRoot: f.backupRoot }, { listBackups: async () => { throw Object.assign(new Error('fixture backup listing failed'), { code: 'FIXTURE_BACKUP' }) } })
  assert.deepEqual(await store.inventory({ onError: error => errors.push(error) }), [{ sessionId: 'live-only', count: 1, bytes: 4 }])
  assert.deepEqual(errors, [{ code: 'FIXTURE_BACKUP', reason: 'fixture backup listing failed' }])
  const absent = join(f.root, 'not-created')
  const empty = new DeliveredFileStore(context(undefined), { backupRoot: absent }, { listBackups: async () => { throw new Error('should not list missing root') } })
  assert.deepEqual(await empty.inventory(), [])
  assert.deepEqual(await empty.files('missing'), [])
  await assert.rejects(lstat(absent), { code: 'ENOENT' })
}))

test('read-only API does not write, copy or remove original files or create a registry', () => fixture(async f => {
  const path = await f.file('do-not-touch.txt', 'contents must remain exactly the same')
  const backup = await f.log('read-only', [header('read-only', f.workspace), presented(path)])
  const source = memory([record('read-only', f.workspace, [presented(path)])])
  const store = new DeliveredFileStore(context(source), { backupRoot: f.backupRoot }, { listBackups: async () => [{ sessionId: 'read-only', path: backup.directory }] })
  const before = await fixtureTree(f.root)
  const contents = await readFile(path)
  for (const name of ['save', 'remove', 'removeSelected', 'cleanup']) assert.equal(typeof store[name], 'undefined')
  for (let index = 0; index < 3; index += 1) {
    assert.equal((await store.inventory())[0].count, 1)
    const [row] = await store.files('read-only')
    assert.equal(row.status, 'external')
    assert.equal(row.readOnly, true)
    assert.equal(row.id, hash(path))
    assert.equal((await store.files('read-only', { id: row.id })).length, 1)
  }
  assert.deepEqual(await fixtureTree(f.root), before, 'only read-only metadata and log reads occurred')
  assert.deepEqual(await readFile(path), contents)
}))
