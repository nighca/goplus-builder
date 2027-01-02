import { markRaw } from 'vue'
import { extname, filename, join } from '@/utils/path'
import type { File, Files } from './file'
import {
  PathConflictError,
  allocateFreePath,
  ancestorDirs,
  dirnameProjectPath,
  fileEntries,
  findPathConflict,
  isValidPathSegment,
  isValidProjectPath,
  preferredMediaFilename,
  relativeProjectPath,
  resolveProjectPath,
  setFile,
  stripDirPrefix
} from './project-path'

/**
 * Identity of one stored media file within a project.
 * Two consumers sharing a FileSlot refer to the same file path; two consumers with
 * different FileSlots (or null) are always independent files, even if their File objects match.
 */
export class FileSlot {
  constructor(
    /** Original project-relative path on load, or null for cloned/new sharing groups. */
    readonly sourcePath: string | null,
    /** Original File object bound to this slot when loaded or cloned. */
    readonly sourceFile: File,
    /** Preferred relative path when a cloned slot is newly placed. */
    readonly preferredRelPath: string | null = null
  ) {
    markRaw(this)
  }
}

/** Immutable media origin recorded on load or clone for one media property of a model. */
export type MediaOrigin = Readonly<{
  slot: FileSlot
  /** Original JSON `path` value verbatim (e.g. "./art/a.png"). */
  rawPath: string
  /** Resource config directory when this model was loaded (e.g. "assets/sprites/Hero"). */
  sourceDir: string
}>

/**
 * Remap a `MediaOrigin` during subtree cloning so consumers that shared a file in the source
 * continue to share one independent file in the copy, while replaced media stays detached.
 */
export function cloneMediaOrigin(
  origin: MediaOrigin | null,
  currentFile: File,
  cloneMap: Map<FileSlot, FileSlot>
): MediaOrigin | null {
  if (origin == null || currentFile !== origin.slot.sourceFile) return null
  let clonedSlot = cloneMap.get(origin.slot)
  if (clonedSlot == null) {
    const rel =
      stripDirPrefix(origin.slot.sourcePath, origin.sourceDir) ??
      origin.slot.preferredRelPath ??
      filename(origin.slot.sourcePath ?? currentFile.name)
    clonedSlot = new FileSlot(null, currentFile, rel)
    cloneMap.set(origin.slot, clonedSlot)
  }
  return markRaw({
    slot: clonedSlot,
    rawPath: origin.rawPath,
    sourceDir: origin.sourceDir
  })
}

/**
 * Ephemeral file index scoped to a single `load()` of one project root.
 * Discarded immediately after `load()`; unclaimed entries stay verbatim on the project.
 */
export class ProjectInput {
  private readonly files = new Map<string, File>()
  private readonly claimed = new Set<string>()
  private readonly slots = new Map<string, FileSlot>()

  constructor(input: Files) {
    for (const [path, file] of fileEntries(input)) {
      this.files.set(path, file)
    }
  }

  /** Claim a config or text file at an exact project-relative path, or null if absent. */
  claimFile(path: string): File | null {
    const file = this.files.get(path)
    if (file == null) return null
    this.claimed.add(path)
    return file
  }

  /** Resolve a relative media path from `configDir` without escaping the project root and claim its shared `FileSlot`. */
  claimMedia(configDir: string, rawPath: string): { file: File; origin: MediaOrigin } {
    const resolved = resolveProjectPath(configDir, rawPath)
    const file = this.files.get(resolved)
    if (file == null) {
      throw new Error(`File "${rawPath}" (resolved to "${resolved}") not found`)
    }
    this.claimed.add(resolved)
    let slot = this.slots.get(resolved)
    if (slot == null) {
      slot = new FileSlot(resolved, file)
      this.slots.set(resolved, slot)
    }
    return {
      file,
      origin: markRaw({ slot, rawPath, sourceDir: configDir })
    }
  }

  /** Claim all files matching a predicate (e.g. opaque subtrees such as tilemaps or generation drafts). */
  claimMatching(predicate: (path: string) => boolean): Files {
    const matched: Files = {}
    for (const [path, file] of this.files) {
      if (!predicate(path)) continue
      this.claimed.add(path)
      setFile(matched, path, file)
    }
    return matched
  }

