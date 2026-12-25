import { createHash } from 'node:crypto'
import { createReadStream, promises as fs } from 'node:fs'
import path from 'node:path'
import { isAlwaysIgnored, isArtifactPath, normalizeRel, within } from './util.js'

async function hashFile(file) {
  return await new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(file)
    stream.on('error', reject)
    stream.on('data', chunk => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/**
 * Content fingerprint of review-relevant files. Generated artifact directories
 * are omitted from the fingerprint itself, so tests may write there without
 * becoming candidate code. Symlinks are never followed.
 */
export async function fingerprint(repo, options) {
  const root = await fs.realpath(repo)
  const files = new Map()
  const excluded = []
  let overflow = false
  let visited = 0
  async function walk(dir, prefix) {
    if (overflow) return
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      excluded.push({ path: normalizeRel(prefix) || '.', reason: `unreadable: ${error.code || error.message}` })
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (overflow) return
      const rel = normalizeRel(`${prefix}/${entry.name}`)
      if (isAlwaysIgnored(rel) || isArtifactPath(rel, options.allowedSideEffectPaths)) continue
      const absolute = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        excluded.push({ path: rel, reason: 'symlink not followed' })
        continue
      }
      if (entry.isDirectory()) {
        await walk(absolute, rel)
      } else if (entry.isFile()) {
        if (++visited > options.maxFiles) {
          overflow = true
          return
        }
        try {
          const stat = await fs.stat(absolute)
          if (!within(root, await fs.realpath(absolute))) {
            excluded.push({ path: rel, reason: 'escaped repository through link' })
            continue
          }
          // Hashing every byte is intentional: mtime alone misses same-size rewrites.
          if (stat.size > options.maxHashFileBytes) {
            files.set(rel, { size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs), sha256: `metadata:${stat.size}:${Math.trunc(stat.mtimeMs)}`, metadataOnly: true })
          } else {
            files.set(rel, { size: stat.size, mtimeMs: Math.trunc(stat.mtimeMs), sha256: await hashFile(absolute) })
          }
        } catch (error) {
          excluded.push({ path: rel, reason: `unreadable: ${error.code || error.message}` })
        }
      }
    }
  }
  await walk(root, '')
  return { createdAt: new Date().toISOString(), root, files, overflow, maxFiles: options.maxFiles, excluded }
}

export function diffFingerprints(before, after) {
  const changes = []
  for (const [rel, current] of after.files) {
    const old = before.files.get(rel)
    if (!old) changes.push({ path: rel, kind: 'added', size: current.size })
    else if (old.sha256 !== current.sha256) changes.push({ path: rel, kind: 'modified', size: current.size, beforeSize: old.size })
  }
  for (const [rel, old] of before.files) {
    if (!after.files.has(rel)) changes.push({ path: rel, kind: 'deleted', beforeSize: old.size })
  }
  changes.sort((a, b) => a.path.localeCompare(b.path))
  return changes
}

export function fingerprintSummary(fp, changes) {
  return {
    capturedAt: fp.createdAt,
    files: fp.files.size,
    overflow: fp.overflow,
    metadataOnlyFiles: [...fp.files.values()].filter(file => file.metadataOnly).length,
    excluded: fp.excluded.slice(0, 100),
    excludedCount: fp.excluded.length,
  }
}
