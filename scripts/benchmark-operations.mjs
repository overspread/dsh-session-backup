// Isolated receipt-list benchmark. Optional arguments: module path, JSON output.
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'

const modulePath = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../operations.js', import.meta.url))
const { OperationStore } = await import(pathToFileURL(modulePath).href)
const temporaryRoot = await realpath(tmpdir())
const results = []
const operationId = index => `op-00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
const pageDigest = page => createHash('sha256').update(JSON.stringify({
  ids: page.operations.map(record => record.id),
  errors: [...page.errors].sort((a, b) => a.id.localeCompare(b.id)),
  nextCursor: page.nextCursor,
})).digest('hex')

for (const count of [100, 1000, 5000]) {
  const home = await realpath(await mkdtemp(join(temporaryRoot, 'dsh-history-benchmark-')))
  try {
    const store = new OperationStore(home, { hostRunId: 'history-benchmark', now: () => Date.parse('2026-06-07T08:09:10Z') })
    await store.run({ operationId: operationId(0), kind: 'benchmark', request: { readOnly: true } }, async () => ({ payload: 'x'.repeat(8192) }))
    const root = join(home, 'session-backup-operations')
    const template = JSON.parse(await readFile(join(root, `${operationId(0)}.json`), 'utf8'))
    // Fixture creation is bounded too, and is excluded from the measurements.
    for (let start = 0; start < count; start += 32) {
      await Promise.all(Array.from({ length: Math.min(32, count - start) }, async (_, offset) => {
        const index = start + offset
        const record = { ...template, id: operationId(index), createdAt: new Date(Date.parse(template.createdAt) + Math.floor(index / 5) * 1000).toISOString() }
        await writeFile(join(root, `${record.id}.json`), JSON.stringify(record), { mode: 0o600 })
      }))
    }
    for (let index = count; index < count + 3; index++) {
      await writeFile(join(root, `${operationId(index)}.json`), '{broken', { mode: 0o600 })
    }
    let reads = 0; let active = 0; let peak = 0
    const read = store.read.bind(store)
    store.read = async (...args) => {
      reads++; active++; peak = Math.max(peak, active)
      try { return await read(...args) } finally { active-- }
    }
    const sample = async options => {
      reads = 0; peak = 0
      const before = performance.now()
      const page = await store.list({ limit: 100, ...options })
      const milliseconds = performance.now() - before
      assert.equal(reads, count + 3, 'every page must validate every receipt')
      assert.equal(page.errors.length, 3)
      assert.equal(active, 0, 'no reads may outlive a listing')
      return { page, metrics: { milliseconds: Number(milliseconds.toFixed(2)), reads, peak, digest: pageDigest(page) } }
    }
    await sample() // Warm up module and filesystem caches before comparison.
    const samples = []
    let firstPage
    for (let repeat = 0; repeat < 5; repeat++) {
      const { page, metrics } = await sample()
      firstPage = page
      samples.push(metrics)
    }
    const expectedIds = Array.from({ length: count }, (_, index) => operationId(index)).reverse()
    assert.deepEqual(firstPage.operations.map(record => record.id), expectedIds.slice(0, 100))
    const next = firstPage.nextCursor ? await sample({ cursor: firstPage.nextCursor }) : null
    if (next) assert.deepEqual(next.page.operations.map(record => record.id), expectedIds.slice(100, 200))
    const times = samples.map(sample => sample.milliseconds).sort((a, b) => a - b)
    results.push({ count, corrupt: 3, payloadBytes: 8192, limit: 100, medianMs: times[2], samples, append: next?.metrics ?? null })
    process.stdout.write(`${JSON.stringify(results.at(-1))}\n`)
  } finally {
    // Only the exact mkdtemp directory created above can be removed.
    assert.equal(dirname(home), temporaryRoot)
    assert.ok(home.startsWith(join(temporaryRoot, 'dsh-history-benchmark-')))
    await rm(home, { recursive: true, force: true })
  }
}
const report = { node: process.version, platform: process.platform, modulePath, results }
if (process.argv[3]) await writeFile(resolve(process.argv[3]), `${JSON.stringify(report, null, 2)}\n`)