  /** Extract a nested project root (e.g. Playground lesson's embedded game) as its own unprefixed `Files`. */
  extractSubtree(rootDir: string): Files {
    if (!isValidProjectPath(rootDir)) {
      throw new Error(`Invalid embedded project root: "${rootDir}"`)
    }
    const prefix = rootDir + '/'
    const extracted: Files = {}
    for (const [path, file] of this.files) {
      if (!path.startsWith(prefix)) continue
      this.claimed.add(path)
      setFile(extracted, path.slice(prefix.length), file)
    }
    return extracted
  }

  /**
   * Discover resource directory names under `parentDir` strictly by the presence of `configFileName`.
   * Directories containing only unrelated files are ignored and remain unclaimed.
   */
  listResourceDirs(parentDir: string, configFileName = 'index.json'): string[] {
    const prefix = parentDir + '/'
    const suffix = '/' + configFileName
    const names: string[] = []
    const seen = new Set<string>()
    for (const path of this.files.keys()) {
      if (!path.startsWith(prefix) || !path.endsWith(suffix)) continue
      const middle = path.slice(prefix.length, path.length - suffix.length)
      if (isValidPathSegment(middle) && !seen.has(middle)) {
        seen.add(middle)
        names.push(middle)
      }
    }
    return names
  }

  /** Return all files never claimed during `load()`. */
  unclaimed(): Files {
    const result: Files = {}
    for (const [path, file] of this.files) {
      if (this.claimed.has(path)) continue
      setFile(result, path, file)
    }
    return markRaw(result)
  }
}

export type MediaUse = Readonly<{
  /** Unique consumer key within this export (allows multiple media fields per model). */
  id: string
  /** Current File object to emit. */
  file: File
  /** Immutable load/clone origin, or null for newly created media. */
  origin: MediaOrigin | null
  /** Current config directory of the owning resource (e.g. "assets/sprites/Fox"). */
  ownerDir: string
  /** Preferred filename when newly allocated (e.g. "A.MP3" or "costume-idle.png"). */
  preferredName: string
}>

/**
 * Ephemeral two-pass path planner used during a single `exportFiles()` call.
 * Pass 0: protect unclaimed/opaque files and reserve required config/script paths.
 * Pass 1: collect media uses and resolve output paths without reading any file bytes.
 * Pass 2: callers read resolved relative paths and emit patched configs/scripts.
 */
export class MediaPlanner {
  private readonly occupiedFiles = new Set<string>()
  private readonly occupiedDirs = new Set<string>()
  private readonly protectedFiles = new Map<string, File>()
  private readonly plannedMediaFiles = new Map<string, File>()
  private readonly uses: MediaUse[] = []
  private readonly resolvedAbsByUse = new Map<string, string>()
  private readonly resolvedRelByUse = new Map<string, string>()

  private occupy(path: string) {
    this.occupiedFiles.add(path)
    for (const dir of ancestorDirs(path)) this.occupiedDirs.add(dir)
  }

  /** Protect unclaimed or opaque files so media allocation never overwrites or collides with them. */
  protectFiles(files: Files): void {
    for (const [path, file] of fileEntries(files)) {
      const existing = this.protectedFiles.get(path)
      if (existing != null) {
        if (existing === file) continue
        throw new PathConflictError(path, path)
      }
      const conflict = findPathConflict(this.occupiedFiles, this.occupiedDirs, path)
      if (conflict != null) throw new PathConflictError(path, conflict)
      this.protectedFiles.set(path, file)
      this.occupy(path)
    }
  }

  /** Reserve a required config or script path; fails atomically on any file/directory conflict. */
  reserveRequired(path: string): void {
    const conflict = findPathConflict(this.occupiedFiles, this.occupiedDirs, path)
    if (conflict != null) throw new PathConflictError(path, conflict)
    this.occupy(path)
  }

  /** Register one media consumer for Pass 1 resolution. */
  addMedia(use: MediaUse): void {
    this.uses.push(use)
  }

