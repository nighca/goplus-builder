import { extname, stripExt } from '@/utils/path'
import type { File, Files } from './file'

/**
 * Thrown when a required project path (config, script, or directory) is blocked by
 * an existing file or directory conflict.
 */
export class PathConflictError extends Error {
  constructor(
    readonly targetPath: string,
    readonly conflictingPath: string,
    message = `Path "${targetPath}" conflicts with "${conflictingPath}"`
  ) {
    super(message)
    this.name = 'PathConflictError'
  }
}

/** Check whether a single POSIX path segment satisfies the Project Spec. */
export function isValidPathSegment(segment: string): boolean {
  return segment !== '' && segment !== '.' && segment !== '..' && !segment.includes('/') && !segment.includes('\0')
}

/** Check whether a relative POSIX project path satisfies the Project Spec. */
export function isValidProjectPath(path: string): boolean {
  if (path === '' || path.startsWith('/') || path.endsWith('/')) return false
  return path.split('/').every(isValidPathSegment)
}

/**
 * Resolve a relative POSIX path against `baseDir` (empty string for project root).
 * Preserves case, backslashes, percent signs, and Unicode literally.
 * Throws if the path is empty, absolute, contains NUL, or escapes the project root.
 */
export function resolveProjectPath(baseDir: string, relPath: string): string {
  if (relPath === '' || relPath.startsWith('/') || relPath.includes('\0')) {
    throw new Error(`Invalid relative project path: "${relPath}"`)
  }
  const leadingSlash = baseDir.startsWith('/')
  const trimmedBase = leadingSlash ? baseDir.slice(1) : baseDir
  const parts = trimmedBase === '' ? [] : trimmedBase.split('/')
  for (const segment of relPath.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      if (parts.length === 0) throw new Error(`Path escapes project root: "${relPath}"`)
      parts.pop()
      continue
    }
    parts.push(segment)
  }
  const resolved = parts.join('/')
  if (!isValidProjectPath(resolved)) {
    throw new Error(`Invalid resolved project path: "${resolved}"`)
  }
  return leadingSlash ? '/' + resolved : resolved
}

/** Compute the POSIX relative path from directory `fromDir` (or `''` for root) to `toPath`. */
export function relativeProjectPath(fromDir: string, toPath: string): string {
  const fromParts = fromDir === '' ? [] : fromDir.split('/')
  const toParts = toPath.split('/')
  let shared = 0
  while (shared < fromParts.length && shared < toParts.length && fromParts[shared] === toParts[shared]) {
    shared++
  }
  return [...Array(fromParts.length - shared).fill('..'), ...toParts.slice(shared)].join('/')
}

/** Return the directory portion of a POSIX path, or `''` when at root. */
export function dirnameProjectPath(path: string): string {
  const idx = path.lastIndexOf('/')
  return idx < 0 ? '' : path.slice(0, idx)
}

/**
 * If `path` is strictly inside `dir`, return the relative suffix inside `dir`.
 * Otherwise return `null`.
 */
export function stripDirPrefix(path: string | null, dir: string): string | null {
  if (path == null) return null
  if (dir === '') return path
  const prefix = dir + '/'
  return path.startsWith(prefix) ? path.slice(prefix.length) : null
}

/** List all ancestor directory paths of a POSIX file path. */
export function ancestorDirs(path: string): string[] {
  const dirs: string[] = []
  for (let idx = path.indexOf('/'); idx >= 0; idx = path.indexOf('/', idx + 1)) {
    dirs.push(path.slice(0, idx))
  }
  return dirs
}

/** Safe own-property lookup on a `Files` record (supports keys such as `__proto__`). */
export function getFile(files: Files, path: string): File | null {
  if (!Object.hasOwn(files, path)) return null
  return files[path] ?? null
}

/** Safe own-property assignment on a `Files` record (supports keys such as `__proto__`). */
export function setFile(files: Files, path: string, file: File): void {
  Object.defineProperty(files, path, {
    value: file,
    enumerable: true,
    configurable: true,
    writable: true
  })
}

/** Safe entries iterator over defined files in a `Files` record. */
export function fileEntries(files: Files): Array<[string, File]> {
  const entries: Array<[string, File]> = []
  for (const key of Object.keys(files)) {
    const file = files[key]
    if (file != null) entries.push([key, file])
  }
  return entries
}

/** Build an index of occupied file paths and implicit parent directories from `files`. */
export function indexOccupiedPaths(files: Files) {
  const occupiedFiles = new Set<string>()
  const occupiedDirs = new Set<string>()
  for (const [path] of fileEntries(files)) {
    occupiedFiles.add(path)
    for (const dir of ancestorDirs(path)) occupiedDirs.add(dir)
  }
  return { occupiedFiles, occupiedDirs }
}

/**
 * Return the conflicting path if writing a file at `targetPath` would collide with
 * an existing file, an existing directory, or an ancestor file; otherwise `null`.
 */
export function findPathConflict(
  occupiedFiles: ReadonlySet<string>,
  occupiedDirs: ReadonlySet<string>,
  targetPath: string
): string | null {
  const normalized = targetPath.startsWith('/') ? targetPath.slice(1) : targetPath
  if (!isValidProjectPath(normalized)) return targetPath
  if (occupiedFiles.has(targetPath)) return targetPath
  if (occupiedDirs.has(targetPath)) return targetPath
  for (const dir of ancestorDirs(targetPath)) {
    if (occupiedFiles.has(dir)) return dir
  }
  return null
}

/**
 * Allocate the first conflict-free candidate path starting from `preferredPath`,
 * trying `<stem>-2<ext>`, `<stem>-3<ext>`, ... within the same directory.
 * If an intermediate subdirectory inside `fallbackDir` is blocked by an existing file,
 * falls back to placing the filename directly inside `fallbackDir`.
 */
export function allocateFreePath(
  occupiedFiles: ReadonlySet<string>,
  occupiedDirs: ReadonlySet<string>,
  preferredPath: string,
  fallbackDir?: string
): string {
  const tryBase = (basePath: string): string | null => {
    for (const dir of ancestorDirs(basePath)) {
      if (occupiedFiles.has(dir)) return null
    }
    const stem = stripExt(basePath)
    const ext = extname(basePath)
    let candidate = basePath
    for (let i = 2; findPathConflict(occupiedFiles, occupiedDirs, candidate) != null; i++) {
      candidate = `${stem}-${i}${ext}`
      if (i > 100_000) throw new PathConflictError(basePath, candidate)
    }
    return candidate
  }

  const direct = tryBase(preferredPath)
  if (direct != null) return direct
  if (fallbackDir != null) {
    const slash = preferredPath.lastIndexOf('/')
    const baseName = slash >= 0 ? preferredPath.slice(slash + 1) : preferredPath
    const fallbackPath = fallbackDir === '' ? baseName : `${fallbackDir}/${baseName}`
    if (fallbackPath !== preferredPath) {
      const relocated = tryBase(fallbackPath)
      if (relocated != null) return relocated
    }
  }
  const conflict = findPathConflict(occupiedFiles, occupiedDirs, preferredPath) ?? preferredPath
  throw new PathConflictError(preferredPath, conflict)
}

/**
 * Choose a safe single-segment preferred filename for new media.
 * Uses `fileName` when it is a valid segment distinct from `index.json`, else `fallback`.
 */
export function preferredMediaFilename(fileName: string, fallback: string): string {
  if (isValidPathSegment(fileName) && fileName !== 'index.json') return fileName
  return fallback
}
