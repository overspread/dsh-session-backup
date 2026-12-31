import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { prepareSessionTrashReferences } from '../index.js'

const upload = { id: 'file:' + 'ab'.repeat(32), path: '/fixture/managed-upload' }
const uploadRef = { type: 'file', attachmentId: 'sha256:' + 'ab'.repeat(32), bytes: 5, mediaType: 'text/plain', name: 'input.txt' }
const input = content => ({ type: 'user/message', data: { source: { kind: 'user' }, content } })
const delivered = path => ({ type: 'deliverables/presented', data: { files: [{ path }] } })

async function fixture(run) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'dsh-trash-references-'))
  try {
    const sessionsRoot = join(home, 'sessions')
    const backupRoot = join(home, 'backups', 'sessions')
    const cwd = join(home, 'workspace')
    const catalog = new Set()
    const loaded = []
    const persistence = { config: { root: sessionsRoot }, list: async () => [...catalog].map(id => ({ header: { id } })) }
    const sessions = { list: () => [...loaded], flush: async () => true }
    const ctx = { get: key => ({ sessions, sessionPersistence: persistence })[key] }
    const log = async (id, events = [], { directory = join(sessionsRoot, 'project', id), active = true } = {}) => {
      const path = join(directory, 'session.v4.jsonl')
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, [{ type: 'session', id, cwd }, ...events].map(row => JSON.stringify(row)).join('\n') + '\n')
      if (active) catalog.add(id)
      return path
    }
    const generated = { id: 'one', path: join(cwd, 'output.txt') }
    const prepare = ({ sessionIds = ['session-target'], attachments = [upload], outputs = [generated] } = {}) =>
      prepareSessionTrashReferences(ctx, { home, sessionsRoot, backupRoot }, { sessionIds, attachments, generated: outputs })
    await log('session-target', [input([uploadRef]), delivered(generated.path)])
    await run({ log, prepare, generated, backupRoot, catalog, loaded, sessionsRoot })
  } finally { await rm(home, { recursive: true, force: true }) }
}

test('only chosen categories and sessions outside the entire selection produce conflicts', () => fixture(async f => {
  await f.log('session-shared', [input([uploadRef]), delivered(f.generated.path)])
  assert.deepEqual((await f.prepare()).conflicts, [
    { ...upload, category: 'attachments', sessionId: 'session-shared' },
    { ...f.generated, category: 'generated', sessionId: 'session-shared' },
  ])
  assert.deepEqual((await f.prepare({ attachments: [] })).conflicts.map(row => row.category), ['generated'])
  assert.deepEqual((await f.prepare({ outputs: [] })).conflicts.map(row => row.category), ['attachments'])
  assert.deepEqual((await f.prepare({ sessionIds: ['session-target', 'session-shared'] })).conflicts, [])
}))

test('historical backup and trash logs do not conflict or invalidate the live proof', () => fixture(async f => {
  const options = { directory: join(f.backupRoot, '.trash', 'session-past'), active: false }
  const path = await f.log('session-past', [input([uploadRef]), delivered(f.generated.path)], options)
  await f.log('session-past', [input([uploadRef])], { directory: join(f.backupRoot, 'session-past', 'backup'), active: false })
  const plan = await f.prepare()
  assert.deepEqual(plan.conflicts, [])
  await appendFile(path, JSON.stringify(input([uploadRef])) + '\n')
  assert.doesNotThrow(plan.check)
}))

test('adding and removing durable references each invalidate earlier checks', () => fixture(async f => {
  const path = await f.log('session-reader')
  const before = await f.prepare()
  await appendFile(path, JSON.stringify(input([uploadRef])) + '\n')
  assert.throws(before.check, /references changed/i)
  const after = await f.prepare()
  assert.equal(after.conflicts.length, 1)
  await f.log('session-reader')
  assert.throws(after.check, /references changed/i)
}))

test('a loaded reader advancing its sequence invalidates a previously clean check', () => fixture(async f => {
  await f.log('session-reader')
  const live = { id: 'session-reader', seq: 0 }
  f.loaded.push(live)
  const plan = await f.prepare()
  live.seq++
  assert.throws(plan.check, /loaded session references changed/i)
}))

test('a persisted entry omitted from the catalog is not treated as safe', () => fixture(async f => {
  await f.log('session-unlisted', [], { active: false })
  await assert.rejects(f.prepare(), /missing from the active session catalog/i)
}))

test('an unreadable active log refuses both scoped checks', () => fixture(async f => {
  const path = await f.log('session-damaged')
  await appendFile(path, '{bad json}\n')
  await assert.rejects(f.prepare({ outputs: [] }), SyntaxError)
  await assert.rejects(f.prepare({ attachments: [] }), SyntaxError)
}))

test('an active catalog entry without a log refuses scoped checks', () => fixture(async f => {
  f.catalog.add('session-missing')
  await assert.rejects(f.prepare(), /active session log could not be located/i)
  const path = await f.log('session-missing')
  await rm(path)
  await assert.rejects(f.prepare(), /contains no readable log/i)
}))

test('an unresolved input with a matching basename is a generated-file conflict', () => fixture(async f => {
  await f.log('session-reader', [input([{ ...uploadRef, name: 'OUTPUT.TXT' }])])
  assert.deepEqual((await f.prepare({ attachments: [] })).conflicts, [
    { ...f.generated, category: 'generated', sessionId: 'session-reader', reason: 'unverified-input-path' },
  ])
}))