  /** Resolve all registered media uses into output paths and relative JSON references. */
  plan(): void {
    const unchangedBySlot = new Map<FileSlot, MediaUse[]>()
    const replacedBySlot = new Map<FileSlot, MediaUse[]>()
    const clonedBySlot = new Map<FileSlot, MediaUse[]>()
    const freshUses: MediaUse[] = []

    for (const use of this.uses) {
      const origin = use.origin
      if (origin == null) {
        freshUses.push(use)
        continue
      }
      const slot = origin.slot
      if (slot.sourcePath == null) {
        if (use.file === slot.sourceFile) {
          const list = clonedBySlot.get(slot) ?? []
          list.push(use)
          clonedBySlot.set(slot, list)
        } else {
          freshUses.push(use)
        }
        continue
      }
      if (use.file === slot.sourceFile) {
        const list = unchangedBySlot.get(slot) ?? []
        list.push(use)
        unchangedBySlot.set(slot, list)
      } else {
        const list = replacedBySlot.get(slot) ?? []
        list.push(use)
        replacedBySlot.set(slot, list)
      }
    }

    const movedSlots: Array<{ slot: FileSlot; uses: MediaUse[]; targetPath: string }> = []
    const deferredFresh: MediaUse[] = []

    // Tier 1: Unchanged loaded slots staying in place reclaim their exact sourcePath first.
    for (const [slot, slotUses] of unchangedBySlot) {
      const sourcePath = slot.sourcePath!
      const movedOwner = findMovedOwnerTarget(sourcePath, slotUses)
      if (movedOwner != null) {
        movedSlots.push({ slot, uses: slotUses, targetPath: movedOwner })
        continue
      }
      const protectedFile = this.protectedFiles.get(sourcePath)
      if (protectedFile === slot.sourceFile) {
        // Shared with an opaque protected resource (e.g. backdrop + tilemap texture).
        for (const use of slotUses) this.recordResolution(use, sourcePath)
        continue
      }
      if (findPathConflict(this.occupiedFiles, this.occupiedDirs, sourcePath) == null) {
        this.assignFile(sourcePath, slot.sourceFile)
        for (const use of slotUses) this.recordResolution(use, sourcePath)
      } else {
        // Rare case where a newly reserved required path took this old media path.
        const fallbackDir = slotUses[0].ownerDir
        const fallbackName = preferredMediaFilename(filename(sourcePath), slotUses[0].preferredName)
        movedSlots.push({ slot, uses: slotUses, targetPath: joinOptional(fallbackDir, fallbackName) })
      }
    }

    // Tier 2: Exclusive in-place replacements (no remaining unchanged users, compatible ext, dir unmoved).
    for (const [slot, slotReplacements] of replacedBySlot) {
      const sourcePath = slot.sourcePath!
      const hasUnchangedUsers = unchangedBySlot.has(slot)
      let reusedSource = false
      for (const use of slotReplacements) {
        const dirUnmoved = use.ownerDir === use.origin!.sourceDir
        const insideOwnerDir = stripDirPrefix(sourcePath, use.ownerDir) != null
        const sameExt = extname(sourcePath).toLowerCase() === extname(use.file.name || use.preferredName).toLowerCase()
        if (
          !hasUnchangedUsers &&
          !reusedSource &&
          dirUnmoved &&
          insideOwnerDir &&
          sameExt &&
          findPathConflict(this.occupiedFiles, this.occupiedDirs, sourcePath) == null
        ) {
          this.assignFile(sourcePath, use.file)
          this.recordResolution(use, sourcePath)
          reusedSource = true
        } else {
          deferredFresh.push(use)
        }
      }
    }

    // Tier 3: Unchanged loaded slots whose owning resource directory moved (e.g. Sprite Hero -> Fox).
    for (const { slot, uses: slotUses, targetPath } of movedSlots) {
      const chosen = allocateFreePath(this.occupiedFiles, this.occupiedDirs, targetPath, slotUses[0].ownerDir)
      this.assignFile(chosen, slot.sourceFile)
      for (const use of slotUses) this.recordResolution(use, chosen)
    }

    // Tier 4a: Cloned slots preserve sharing inside the copy at one allocated path.
    for (const [slot, slotUses] of clonedBySlot) {
      const first = slotUses[0]
      const rel = slot.preferredRelPath ?? preferredMediaFilename(filename(first.file.name), first.preferredName)
      const preferred = joinOptional(first.ownerDir, rel)
      const chosen = allocateFreePath(this.occupiedFiles, this.occupiedDirs, preferred, first.ownerDir)
      this.assignFile(chosen, slot.sourceFile)
      for (const use of slotUses) this.recordResolution(use, chosen)
    }

    // Tier 4b: Brand-new media, shared-slot replacements, and extension-changing replacements.
    for (const use of [...deferredFresh, ...freshUses]) {
      const preferred = computeReplacementOrFreshPath(use)
      const chosen = allocateFreePath(this.occupiedFiles, this.occupiedDirs, preferred, use.ownerDir)
      this.assignFile(chosen, use.file)
      this.recordResolution(use, chosen)
    }
  }

