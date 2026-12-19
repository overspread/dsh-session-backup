import { lstatSync, rmdirSync, unlinkSync } from 'node:fs'

/** Test-only Trash target: synchronously removes a fixture entry, never calling the real system Trash. */
export async function removeFixtureEntry(path) {
  const info = lstatSync(path)
  if (info.isDirectory()) rmdirSync(path)
  else unlinkSync(path)
}

/** Test-only Trash adapter that records each request and removes the fixture entry synchronously. */
export function recordingTrashItem() {
  const calls = []
  const trashItem = async (path, options = {}) => {
    const before = lstatSync(path)
    calls.push({ path, expected: options.expected, directory: before.isDirectory() })
    await removeFixtureEntry(path)
  }
  return { calls, trashItem }
}
