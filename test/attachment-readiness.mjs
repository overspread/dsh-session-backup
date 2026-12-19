/** Selectable-state and reference-scan cache contracts for manual upload cleanup. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { link, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import test from 'node:test'
import { createCleanupFileService } from '../index.js'
import { AttachmentCleanupStore, attachmentReferenceCacheStats } from '../attachments.js'

const PREFIX = 'dsh-attachment-readiness-'
const ALLOW = { blocked: () => false }

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await realpath(await mkdtemp(join(parent, PREFIX)))
  const home = join(root, 'home')
  const sessionsRoot = join(home, 'sessions')
  const backupRoot = join(home, 'backups', 'sessions')
  await mkdir(home, { mode: 0o700 })
  await mkdir(join(sessionsRoot, 'project'), { recursive: true, mode: 0o700 })
  await mkdir(backupRoot, { recursive: true, mode: 0o700 })
  const logPath = id => join(sessionsRoot, 'project', id, 'session.v4.jsonl')
  const writeLog = async (id, events = []) => {
    const path = logPath(id)
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, events.map(event => JSON.stringify(event)).join('\n') + (events.length === 0 ? '' : '\n'), { mode: 0o600 })
    return path
  }
  const upload = async data => {
    const sha256 = createHash('sha256').update(data).digest('hex')
    const bytes = Buffer.byteLength(data)
    const root = join(home, 'attachments', 'v1')
    const canonical = join(root, 'file-objects', sha256.slice(0, 2), sha256)
    await mkdir(dirname(canonical), { recursive: true, mode: 0o700 })
    await writeFile(canonical, data, { mode: 0o600 })
    const aliases = join(root, 'files', sha256.slice(0, 2), sha256)
    await mkdir(aliases, { recursive: true, mode: 0o700 })
    const alias = join(aliases, 'upload.txt')
    await link(canonical, alias)
    return {
      id: `file:${sha256}`, kind: 'file', sha256, bytes, canonical, alias,
      ref: { attachmentId: `sha256:${sha256}`, bytes, mediaType: 'text/plain', name: 'upload.txt' },
    }
  }
  const ledger = async (sessionId, uploads) => {
    const registry = join(home, 'attachment-cleanup', 'registry')
    await mkdir(registry, { recursive: true, mode: 0o700 })
    await writeFile(join(registry, `${sessionId}.json`),
      JSON.stringify({ version: 1, sessionId, entries: uploads.map(item => ({ kind: item.kind, sha256: item.sha256, bytes: item.bytes })) }) + '\n',
      { mode: 0o600 })
  }
  const store = new AttachmentCleanupStore(home, {})
  const service = createCleanupFileService(
    { get: () => undefined },
    { home, backupRoot },
    { inventory: async () => [], files: async () => [], removeSelected: async () => assert.fail('artifacts are not part of this fixture') },
    store,
    () => ALLOW,
  )
  try { await run({ root, home, sessionsRoot, backupRoot, writeLog, logPath, upload, ledger, store, service }) }
  finally {
    const target = await realpath(root)
    assert.equal(dirname(target), parent)
    assert.equal(basename(target).startsWith(PREFIX), true)
    await rm(target, { recursive: true, force: true })
  }
}

test('upload rows are selectable only after a clean reference and use assessment', () => fixture(async f => {
  const owner = 'session-owner'
  const other = 'session-other'
  const clean = await f.upload('clean pending upload')
  const referenced = await f.upload('still referenced elsewhere')
  await f.ledger(owner, [clean, referenced])
  await f.writeLog(owner, [{ type: 'user/message', data: { content: [{ type: 'text', text: 'no upload reference in this log' }] } }])
  await f.writeLog(other, [{ type: 'user/message', data: { content: [referenced.ref] } }])

  const rows = await f.store.files(owner, { guard: ALLOW, assessReferences: true })
  const byId = new Map(rows.map(row => [row.id, row]))
  assert.equal(byId.get(clean.id).status, 'pending')
  assert.equal(byId.get(clean.id).readOnly, false)
  assert.equal(byId.get(referenced.id).status, 'referenced')
  assert.equal(byId.get(referenced.id).readOnly, true)
  assert.ok(byId.get(referenced.id).reason)

  // A listing without reference/use assessment never promises selectability.
  const unassessed = await f.store.files(owner)
  assert.ok(unassessed.every(row => row.readOnly === true))

  // Guard verdicts keep their status and are read-only.
  const deferred = await f.store.files(owner, { guard: { blocked: () => true }, assessReferences: true })
  const deferredRow = deferred.find(row => row.id === clean.id)
  assert.equal(deferredRow.status, 'deferred')
  assert.equal(deferredRow.readOnly, true)
  assert.ok(deferred.every(row => row.readOnly === true))
  const restart = await f.store.files(owner, {
    guard: { blocked: () => true, early: false, reason: 'observer started late' }, assessReferences: true,
  })
  const restartRow = restart.find(row => row.id === clean.id)
  assert.equal(restartRow.status, 'restart-required')
  assert.equal(restartRow.readOnly, true)
  assert.ok(restart.every(row => row.readOnly === true))
  const unavailable = await f.store.files(owner, { guard: { reason: 'no observer' }, assessReferences: true })
  const unavailableRow = unavailable.find(row => row.id === clean.id)
  assert.equal(unavailableRow.status, 'unverified')
  assert.equal(unavailableRow.readOnly, true)
  assert.ok(unavailable.every(row => row.readOnly === true))

  // Changed object bytes make the row unsafe; it stays visible but read-only.
  await writeFile(clean.canonical, 'CHANGED bytes!!!!!', { mode: 0o600 })
  const unsafe = await f.store.files(owner, { guard: ALLOW, assessReferences: true })
  const unsafeRow = unsafe.find(row => row.id === clean.id)
  assert.equal(unsafeRow.status, 'unsafe')
  assert.equal(unsafeRow.readOnly, true)
}))

test('file rows and previews exclude protected uploads while inventory stops advertising them as removable', () => fixture(async f => {
  const owner = 'session-preview'
  const other = 'session-preview-other'
  const selectable = await f.upload('selectable upload bytes')
  const protectedItem = await f.upload('protected upload bytes')
  await f.ledger(owner, [selectable, protectedItem])
  await f.writeLog(owner, [{ type: 'user/message', data: { content: [{ type: 'text', text: 'owner log without attachment rows' }] } }])
  await f.writeLog(other, [{ type: 'user/message', data: { content: [protectedItem.ref] } }])

  const inventory = await f.service.inventory()
  const group = inventory.groups.find(row => row.sessionId === owner)
  assert.equal(group.attachments, 2)
  assert.equal(group.count, 2)
  assert.equal(group.removable, 0, 'declared upload totals are not removable counts')

  const details = await f.service.files(owner)
  assert.equal(details.errors.length, 0)
  const rows = new Map(details.files.map(row => [row.id, row]))
  assert.equal(rows.get(selectable.id).readOnly, false)
  assert.equal(rows.get(selectable.id).status, 'pending')
  assert.equal(rows.get(protectedItem.id).readOnly, true)
  assert.equal(rows.get(protectedItem.id).status, 'referenced')

  await assert.rejects(f.service.previewRemoval({
    scope: 'selected',
    items: [{ sessionId: owner, source: 'attachments', id: protectedItem.id }],
  }), error => error?.status === 409)

  const plan = await f.service.previewRemoval({ scope: 'all' })
  assert.deepEqual(plan.files.map(row => row.id), [selectable.id])
  assert.equal(plan.count, 1)
  assert.equal(plan.bytes, selectable.bytes)

  // Nothing above moved or rewrote the upload family.
  const after = await f.store.files(owner, { guard: ALLOW, assessReferences: true })
  assert.equal(after.length, 2)
  assert.equal(after.every(row => row.available), true)
}))

test('reference scans reuse parsed rows until the log identity changes', () => fixture(async f => {
  const owner = 'session-cache'
  const other = 'session-cache-other'
  const item = await f.upload('cached reference upload')
  await f.ledger(owner, [item])
  await f.writeLog(owner, [{ type: 'user/message', data: { content: [{ type: 'text', text: 'owner log without attachment rows' }] } }])
  const otherLog = await f.writeLog(other, [{ type: 'note', text: 'no references yet' }])

  const first = await f.store.files(owner, { guard: ALLOW, assessReferences: true })
  assert.equal(first[0].status, 'pending')
  const warmed = attachmentReferenceCacheStats()
  const second = await f.store.files(owner, { guard: ALLOW, assessReferences: true })
  assert.deepEqual(second, first)
  const reused = attachmentReferenceCacheStats()
  assert.equal(reused.misses, warmed.misses, 'an unchanged log must not be read again')
  assert.ok(reused.hits > warmed.hits, 'the repeated scan must come from cached rows')

  // Appending a reference must be noticed: identity changes, the log is re-read,
  // and the previously selectable upload becomes read-only.
  appendFileSync(otherLog, JSON.stringify({ type: 'user/message', data: { content: [item.ref] } }) + '\n')
  const referenced = await f.store.files(owner, { guard: ALLOW, assessReferences: true })
  assert.equal(referenced[0].status, 'referenced')
  assert.equal(referenced[0].readOnly, true)
  const afterAppend = attachmentReferenceCacheStats()
  assert.ok(afterAppend.misses > reused.misses)

  // Rewriting the log to unrelated bytes releases the cached reference again.
  await writeFile(otherLog, JSON.stringify({ type: 'note', text: 'reference withdrawn' }) + '\n', { mode: 0o600 })
  const released = await f.store.files(owner, { guard: ALLOW, assessReferences: true })
  assert.equal(released[0].status, 'pending')
  assert.equal(released[0].readOnly, false)
}))

test('a log changing while a scan is in flight keeps the result unverified and read-only', () => fixture(async f => {
  const owner = 'session-race'
  const item = await f.upload('racing reference upload')
  await f.ledger(owner, [item])
  await f.writeLog(owner, [{ type: 'user/message', data: { content: [{ type: 'text', text: 'owner log without attachment rows' }] } }])
  const churn = await f.writeLog('session-churn', [{ type: 'note', text: 'start' }])

  let writing = true
  const spin = () => {
    if (!writing) return
    appendFileSync(churn, JSON.stringify({ type: 'note', text: 'grow' }) + '\n')
    setImmediate(spin)
  }
  setImmediate(spin)
  let racing
  try { racing = await f.store.files(owner, { guard: ALLOW, assessReferences: true }) }
  finally { writing = false }
  assert.equal(racing[0].status, 'unverified')
  assert.ok(racing[0].reason)
  assert.equal(racing[0].readOnly, true)

  // Once the tree is quiet again the same row can be verified and offered.
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const settled = await f.store.files(owner, { guard: ALLOW, assessReferences: true })
    if (settled[0].status === 'pending') {
      assert.equal(settled[0].readOnly, false)
      return
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  assert.fail('a stable reference tree must verify after the writer stops')
}))