  /** Retrieve the resolved relative JSON `path` for a registered media use. */
  getRelativePath(useId: string): string {
    const rel = this.resolvedRelByUse.get(useId)
    if (rel == null) throw new Error(`Media use "${useId}" was not planned`)
    return rel
  }

  /** Assemble the complete final `Files` map (protected + planned media + emitted configs/scripts). */
  buildFiles(emitted: Files): Files {
    const result: Files = {}
    for (const [path, file] of this.protectedFiles) setFile(result, path, file)
    for (const [path, file] of this.plannedMediaFiles) setFile(result, path, file)
    for (const [path, file] of fileEntries(emitted)) {
      if (Object.hasOwn(result, path) && result[path] !== file) {
        throw new PathConflictError(path, path)
      }
      setFile(result, path, file)
    }
    return result
  }

  private assignFile(path: string, file: File) {
    this.plannedMediaFiles.set(path, file)
    this.occupy(path)
  }

  private recordResolution(use: MediaUse, absPath: string) {
    this.resolvedAbsByUse.set(use.id, absPath)
    // Preserve the exact original relative spelling (e.g. "./art/a.png") when it still resolves to absPath.
    if (use.origin != null) {
      try {
        if (resolveProjectPath(use.ownerDir, use.origin.rawPath) === absPath) {
          this.resolvedRelByUse.set(use.id, use.origin.rawPath)
          return
        }
      } catch {
        // Original spelling no longer resolves cleanly from ownerDir; compute canonical relative path.
      }
    }
    this.resolvedRelByUse.set(use.id, relativeProjectPath(use.ownerDir, absPath))
  }
}

function findMovedOwnerTarget(sourcePath: string, uses: MediaUse[]): string | null {
  for (const use of uses) {
    const origin = use.origin
    if (origin == null || use.ownerDir === origin.sourceDir) continue
    const relInsideOldDir = stripDirPrefix(sourcePath, origin.sourceDir)
    if (relInsideOldDir != null) {
      return joinOptional(use.ownerDir, relInsideOldDir)
    }
  }
  return null
}

function computeReplacementOrFreshPath(use: MediaUse): string {
  const origin = use.origin
  if (origin != null) {
    const relInsideOldDir = stripDirPrefix(origin.slot.sourcePath, origin.sourceDir) ?? origin.slot.preferredRelPath
    if (relInsideOldDir != null) {
      const subDir = dirnameProjectPath(relInsideOldDir)
      const oldExt = extname(relInsideOldDir).toLowerCase()
      const newExt = extname(use.file.name || use.preferredName).toLowerCase()
      const baseName =
        oldExt === newExt
          ? filename(relInsideOldDir)
          : preferredMediaFilename(filename(use.file.name), use.preferredName)
      return joinOptional(joinOptional(use.ownerDir, subDir), baseName)
    }
  }
  return joinOptional(use.ownerDir, preferredMediaFilename(use.preferredName, 'asset'))
}

function joinOptional(dir: string, rel: string): string {
  if (dir === '') return rel
  if (rel === '') return dir
  return join(dir, rel)
}
