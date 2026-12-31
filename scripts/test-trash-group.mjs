// Opt-in integration test against installed DSH components. All writes use a temporary home and workspace.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
const base = process.env.DSH_HOST_PACKAGES
assert.ok(base && isAbsolute(base), 'Set DSH_HOST_PACKAGES to the full path of the installed @deepseek-ai package directory')
const load = name => import(pathToFileURL(join(base, name, 'lib/index.js')))
const { Context } = await load('cordis')
const { default: Storage } = await load('dsh-storage')
const json = await load('dsh-storage-json')
const domain = await load('dsh-storage-domain')
const jsonl = await load('dsh-session-persistence-jsonl')
const { default: WorkspaceRegistry } = await load('dsh-workspace')
const { createSessionTrashService, backupRoot } = await import('../index.js')
const home = await mkdtemp(join(await realpath(tmpdir()), 'dsh-trash-real-host-'))
const cwd = await mkdtemp(join(await realpath(tmpdir()), 'dsh-trash-workspace-'))
const sessionsRoot = join(home, 'sessions')
const storagesRoot = join(home, 'storages')
const ctx = new Context()
const mounted = []
const plug = async (...args) => { const fiber = ctx.plugin(...args); mounted.push(fiber); await fiber.await() }
try {
  await plug(Storage)
  await plug(json, { root: storagesRoot })
  await plug(domain, { backend: 'json' })
  await plug(jsonl, jsonl.Config({ root: sessionsRoot }))
  await plug(WorkspaceRegistry)
  const persistence = ctx.get('sessionPersistence')
  const workspace = await ctx.get('workspaceRegistry').create(cwd, 'Temporary workspace')
  const bytes = Buffer.alloc(140, 41)
  const sha = createHash('sha256').update(bytes).digest('hex')
  const folder = join(home, 'attachments', 'v1', 'objects', sha.slice(0, 2))
  await mkdir(folder, { recursive: true })
  const upload = join(folder, sha)
  await writeFile(upload, bytes, { mode: 0o600 })
  const attachment = { attachmentId: 'sha256:' + sha, name: 'synthetic.png', bytes: bytes.length, mediaType: 'image/png', width: 64, height: 64 }
  const create = async (id, parentSession, origin, events = []) => {
    const writer = await persistence.create({ id, cwd, version: 4, createdAt: Date.now(), isSeeded: false,
      delegationDepth: origin === 'subagent' ? 1 : 0, ...(parentSession && { parentSession }), ...(origin && { origin }) })
    await writer.append([{ seq: 0, time: Date.now(), type: 'session/title',
      data: { title: 'Title ' + id, messageSeqs: [], source: { kind: 'user' } } }])
    if (['root', 'child', 'external', 'reader'].includes(id)) {
      await writer.append([{ seq: 1, time: Date.now(), type: 'user/message', data: { content: [{ type: 'image', attachment }] } }])
    }
    if (events.length) await writer.append(events.map((event, i) => ({ seq: i + 1, time: Date.now(), ...event })))
    await writer.flush()
    await writer.close()
    if (!['subagent', 'side'].includes(origin)) await workspace.attachSession(id)
  }
  await create('root')
  await create('child', 'root', 'subagent')
  await create('side', 'child', 'side')
  await create('fork', 'root')
  await create('rewind', 'root', 'rewind')
  const order = [...workspace.sessionIds]
  // Only the synthetic object in this isolated home can pass the upload admission check.
  const trash = createSessionTrashService(ctx, { home, sessionsRoot, storagesRoot, backupRoot: backupRoot(home),
    attachmentGuard: () => ({ blocked: entry => entry.sha256 !== sha }) })
  const request = { sessionIds: ['root'] }
  const group = await trash.group(request)
  assert.deepEqual(group.sessionIds, ['child', 'root', 'side'])
  assert.equal(group.children[0].title, 'Title child')
  assert.equal(group.children[1].parentSessionId, 'child')
  assert.deepEqual((await trash.group({ sessionIds: ['child', 'root'] })).sessionIds, group.sessionIds)
  await assert.rejects(trash.preview(request), { code: 'session-backup/trash-list-changed' })
  const stale = await trash.preview({ ...request, groupVersion: group.version })
  await create('late', 'root', 'side')
  await assert.rejects(trash.execute(stale.token, [], undefined, group.version), { code: 'session-backup/trash-list-changed' })
  assert.equal((await trash.list()).entries.length, 0)
  const { version, sessionIds } = await trash.group(request)
  assert.deepEqual(sessionIds, ['child', 'late', 'root', 'side'])
  const inventory = await trash.files(request)
  assert.equal(inventory.files.length, 1)
  assert.equal(inventory.groupVersion, version)
  const preview = () => trash.preview({ ...request, groupVersion: version, deletionScope: 'attachments' })
  await assert.rejects(trash.execute((await preview()).token), { code: 'session-backup/trash-list-changed' })
  const receipt = await trash.execute((await preview()).token, [], undefined, version)
  assert.deepEqual(receipt.warnings, [])
  assert.deepEqual(receipt.sessionIds, sessionIds)
  assert.deepEqual(workspace.sessionIds, order.filter(id => id !== 'root'))
  assert.deepEqual((await persistence.list()).map(row => row.header.id).sort(), ['fork', 'rewind'])
  assert.equal((await trash.list()).entries.length, 1)
  await assert.rejects(readFile(upload), { code: 'ENOENT' })
  await trash.restore(receipt.trash.id)
  assert.deepEqual(workspace.sessionIds, order)
  assert.equal((await trash.group(request)).version, version)
  for (const id of sessionIds) assert.equal((await persistence.stat(id)).header.id, id)
  assert.equal((await trash.list()).entries.length, 0)
  assert.deepEqual(await readFile(upload), bytes)
  const beforeReader = await preview()
  await create('external', 'root', 'rewind')
  const shared = error => error.code === 'session-backup/trash-shared'
    && error.details.conflicts.length === 1 && error.details.conflicts[0].sessionId === 'external'
  await assert.rejects(trash.execute(beforeReader.token, [], undefined, version), shared)
  await assert.rejects(preview(), shared)
  assert.deepEqual(await readFile(upload), bytes)
  for (const id of sessionIds) assert.equal((await persistence.stat(id)).header.id, id)
  assert.equal(group.supportsSharedReview, true)
  const review = () => trash.preview({ ...request, groupVersion: version, deletionScope: 'attachments', reviewShared: true })
  const confirm = (plan, approval) => trash.execute(plan.token, [], undefined, version, approval)
  const unapproved = await review()
  assert.equal(unapproved.confirmShared.conflicts[0].sessionId, 'external')
  await assert.rejects(confirm(unapproved), { code: 'session-backup/trash-list-changed' })
  await assert.rejects(confirm(unapproved, unapproved.confirmShared.version), /already used/)
  await assert.rejects(confirm(await review(), 'wrong'), { code: 'session-backup/trash-list-changed' })
  const old = await review()
  await create('reader', 'external', 'subagent')
  await assert.rejects(confirm(old, old.confirmShared.version), { code: 'session-backup/trash-list-changed' })
  assert.equal((await trash.list()).entries.length, 0)
  assert.deepEqual(await readFile(upload), bytes)
  const approved = await review()
  const child = approved.confirmShared.conflicts.find(row => row.sessionId === 'reader')
  assert.equal(child.origin, 'subagent')
  assert.equal(child.parentSessionId, 'external')
  const moved = await confirm(approved, approved.confirmShared.version)
  assert.deepEqual(moved.sessionIds, sessionIds)
  for (const id of ['external', 'reader']) assert.equal((await persistence.stat(id)).header.id, id)
  await assert.rejects(readFile(upload), { code: 'ENOENT' })
  await trash.restore(moved.trash.id)
  assert.deepEqual(await readFile(upload), bytes)
  const reverse = { sessionIds: ['external'], deletionScope: 'attachments', reviewShared: true }
  const otherGroup = await trash.group(reverse)
  const other = await trash.preview({ ...reverse, groupVersion: otherGroup.version })
  const otherMoved = await trash.execute(other.token, [], undefined, otherGroup.version, other.confirmShared.version)
  assert.deepEqual(otherMoved.sessionIds, ['external', 'reader'])
  for (const id of sessionIds) assert.equal((await persistence.stat(id)).header.id, id)
  await assert.rejects(readFile(upload), { code: 'ENOENT' })
  await trash.restore(otherMoved.trash.id)
  assert.deepEqual(await readFile(upload), bytes)
  console.log('Group membership, stale confirmations, shared uploads in both directions and restoration passed')

  // A known create followed by a multi-hunk edit requires explicit review of
  // the live bytes. Absent files from the same group still require loss approval.
  const [page, script, absentA, absentB] = ['page.html', 'check.cjs', 'a.cjs', 'b.cjs'].map(name => join(cwd, name))
  const history = path => {
    const tool = (name, args, meta) => {
      const callId = name + '-' + path
      return [
        { type: 'tool/call', data: { name, callId, arguments: JSON.stringify({ file_path: path, ...args }) } },
        { type: 'tool/result', data: { message: { id: 'result-' + callId, content: [], role: 'tool', toolCallId: callId, source: { kind: 'tool', callId }, isError: false }, meta: { path, ...meta } } },
      ]
    }
    return [...tool('write', { content: 'a-b' }, { operation: 'create' }),
      ...tool('edit', { old_string: 'a-b', new_string: 'c-d' }, { diffs: [
        { path, oldText: 'a', newText: 'c' }, { path, oldText: 'b', newText: 'd' },
      ] })]
  }
  await create('page', undefined, undefined, history(page))
  await create('render', 'page', 'subagent', [script, absentA, absentB].flatMap(history))
  await create('math', 'page', 'subagent')
  await writeFile(page, 'c-d')
  await writeFile(script, 'current script')
  const roots = { sessionIds: ['page'] }
  const list = await trash.files(roots)
  const { lossReview, groupVersion } = list
  assert.deepEqual(lossReview.files.filter(row => row.history === 'unavailable').map(row => row.path), [absentA, absentB])
  const existing = lossReview.files.filter(row => row.selectId)
  assert.deepEqual(existing.map(row => row.path), [page, script])
  assert.ok(existing.every(row => row.reason === 'edit-sequence'))
  const selected = [existing[0].selectId]
  const body = { ...roots, groupVersion, versions: list.versions, deletionScope: 'generated', generatedIds: selected,
    reviewVersion: lossReview.version, acknowledgedMissingVersion: lossReview.version }
  await assert.rejects(trash.preview({ ...roots, groupVersion }), { code: 'session-backup/trash-coverage' })
  const move = async (chosen, loss) => trash.execute((await trash.preview(body)).token, chosen, loss, groupVersion)
  await assert.rejects(move([], lossReview.version), /modified files/)
  await assert.rejects(move(selected), /missing files/)
  const done = await move(selected, lossReview.version)
  await assert.rejects(readFile(page), { code: 'ENOENT' })
  assert.equal(await readFile(script, 'utf8'), 'current script')
  await writeFile(script, 'later work')
  await trash.restore(done.trash.id)
  assert.equal(await readFile(page, 'utf8'), 'c-d')
  assert.equal(await readFile(script, 'utf8'), 'later work')
  await assert.rejects(readFile(absentA), { code: 'ENOENT' })
  await assert.rejects(trash.preview(body), { code: 'session-backup/trash-list-changed' })
  console.log('Mixed edit reviews, missing files, partial selection, current bytes and stale approval passed')
} finally {
  for (const component of mounted.reverse()) await component.dispose()
  for (const dir of [home, cwd]) await rm(dir, { recursive: true, force: true })
}
