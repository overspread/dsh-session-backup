/** Test-only Trash adapter: move backups within their owned temporary fixture. */
import assert from 'node:assert/strict'
import { lstat, mkdir, mkdtemp, readdir, realpath, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { removeFixtureEntry } from './fake-trash.mjs'

export const fixtureTrashItem = path => removeFixtureEntry(path)

const inside = (root, target) => {
  const path = relative(root, target)
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

async function verifyDirectories(root, target) {
  assert.ok(target === root || inside(root, target), 'Fixture Trash path must stay under its verified root')
  let current = root
  for (const part of ['', ...relative(root, target).split(sep).filter(Boolean)]) {
    if (part) current = join(current, part)
    const info = await lstat(current)
    assert.equal(info.isSymbolicLink(), false, `Fixture Trash refuses a linked path: ${current}`)
    assert.equal(info.isDirectory(), true, `Fixture Trash requires a directory: ${current}`)
  }
}

async function verifyTree(target) {
  const info = await lstat(target)
  assert.equal(info.isSymbolicLink(), false, `Fixture Trash refuses symbolic links: ${target}`)
  if (info.isDirectory()) {
    for (const name of await readdir(target)) await verifyTree(join(target, name))
  } else {
    assert.equal(info.isFile(), true, 'Fixture Trash accepts regular backup files only')
    assert.equal(info.nlink, 1, `Fixture Trash refuses hard-linked files: ${target}`)
  }
}

export async function fixtureTrash(target, options = {}) {
  const temporaryRoot = await realpath(tmpdir())
  const temporaryAlias = resolve(tmpdir())
  const canonical = value => {
    assert.equal(typeof value, 'string', 'Fixture Trash requires an explicit fixture path')
    assert.ok(isAbsolute(value), 'Fixture Trash paths must be absolute')
    const path = resolve(value)
    return inside(temporaryAlias, path) ? join(temporaryRoot, relative(temporaryAlias, path)) : path
  }
  const home = canonical(options.home)
  const backupRoot = canonical(options.backupRoot ?? join(home, 'backups', 'sessions'))
  const source = canonical(target)
  assert.ok(inside(temporaryRoot, home), 'Fixture Trash home must resolve under the real OS temporary directory')
  const fixtureRoot = join(temporaryRoot, relative(temporaryRoot, home).split(sep)[0])
  assert.ok(basename(fixtureRoot).startsWith('dsh-'), 'Fixture Trash requires a test-owned temporary fixture')
  assert.ok(inside(fixtureRoot, backupRoot), 'Fixture backup root must belong to the same temporary fixture')
  assert.ok(backupRoot.endsWith(`${sep}backups${sep}sessions`), 'Fixture Trash requires a backups/sessions store')
  assert.ok(inside(backupRoot, source) && relative(backupRoot, source).split(sep).length === 2,
    'Fixture Trash moves only a backup directory below backups/sessions/<session>/<backup>')
  await verifyDirectories(temporaryRoot, home)
  await verifyDirectories(fixtureRoot, source)
  await verifyTree(source)
  const fixtureIdentity = await lstat(fixtureRoot)
  const sourceIdentity = await lstat(source)
  const trashRoot = join(home, '.fixture-trash')
  await mkdir(trashRoot, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
  await verifyDirectories(fixtureRoot, trashRoot)
  const destinationRoot = await mkdtemp(join(trashRoot, 'backup-'))
  const trashPath = join(destinationRoot, basename(source))

  // Recheck both sides immediately before the only rename; no OS Trash is used.
  await verifyDirectories(temporaryRoot, home)
  await verifyDirectories(fixtureRoot, source)
  await verifyDirectories(fixtureRoot, destinationRoot)
  await verifyTree(source)
  const currentFixture = await lstat(fixtureRoot)
  const currentSource = await lstat(source)
  assert.equal(currentFixture.dev, fixtureIdentity.dev)
  assert.equal(currentFixture.ino, fixtureIdentity.ino)
  assert.equal(currentSource.dev, sourceIdentity.dev)
  assert.equal(currentSource.ino, sourceIdentity.ino)
  assert.ok(inside(fixtureRoot, source) && inside(fixtureRoot, trashPath))
  await rename(source, trashPath)
  return { trashPath }
}
