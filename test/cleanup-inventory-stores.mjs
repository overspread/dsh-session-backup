/** Read-only inventory regressions. All filesystem effects stay in an independent private fixture. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import fsPromises, { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, symlink, unlink, writeFile, rename, link } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SessionArtifactStore } from '../artifacts.js'
import { AttachmentCleanupStore } from '../attachments.js'

const PREFIX = 'dsh-cleanup-inventory-stores-'
const sha256 = value => createHash('sha256').update(value).digest('hex')
const exists = path => lstat(path).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error })
const artifactLedger = (home, id) => join(home, 'session-artifacts', 'registry', `${id}.json`)
const attachmentLedger = (home, id) => join(home, 'attachment-cleanup', 'registry', `${id}.json`)
const itemId = item => `${item.kind}:${item.digest}`

async function fixture(run) {
  const parent = await realpath(tmpdir())
  const root = await mkdtemp(join(parent, PREFIX))
  const initial = await lstat(root, { bigint: true })
  const verifyRoot = async () => {
    const target = resolve(root)
    assert.equal(target, await realpath(root))
    assert.equal(dirname(target), parent)
    assert.ok(basename(target).startsWith(PREFIX))
    const current = await lstat(target, { bigint: true })
    assert.equal(current.isSymbolicLink(), false)
    assert.equal(current.dev, initial.dev)
    assert.equal(current.ino, initial.ino)
    assert.equal(current.mode & 0o077n, 0n)
    return target
  }
  const owned = async path => {
    await verifyRoot()
    const target = resolve(path)
    const rel = relative(root, target)
    assert.ok(rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel), `fixture-only mutation: ${target}`)
    let parentPath = dirname(target)
    while (!(await exists(parentPath))) parentPath = dirname(parentPath)
    assert.equal(await realpath(parentPath), parentPath, 'mutation does not follow a redirected ancestor')
    return target
  }
  const makeDirectory = async path => mkdir(await owned(path), { recursive: true, mode: 0o700 })
  const write = async (path, value) => writeFile(await owned(path), value, { mode: 0o600 })
  const remove = async path => unlink(await owned(path))
  const move = async (from, to) => {
    const source = await owned(from)
    const target = await owned(to)
    await rename(source, target)
  }
  const hardlink = async (from, to) => link(await owned(from), await owned(to))
  const symbolic = async (from, to) => symlink(await owned(from), await owned(to))
  const home = join(root, 'home')
  await makeDirectory(home)
  const artifacts = new SessionArtifactStore(home)
  const attachments = new AttachmentCleanupStore(home)
  const upload = async (data, kind = 'image', names = ['original.txt']) => {
    const digest = sha256(data)
    const base = join(home, 'attachments', 'v1')
    const path = join(base, kind === 'image' ? 'objects' : 'file-objects', digest.slice(0, 2), digest)
    await makeDirectory(dirname(path))
    await write(path, data)
    const aliases = []
    if (kind === 'file') {
      const directory = join(base, 'files', digest.slice(0, 2), digest)
      await makeDirectory(directory)
      for (const name of names) {
        const alias = join(directory, name)
        await hardlink(path, alias)
        aliases.push(alias)
      }
    }
    const ref = {
      attachmentId: `sha256:${digest}`, bytes: Buffer.byteLength(data),
      ...(kind === 'image' ? { mediaType: 'image/png', width: 1, height: 1 } : { mediaType: 'text/plain', name: names[0] }),
    }
    return { path, aliases, digest, kind, ref, data, bytes: Buffer.byteLength(data) }
  }
  const log = async (directory, refs) => {
    await makeDirectory(directory)
    const path = join(directory, 'session.v4.jsonl')
    await write(path, JSON.stringify({ historical: { request: { content: refs } } }) + '\n')
    return path
  }
  const capture = async (id, items) => {
    // Capture uses its existing explicit source; it is outside both reference roots.
    const source = join(home, 'capture-fixtures', id)
    await log(source, items.map(item => item.ref))
    await attachments.capture(id, source)
    return attachmentLedger(home, id)
  }
  const snapshot = async () => {
    const result = []
    const visit = async path => {
      const info = await lstat(path, { bigint: true })
      const metadata = ['dev', 'ino', 'size', 'mode', 'nlink', 'mtimeNs', 'ctimeNs'].map(key => String(info[key]))
      const row = { path: relative(root, path), metadata }
      if (info.isSymbolicLink()) row.link = await readlink(path)
      else if (info.isFile()) row.sha256 = sha256(await readFile(path))
      result.push(row)
      if (info.isDirectory() && !info.isSymbolicLink()) {
        for (const name of (await readdir(path)).sort()) await visit(join(path, name))
      }
    }
    await visit(root)
    return result
  }
  try {
    await run({ root, home, artifacts, attachments, owned, makeDirectory, write, remove, move, hardlink, symbolic, upload, log, capture, snapshot })
  } finally {
    // Revalidate the exact mkdtemp path and inode before any recursive removal.
    await rm(await verifyRoot(), { recursive: true, force: true })
  }
}

async function traceReads(run) {
  const originals = Object.fromEntries(['open', 'lstat', 'readdir'].map(key => [key, fsPromises[key]]))
  const calls = { open: [], lstat: [], readdir: [] }
  for (const key of Object.keys(originals)) {
    fsPromises[key] = async (path, ...args) => {
      calls[key].push(String(path))
      return await originals[key](path, ...args)
    }
  }
  syncBuiltinESMExports()
  try { return await run(calls) }
  finally {
    for (const key of Object.keys(originals)) fsPromises[key] = originals[key]
    syncBuiltinESMExports()
  }
}

function assertIssue(issue, id) {
  assert.equal(issue.sessionId, id)
  assert.equal(typeof issue.code, 'string')
  assert.ok(typeof issue.reason === 'string' && issue.reason.length > 0)
}

function assertItem(item, expected) {
  assert.deepEqual(Object.keys(item).sort(), [...Object.keys(expected), ...(item.reason === undefined ? [] : ['reason'])].sort())
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(item[key], value, key)
}

test('absent inventories and files stay absent, and validate read options', () => fixture(async f => {
  const before = await f.snapshot()
  for (const store of [f.artifacts, f.attachments]) {
    assert.deepEqual(await store.inventory(), [])
    assert.deepEqual(await store.files('absent'), [])
    await assert.rejects(store.files('../escape'))
    await assert.rejects(store.files('absent', { id: 2 }))
    await assert.rejects(store.inventory({ onError: true }))
  }
  await assert.rejects(f.attachments.files('absent', { assessReferences: 'yes' }))
  assert.deepEqual(await f.snapshot(), before)
  const missingHome = join(f.root, 'missing-home')
  for (const store of [new SessionArtifactStore(missingHome), new AttachmentCleanupStore(missingHome)]) {
    assert.deepEqual(await store.inventory(), [])
    assert.deepEqual(await store.files('absent'), [])
  }
  assert.equal(await exists(missingHome), false)
}))

test('artifact totals include all registered sessions and read-only files preserve checksums and names', () => fixture(async f => {
  const one = await f.artifacts.save('session-a', '截屏 one.png', Buffer.from([0, 255, 1, 128]))
  const two = await f.artifacts.save('session-a', 'empty.bin', '')
  const pending = await f.artifacts.save('session-b', 'pending.txt', 'pending')
  await f.artifacts.markPending('session-b')
  await f.write(join(dirname(one.path), 'unregistered.txt'), 'not registered')
  await f.write(join(f.home, 'workspace.txt'), 'user file')
  const before = await f.snapshot()
  await traceReads(async calls => {
    assert.deepEqual(await f.artifacts.inventory(), [
      { sessionId: 'session-a', pending: false, count: 2, bytes: 4 },
      { sessionId: 'session-b', pending: true, count: 1, bytes: 7 },
    ])
    assert.ok(calls.open.every(path => path.startsWith(join(f.home, 'session-artifacts', 'registry') + sep)))
    assert.deepEqual(calls.readdir, [join(f.home, 'session-artifacts', 'registry')])
  })
  const listed = await f.artifacts.files('session-a')
  assert.equal(listed.length, 2)
  assertItem(listed[0], { id: one.id, name: '截屏 one.png', kind: 'artifact', bytes: 4, sha256: sha256(Buffer.from([0, 255, 1, 128])), paths: [one.path], available: true, status: 'registered' })
  assert.equal(listed[1].id, two.id)
  assert.equal(listed[1].bytes, 0)
  assert.equal(listed[1].sha256, sha256(''))
  assert.equal((await f.artifacts.files('session-b'))[0].status, 'pending')
  assert.equal((await f.artifacts.files('session-b'))[0].id, pending.id)
  assert.deepEqual(await f.snapshot(), before, 'listing does not rewrite, delete, move, or re-permission any file')
}))

test('artifact missing, replaced, changed, hardlinked and symlinked entries stay individually visible', () => fixture(async f => {
  const good = await f.artifacts.save('session-a', 'good', 'good')
  const absent = await f.artifacts.save('session-a', 'missing', 'missing')
  const replaced = await f.artifacts.save('session-a', 'replaced', 'same')
  const changed = await f.artifacts.save('session-a', 'changed', 'aaaa')
  const linked = await f.artifacts.save('session-a', 'hardlink', 'linked')
  const symbolic = await f.artifacts.save('session-a', 'symbolic', 'symbolic')
  await f.remove(absent.path)
  const replacement = join(f.home, 'replacement')
  await f.write(replacement, 'same')
  await f.move(replacement, replaced.path)
  await f.write(changed.path, 'bbbb')
  await f.hardlink(linked.path, join(f.home, 'extra-hardlink'))
  const target = join(f.home, 'foreign-symbolic-target')
  await f.write(target, 'symbolic')
  await f.remove(symbolic.path)
  await f.symbolic(target, symbolic.path)
  const before = await f.snapshot()
  await traceReads(async calls => {
    const rows = new Map((await f.artifacts.files('session-a')).map(item => [item.id, item]))
    assert.equal(rows.size, 6)
    assert.equal(rows.get(good.id).available, true)
    assert.equal(rows.get(absent.id).status, 'missing')
    for (const entry of [absent, replaced, changed, linked, symbolic]) {
      const item = rows.get(entry.id)
      assert.equal(item.available, false)
      assert.deepEqual(item.paths, [entry.path])
      assert.ok(item.reason)
      if (entry !== absent) assert.equal(item.status, 'unsafe')
    }
    assert.equal(calls.open.includes(symbolic.path), false, 'symlink rejected before open')
    assert.equal(calls.open.includes(target), false, 'foreign target never read')
  })
  assert.deepEqual(await f.snapshot(), before)
}))

test('artifact content is fully hashed even when ledger metadata matches changed bytes', () => fixture(async f => {
  const item = await f.artifacts.save('session-a', 'tampered', 'aaaa')
  await f.write(item.path, 'bbbb')
  const path = artifactLedger(f.home, 'session-a')
  const ledger = JSON.parse(await readFile(path, 'utf8'))
  const stat = await lstat(item.path, { bigint: true })
  for (const key of Object.keys(ledger.entries[0].stat)) ledger.entries[0].stat[key] = String(stat[key])
  await f.write(path, JSON.stringify(ledger))
  const before = await f.snapshot()
  const result = (await f.artifacts.files('session-a'))[0]
  assert.equal(result.status, 'unsafe')
  assert.match(result.reason, /content changed/)
  assert.deepEqual(await f.snapshot(), before)
}))

test('artifact inventory survives an absent or symlinked objects tree and files report its entries', () => fixture(async f => {
  const item = await f.artifacts.save('session-a', 'owned', 'owned')
  const objects = join(f.home, 'session-artifacts', 'objects')
  const held = join(f.home, 'held-objects')
  await f.move(objects, held)
  assert.deepEqual(await f.artifacts.inventory(), [{ sessionId: 'session-a', pending: false, count: 1, bytes: 5 }])
  assert.equal((await f.artifacts.files('session-a'))[0].status, 'missing')
  await f.symbolic(held, objects)
  const before = await f.snapshot()
  await traceReads(async calls => {
    assert.equal((await f.artifacts.inventory())[0].count, 1)
    const row = (await f.artifacts.files('session-a'))[0]
    assert.equal(row.status, 'unsafe')
    assert.equal(row.available, false)
    assert.deepEqual(row.paths, [item.path])
    assert.equal(calls.open.some(path => path.startsWith(objects + sep) || path.startsWith(held + sep)), false)
  })
  assert.deepEqual(await f.snapshot(), before)
}))

test('artifact id filter runs before any unrelated object checks or hashes', () => fixture(async f => {
  const one = await f.artifacts.save('session-a', 'one', 'one')
  const two = await f.artifacts.save('session-a', 'two', 'two')
  await traceReads(async calls => {
    assert.deepEqual((await f.artifacts.files('session-a', { id: one.id })).map(item => item.id), [one.id])
    assert.equal(calls.open.includes(one.path), true)
    assert.equal(calls.open.includes(two.path), false)
    assert.equal(calls.lstat.includes(two.path), false)
  })
  assert.deepEqual(await f.artifacts.files('session-a', { id: 'unknown' }), [])
}))

for (const source of ['artifacts', 'attachments']) {
  test(`${source} inventory isolates malformed, unsafe-schema and symlink ledgers without mutations`, () => fixture(async f => {
    const store = f[source]
    const pathOf = source === 'artifacts' ? artifactLedger : attachmentLedger
    const make = async id => {
      if (source === 'artifacts') return await store.save(id, 'owned', 'owned')
      const item = await f.upload(id)
      await f.capture(id, [item])
      return item
    }
    for (const id of ['a-broken', 'b-schema', 'b-type', 'c-linked', 'd-healthy']) await make(id)
    await f.write(pathOf(f.home, 'a-broken'), '{broken-json')
    const schema = JSON.parse(await readFile(pathOf(f.home, 'b-schema'), 'utf8'))
    if (source === 'artifacts') schema.entries[0].name = '../../escape'
    else schema.entries[0].sha256 = '../../escape'
    await f.write(pathOf(f.home, 'b-schema'), JSON.stringify(schema))
    const typed = JSON.parse(await readFile(pathOf(f.home, 'b-type'), 'utf8'))
    typed.entries[0].sha256 = [typed.entries[0].sha256]
    await f.write(pathOf(f.home, 'b-type'), JSON.stringify(typed))
    const foreign = join(f.home, `${source}-foreign-ledger`)
    await f.move(pathOf(f.home, 'c-linked'), foreign)
    await f.symbolic(foreign, pathOf(f.home, 'c-linked'))
    const before = await f.snapshot()
    const errors = []
    await traceReads(async calls => {
      const result = await store.inventory({ onError: error => errors.push(error) })
      assert.deepEqual(result, [{ sessionId: 'd-healthy', pending: source === 'attachments', count: 1, bytes: source === 'artifacts' ? 5 : 9 }])
      assert.equal(calls.open.includes(foreign), false)
      assert.equal(calls.open.includes(pathOf(f.home, 'c-linked')), false)
    })
    assert.deepEqual(errors.map(error => error.sessionId), ['a-broken', 'b-schema', 'b-type', 'c-linked'])
    for (const issue of errors) assertIssue(issue, issue.sessionId)
    await assert.rejects(store.inventory(), 'without onError corruption must not silently disappear')
    for (const id of ['a-broken', 'b-schema', 'b-type', 'c-linked']) await assert.rejects(store.files(id))
    assert.equal((await store.files('d-healthy'))[0].available, true)
    assert.deepEqual(await f.snapshot(), before)
  }))
}

test('healthy zero-entry ledgers remain visible without rewriting crash intents', () => fixture(async f => {
  await f.artifacts.save('empty', 'owned', 'owned')
  await f.artifacts.markPending('empty')
  const item = await f.upload('owned')
  await f.capture('empty', [item])
  for (const path of [artifactLedger(f.home, 'empty'), attachmentLedger(f.home, 'empty')]) {
    const ledger = JSON.parse(await readFile(path, 'utf8'))
    ledger.entries = []
    await f.write(path, JSON.stringify(ledger))
  }
  const before = await f.snapshot()
  for (const store of [f.artifacts, f.attachments]) {
    assert.deepEqual(await store.inventory(), [{ sessionId: 'empty', pending: true, count: 0, bytes: 0 }])
    assert.deepEqual(await store.files('empty'), [])
  }
  assert.deepEqual(await f.snapshot(), before)
}))

test('upload inventory uses candidates only and complete file aliases count as one logical item', () => fixture(async f => {
  const image = await f.upload('queued image')
  const file = await f.upload('queued file', 'file', ['first.txt', 'second name.txt', '第三份.txt'])
  const orphan = await f.upload('unregistered orphan')
  await f.capture('session-a', [image, file])
  await f.log(join(f.home, 'sessions', 'unrelated', 'not-queued'), [orphan.ref])
  const cache = join(f.home, 'attachments', 'v1', 'cache', 'preview.png')
  await f.makeDirectory(dirname(cache))
  await f.write(cache, 'cache must not become a candidate')
  const before = await f.snapshot()
  await traceReads(async calls => {
    assert.deepEqual(await f.attachments.inventory(), [{ sessionId: 'session-a', pending: true, count: 2, bytes: image.bytes + file.bytes }])
    assert.ok(calls.open.every(path => path.startsWith(join(f.home, 'attachment-cleanup', 'registry') + sep)))
    assert.deepEqual(calls.readdir, [join(f.home, 'attachment-cleanup', 'registry')])
  })
  const rows = new Map((await f.attachments.files('session-a')).map(item => [item.id, item]))
  assert.equal(rows.size, 2)
  for (const item of [image, file]) {
    assertItem(rows.get(itemId(item)), {
      id: itemId(item), name: '', kind: item.kind, bytes: item.bytes, sha256: item.digest,
      paths: item.kind === 'file' ? [item.path, ...item.aliases.slice().sort()] : [item.path], available: true, status: 'pending',
    })
  }
  assert.equal(rows.has(itemId(orphan)), false)
  assert.deepEqual(await f.snapshot(), before)
}))

test('upload alias-only families remain available and entirely missing objects retain canonical strings', () => fixture(async f => {
  const aliases = await f.upload('alias-only', 'file', ['one.txt', 'two.txt'])
  const absent = await f.upload('missing image')
  await f.capture('session-a', [aliases, absent])
  await f.remove(aliases.path)
  await f.remove(absent.path)
  const before = await f.snapshot()
  const rows = new Map((await f.attachments.files('session-a')).map(item => [item.id, item]))
  assert.equal(rows.get(itemId(aliases)).available, true)
  assert.deepEqual(rows.get(itemId(aliases)).paths, aliases.aliases)
  assert.equal(rows.get(itemId(absent)).status, 'missing')
  assert.equal(rows.get(itemId(absent)).available, false)
  assert.deepEqual(rows.get(itemId(absent)).paths, [absent.path])
  assert.deepEqual(await f.snapshot(), before)
}))

test('upload fingerprints are stable metadata-only versions and share one reference inventory', () => fixture(async f => {
  const one = await f.upload('fingerprint image')
  const two = await f.upload('fingerprint file', 'file', ['one.txt', 'two.txt'])
  await f.capture('session-a', [one, two])
  await f.capture('session-b', [one])
  const live = await f.log(join(f.home, 'sessions', 'workspace', 'live'), [one.ref])
  const backup = await f.log(join(f.home, 'backups', 'sessions', 'held', 'snapshot'), [two.ref])
  const guard = { early: true, webAvailable: true, active: 0, reason: '', blocked: () => false }
  const before = await f.snapshot()
  f.attachments.files = async () => { throw new Error('fingerprint must never load files') }
  await traceReads(async calls => {
    const rows = await f.attachments.inventory({ includeFingerprint: true, guard })
    assert.equal(rows.length, 2)
    for (const row of rows) assert.match(row.fingerprint, /^[a-f0-9]{64}$/)
    for (const path of [join(f.home, 'sessions'), join(f.home, 'backups', 'sessions')]) {
      assert.equal(calls.readdir.filter(value => value === path).length, 1, 'reference roots are inventoried once for every session')
    }
    assert.ok(calls.open.every(path => path.startsWith(join(f.home, 'attachment-cleanup', 'registry') + sep)))
    for (const path of [one.path, two.path, ...two.aliases, live, backup]) assert.equal(calls.open.includes(path), false)
    for (const row of rows) assert.equal(await f.attachments.fingerprint(row.sessionId, { guard }), row.fingerprint)
    assert.deepEqual(await f.attachments.inventory({ includeFingerprint: true, guard }), rows)
  })
  assert.equal(await f.attachments.fingerprint('absent', { guard }), null)
  await assert.rejects(f.attachments.inventory({ includeFingerprint: 'yes' }))
  await assert.rejects(f.attachments.fingerprint('../escape'))
  assert.deepEqual(await f.snapshot(), before)
}))

test('upload fingerprints detect same-size object rewrites and alias-family changes', () => fixture(async f => {
  const file = await f.upload('aaaa', 'file', ['one.txt'])
  await f.capture('session-a', [file])
  const original = await f.attachments.fingerprint('session-a')
  assert.match(original, /^[a-f0-9]{64}$/)
  await f.write(file.path, 'bbbb')
  const rewritten = await f.attachments.fingerprint('session-a')
  assert.match(rewritten, /^[a-f0-9]{64}$/)
  assert.notEqual(rewritten, original)
  assert.equal((await f.attachments.inventory())[0].bytes, 4)
  const alias = join(dirname(file.aliases[0]), 'two.txt')
  await f.hardlink(file.path, alias)
  const additionalAlias = await f.attachments.fingerprint('session-a')
  assert.notEqual(additionalAlias, rewritten)
  await f.move(alias, join(dirname(alias), 'renamed.txt'))
  const renamedAlias = await f.attachments.fingerprint('session-a')
  assert.notEqual(renamedAlias, additionalAlias)
  await f.hardlink(file.path, join(f.root, 'outside-family-link'))
  assert.notEqual(await f.attachments.fingerprint('session-a'), renamedAlias, 'nlink changes invalidate the version even outside the family')
}))

test('upload fingerprints observe reference metadata and guard changes without reading log contents', () => fixture(async f => {
  const image = await f.upload('guard image')
  await f.capture('session-a', [image])
  let blocked = false
  const guard = { early: true, webAvailable: true, active: 0, reason: '', blocked: () => blocked }
  const version = () => f.attachments.fingerprint('session-a', { guard })
  let previous = await version()
  const changed = async message => {
    const next = await version()
    assert.match(next, /^[a-f0-9]{64}$/)
    assert.notEqual(next, previous, message)
    previous = next
  }
  const log = await f.log(join(f.home, 'sessions', 'workspace', 'live'), [image.ref])
  await changed('a new stored reference changes the version')
  const bytes = await readFile(log, 'utf8')
  await f.write(log, bytes.replace('historical', 'HISTORICAL'))
  await changed('same-size reference-log rewrites change the version')
  await f.remove(log)
  await changed('removing a reference log changes the version')
  const backup = await f.log(join(f.home, 'backups', 'sessions', 'held', 'snapshot'), [image.ref])
  await changed('backup references change the version')
  // Metadata collection deliberately does not parse the file; details retain that responsibility.
  await f.write(backup, '{unreadable-json\n')
  await traceReads(async calls => {
    await changed('a changed log invalidates the display without parsing its bytes')
    assert.equal(calls.open.includes(backup), false)
  })
  for (const [key, value] of [['active', 1], ['early', false], ['webAvailable', false], ['reason', 'late observer']]) {
    guard[key] = value
    await changed(`guard ${key} changes the version`)
  }
  blocked = true
  await changed('per-object blocked state changes the version')
}))

test('upload fingerprints fail closed on unsafe or unstable metadata without hiding inventory rows', () => fixture(async f => {
  const image = await f.upload('safe image')
  await f.capture('session-a', [image])
  const foreign = join(f.root, 'foreign-image')
  await f.write(foreign, image.data)
  await f.remove(image.path)
  await f.symbolic(foreign, image.path)
  await traceReads(async calls => {
    assert.equal(await f.attachments.fingerprint('session-a'), null)
    const rows = await f.attachments.inventory({ includeFingerprint: true })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].count, 1)
    assert.equal(rows[0].fingerprint, null)
    assert.equal(calls.open.includes(image.path), false)
    assert.equal(calls.open.includes(foreign), false)
  })
  assert.equal((await f.attachments.files('session-a'))[0].status, 'unsafe')
  await f.remove(image.path)
  const guard = { blocked: () => { throw new Error('unknown guard state') } }
  assert.equal(await f.attachments.fingerprint('session-a', { guard }), null)
  let calls = 0
  const unstable = { blocked: () => ++calls % 2 === 0 }
  assert.equal(await f.attachments.fingerprint('session-a', { guard: unstable }), null)
  const sessions = join(f.home, 'sessions')
  const outside = join(f.root, 'foreign-sessions')
  await f.makeDirectory(outside)
  await f.symbolic(outside, sessions)
  assert.equal(await f.attachments.fingerprint('session-a'), null)
  assert.equal((await f.attachments.inventory({ includeFingerprint: true }))[0].fingerprint, null)
}))

test('upload unsafe paths never follow symlinks and retain every independently safe alias', () => fixture(async f => {
  const file = await f.upload('file with unsafe alias', 'file', ['a.txt', 'b.txt', 'c.txt'])
  const image = await f.upload('unsafe image')
  await f.capture('session-a', [file, image])
  const foreignFile = join(f.root, 'foreign-file')
  const foreignImage = join(f.root, 'foreign-image')
  await f.write(foreignFile, file.data)
  await f.write(foreignImage, image.data)
  await f.remove(file.aliases[1])
  await f.symbolic(foreignFile, file.aliases[1])
  await f.remove(image.path)
  await f.symbolic(foreignImage, image.path)
  const before = await f.snapshot()
  await traceReads(async calls => {
    const rows = new Map((await f.attachments.files('session-a')).map(item => [item.id, item]))
    for (const item of rows.values()) { assert.equal(item.status, 'unsafe'); assert.equal(item.available, false) }
    assert.deepEqual(rows.get(itemId(file)).paths, [file.path, file.aliases[0], file.aliases[2]])
    assert.deepEqual(rows.get(itemId(image)).paths, [image.path], 'unsafe canonical is display-only when no verified path exists')
    for (const path of [file.aliases[1], image.path, foreignFile, foreignImage]) assert.equal(calls.open.includes(path), false)
  })
  assert.deepEqual(await f.snapshot(), before)
}))

test('upload directory symlinks, changed bytes and outside-family hardlinks are unsafe per candidate', () => fixture(async f => {
  const linkedDirectory = await f.upload('directory redirect')
  const changed = await f.upload('aaaa')
  const linked = await f.upload('outside link', 'file', ['one.txt', 'two.txt'])
  const good = await f.upload('good image')
  await f.capture('session-a', [linkedDirectory, changed, linked, good])
  const base = dirname(linkedDirectory.path)
  const held = join(f.root, 'held-upload-directory')
  await f.move(base, held)
  await f.symbolic(held, base)
  await f.write(changed.path, 'bbbb')
  await f.hardlink(linked.path, join(f.root, 'outside-family-hardlink'))
  const before = await f.snapshot()
  await traceReads(async calls => {
    const rows = new Map((await f.attachments.files('session-a')).map(item => [item.id, item]))
    assert.equal(rows.get(itemId(good)).available, true)
    for (const item of [linkedDirectory, changed, linked]) {
      assert.equal(rows.get(itemId(item)).status, 'unsafe')
      assert.equal(rows.get(itemId(item)).available, false)
    }
    assert.match(rows.get(itemId(changed)).reason, /content/)
    assert.equal(calls.open.some(path => path.startsWith(base + sep) || path.startsWith(held + sep)), false)
  })
  assert.deepEqual(await f.snapshot(), before)
}))

test('upload id filtering skips other object families, alias directories and reference scans', () => fixture(async f => {
  const one = await f.upload('selected image')
  const two = await f.upload('unselected file', 'file', ['one.txt', 'two.txt'])
  await f.capture('session-a', [one, two])
  const log = await f.log(join(f.home, 'sessions', 'workspace', 'session-other'), [one.ref])
  await traceReads(async calls => {
    const result = await f.attachments.files('session-a', { id: itemId(one) })
    assert.deepEqual(result.map(item => item.id), [itemId(one)])
    assert.equal(result[0].status, 'pending')
    for (const path of [two.path, ...two.aliases, log]) assert.equal(calls.open.includes(path), false)
    assert.equal(calls.readdir.includes(dirname(two.aliases[0])), false)
    assert.equal(calls.lstat.includes(two.path), false)
  })
  assert.deepEqual(await f.attachments.files('session-a', { id: 'unknown' }), [])
}))

test('read-only upload reference assessment scans each root once and reports observed protections', () => fixture(async f => {
  const referenced = await f.upload('referenced')
  const pinned = await f.upload('pinned', 'file')
  const ready = await f.upload('ready')
  await f.capture('session-a', [referenced, pinned, ready])
  const liveLog = await f.log(join(f.home, 'sessions', 'workspace', 'session-live'), [referenced.ref])
  const backupLog = await f.log(join(f.home, 'backups', 'sessions', 'session-backup', 'snapshot'), [referenced.ref])
  const before = await f.snapshot()
  await traceReads(async calls => {
    const guard = { early: true, reason: '', blocked: item => item.id === itemId(pinned) }
    const rows = new Map((await f.attachments.files('session-a', { guard, assessReferences: true })).map(item => [item.id, item]))
    assert.equal(rows.get(itemId(referenced)).status, 'referenced')
    assert.equal(rows.get(itemId(pinned)).status, 'deferred')
    assert.equal(rows.get(itemId(ready)).status, 'pending')
    assert.equal(calls.open.filter(path => path === liveLog).length, 1)
    assert.equal(calls.open.filter(path => path === backupLog).length, 1)
  })
  const hot = { early: false, reason: 'late observer', blocked: () => true }
  const hotRows = new Map((await f.attachments.files('session-a', { guard: hot, assessReferences: true })).map(item => [item.id, item]))
  assert.equal(hotRows.get(itemId(referenced)).status, 'referenced')
  for (const item of [pinned, ready]) assert.equal(hotRows.get(itemId(item)).status, 'restart-required')
  const noGuard = new Map((await f.attachments.files('session-a', { assessReferences: true })).map(item => [item.id, item]))
  assert.equal(noGuard.get(itemId(referenced)).status, 'referenced')
  for (const item of [pinned, ready]) assert.equal(noGuard.get(itemId(item)).status, 'unverified')
  const unsupported = new Map((await f.attachments.files('session-a', { guard: { reason: 'unsupported backend', blocked: () => true }, assessReferences: true })).map(item => [item.id, item]))
  assert.equal(unsupported.get(itemId(pinned)).status, 'unverified')
  assert.equal(unsupported.get(itemId(pinned)).reason, 'unsupported backend')
  assert.deepEqual(await f.snapshot(), before, 'reference assessment never flushes, writes logs, or changes ledgers')
}))

test('failed reference assessment is unverified and never hides missing or unsafe entries', () => fixture(async f => {
  const good = await f.upload('healthy')
  const absent = await f.upload('absent')
  const unsafe = await f.upload('aaaa')
  await f.capture('session-a', [good, absent, unsafe])
  await f.remove(absent.path)
  await f.write(unsafe.path, 'bbbb')
  const log = await f.log(join(f.home, 'sessions', 'workspace', 'bad-log'), [])
  await f.write(log, '{broken-json\n')
  const before = await f.snapshot()
  const rows = new Map((await f.attachments.files('session-a', { guard: { blocked: () => false }, assessReferences: true })).map(item => [item.id, item]))
  assert.equal(rows.get(itemId(good)).status, 'unverified')
  assert.equal(rows.get(itemId(absent)).status, 'missing')
  assert.equal(rows.get(itemId(unsafe)).status, 'unsafe')
  assert.ok([...rows.values()].every(item => typeof item.reason === 'string' && item.reason.length > 0))
  assert.deepEqual(await f.snapshot(), before)
}))
