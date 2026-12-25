import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { diffFingerprints, fingerprint } from '../lib/fingerprint.js'

const options = {
  allowedSideEffectPaths: ['dist', 'node_modules'],
  maxFiles: 100,
  maxHashFileBytes: 1024,
}

test('fingerprint detects same-size content changes and ignores configured artifacts', async t => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-loop-fp-'))
  t.after(() => fs.rm(repo, { recursive: true, force: true }))
  await fs.mkdir(path.join(repo, 'src'), { recursive: true })
  await fs.mkdir(path.join(repo, 'dist'), { recursive: true })
  await fs.mkdir(path.join(repo, '.git'), { recursive: true })
  await fs.writeFile(path.join(repo, 'src', 'a.js'), 'export const a = 1\n')
  await fs.writeFile(path.join(repo, 'dist', 'a.js'), 'old artifact\n')
  await fs.writeFile(path.join(repo, '.git', 'HEAD'), 'ref\n')
  const before = await fingerprint(repo, options)

  await fs.writeFile(path.join(repo, 'src', 'a.js'), 'export const a = 2\n')
  await fs.writeFile(path.join(repo, 'src', 'b.js'), 'export const b = 3\n')
  await fs.writeFile(path.join(repo, 'dist', 'a.js'), 'new artifact\n')
  await fs.writeFile(path.join(repo, '.git', 'index'), 'volatile\n')
  const after = await fingerprint(repo, options)
  const changes = diffFingerprints(before, after)

  assert.deepEqual(changes.map(change => [change.path, change.kind]), [
    ['src/a.js', 'modified'],
    ['src/b.js', 'added'],
  ])
  assert.equal([...after.files.keys()].some(file => file.startsWith('dist')), false)
  assert.equal([...after.files.keys()].some(file => file.startsWith('.git')), false)
})

test('fingerprint reports overflow and deletes without treating size metadata as content', async t => {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'codex-loop-fp-'))
  t.after(() => fs.rm(repo, { recursive: true, force: true }))
  await fs.writeFile(path.join(repo, 'a.js'), 'one\n')
  await fs.writeFile(path.join(repo, 'b.js'), 'two\n')
  const before = await fingerprint(repo, { ...options, maxFiles: 1 })
  assert.equal(before.overflow, true)
  assert.equal(before.files.size, 1)

  const fullBefore = await fingerprint(repo, options)
  await fs.unlink(path.join(repo, 'b.js'))
  const fullAfter = await fingerprint(repo, options)
  assert.deepEqual(diffFingerprints(fullBefore, fullAfter).map(change => [change.path, change.kind]), [['b.js', 'deleted']])
})
