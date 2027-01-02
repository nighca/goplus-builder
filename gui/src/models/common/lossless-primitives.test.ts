import { describe, expect, it, vi } from 'vitest'
import { File, fromText, toText, type Files } from './file'
import {
  PathConflictError,
  allocateFreePath,
  findPathConflict,
  indexOccupiedPaths,
  isValidPathSegment,
  isValidProjectPath,
  relativeProjectPath,
  resolveProjectPath,
  setFile,
  getFile
} from './project-path'
import { JsonSource, TextSource, assertNoDuplicateJsonKeys, parseJsonFile, patchJsonObject } from './source'
import { FileSlot, MediaPlanner, ProjectInput, cloneMediaOrigin } from './project-io'

describe('project-path', () => {
  it('enforces POSIX path rules while keeping backslashes, case, percent and Unicode literal', () => {
    expect(isValidPathSegment('CON')).toBe(true)
    expect(isValidPathSegment('a\\b')).toBe(true)
    expect(isValidPathSegment('音效?')).toBe(true)
    expect(isValidPathSegment('story%25')).toBe(true)
    expect(isValidPathSegment('.')).toBe(false)
    expect(isValidPathSegment('..')).toBe(false)
    expect(isValidPathSegment('')).toBe(false)
    expect(isValidPathSegment('a/b')).toBe(false)
    expect(isValidPathSegment('a\0b')).toBe(false)

    expect(isValidProjectPath('assets/sounds/a\\b/A.MP3')).toBe(true)
    expect(isValidProjectPath('/assets/a.png')).toBe(false)
    expect(isValidProjectPath('assets/a.png/')).toBe(false)

    expect(resolveProjectPath('assets/sprites/Hero', './art/a.png')).toBe('assets/sprites/Hero/art/a.png')
    expect(resolveProjectPath('assets/sprites/Hero', '../../shared/a\\b.png')).toBe('assets/shared/a\\b.png')
    expect(() => resolveProjectPath('assets/sprites/Hero', '../../../../etc/passwd')).toThrow('escapes project root')
    expect(() => resolveProjectPath('assets', '/absolute.png')).toThrow('Invalid relative project path')

    expect(relativeProjectPath('assets', 'assets/sprites/Fox/art/a-2.png')).toBe('sprites/Fox/art/a-2.png')
    expect(relativeProjectPath('assets/sprites/Fox', 'assets/shared/a.png')).toBe('../../shared/a.png')
  })

  it('handles __proto__ keys safely and detects file/directory conflicts', () => {
    const files: Files = {}
    const protoFile = fromText('__proto__', 'safe')
    setFile(files, '__proto__', protoFile)
    setFile(files, 'assets/sprites/Fox', fromText('Fox', 'file-blocking-dir'))
    setFile(files, 'Fox.spx/child.txt', fromText('child.txt', 'dir-blocking-file'))

    expect(getFile(files, '__proto__')).toBe(protoFile)
    expect(Object.getPrototypeOf(files)).toBe(Object.prototype)

    const { occupiedFiles, occupiedDirs } = indexOccupiedPaths(files)
    expect(findPathConflict(occupiedFiles, occupiedDirs, '__proto__')).toBe('__proto__')
    expect(findPathConflict(occupiedFiles, occupiedDirs, 'assets/sprites/Fox/index.json')).toBe('assets/sprites/Fox')
    expect(findPathConflict(occupiedFiles, occupiedDirs, 'Fox.spx')).toBe('Fox.spx')

    // Falls back to ownerDir when an intermediate subdir is blocked by a file.
    occupiedFiles.add('assets/sprites/Cat/art')
    expect(allocateFreePath(occupiedFiles, occupiedDirs, 'assets/sprites/Cat/art/a.png', 'assets/sprites/Cat')).toBe(
      'assets/sprites/Cat/a.png'
    )
  })
})

describe('source', () => {
  it('validates strict UTF-8 and rejects duplicate decoded JSON keys', async () => {
    const badUtf8 = new File('bad.json', async () => new Uint8Array([0xff, 0xfe]).buffer)
    await expect(parseJsonFile(badUtf8)).rejects.toThrow('Invalid UTF-8')

    expect(() => assertNoDuplicateJsonKeys('{"a":1,"\\u0061":2}', 'dup.json')).toThrow('Duplicate JSON key "a"')
    expect(() => assertNoDuplicateJsonKeys('{"nested":{"x":1,"x":2}}', 'dup.json')).toThrow('Duplicate JSON key "x"')
    expect(() => assertNoDuplicateJsonKeys('{"a":{"k":1},"b":{"k":2}}', 'ok.json')).not.toThrow()
  })

  it('reuses original bytes when unchanged or reverted and patches only semantic diffs', async () => {
    const rawText = '{\r\n  "x": 5e0,\r\n  "nested": { "a": 1, "extra": true },\r\n  "unknown": 42\r\n}\r\n'
    const file = fromText('index.json', rawText)
    const parsed = await parseJsonFile(file)
    const source = new JsonSource(parsed.raw, { x: 5, y: 0, nested: { a: 1 } }, parsed.rawFile, parsed.format)

    // Unchanged -> returns exact original File instance
    expect(source.emitFile('index.json', { x: 5, y: 0, nested: { a: 1 } })).toBe(file)

    // Semantic edit on x -> omitted y stays omitted, nested extra & unknown survive, CRLF preserved
    const edited = source.emitFile('index.json', { x: 8, y: 0, nested: { a: 2 } })
    expect(edited).not.toBe(file)
    const editedText = await toText(edited)
    expect(editedText).toContain('\r\n')
    expect(JSON.parse(editedText)).toEqual({
      x: 8,
      nested: { a: 2, extra: true },
      unknown: 42
    })

    // Manual revert back to baseline -> restores original file including 5e0
    const reverted = source.emitFile('index.json', { x: 5, y: 0, nested: { a: 1 } })
    expect(reverted).toBe(file)
    expect(await toText(reverted)).toBe(rawText)

    // Direct patchJsonObject preserves unknown keys at every level
    expect(patchJsonObject({ a: 1, ext: 'keep' }, { a: 1, b: 0 }, { a: 2, b: 0 })).toEqual({ a: 2, ext: 'keep' })
  })

  it('distinguishes absent vs empty text files and preserves original bytes', async () => {
    const absent = await TextSource.load(null)
    expect(absent.export('Hero.spx', '')).toBeNull()
    expect(await toText(absent.export('Hero.spx', 'say "hi"')!)).toBe('say "hi"')

    const emptyFile = fromText('Hero.spx', '')
    const empty = await TextSource.load(emptyFile)
    expect(empty.export('Hero.spx', '')).toBe(emptyFile)

    const crlfBom = fromText('Hero.spx', '\uFEFFonStart => {}\r\n')
    const existing = await TextSource.load(crlfBom)
    // Editor sees clean text without BOM while unchanged export preserves exact original BOM + CRLF bytes.
    expect(existing.baseline).toBe('onStart => {}\r\n')
    const exported = existing.export('Hero.spx', existing.baseline)
    expect(exported).toBe(crlfBom)
    expect(new Uint8Array(await exported!.arrayBuffer()).slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]))
  })
})

describe('project-io', () => {
  it('separates FileSlot identity from File reference identity and preserves intra-copy sharing', () => {
    const sharedLazy = new File(
      'a.png',
      vi.fn(async () => new Uint8Array([1, 2, 3]).buffer)
    )
    const input = new ProjectInput({
      'assets/sprites/Hero/a.png': sharedLazy,
      'assets/sprites/Hero/b.png': sharedLazy,
      'assets/sprites/Hero/README.md': fromText('README.md', 'notes'),
      'assets/sounds/Bell/A.MP3': fromText('A.MP3', 'unrelated')
    })

    // Same path -> same FileSlot; different path with same lazy File -> distinct FileSlots
    const a1 = input.claimMedia('assets/sprites/Hero', './a.png')
    const a2 = input.claimMedia('assets/sprites/Hero', 'a.png')
    const b1 = input.claimMedia('assets/sprites/Hero', 'b.png')
    expect(a1.origin.slot).toBe(a2.origin.slot)
    expect(a1.origin.slot).not.toBe(b1.origin.slot)

    // listResourceDirs ignores directories without index.json
    expect(input.listResourceDirs('assets/sounds')).toEqual([])
    expect(Object.keys(input.unclaimed()).sort()).toEqual(['assets/sounds/Bell/A.MP3', 'assets/sprites/Hero/README.md'])

    // Cloning remaps slots within the copy while isolating from the original
    const cloneMap = new Map<FileSlot, FileSlot>()
    const ca1 = cloneMediaOrigin(a1.origin, sharedLazy, cloneMap)!
    const ca2 = cloneMediaOrigin(a2.origin, sharedLazy, cloneMap)!
    expect(ca1.slot).toBe(ca2.slot)
    expect(ca1.slot).not.toBe(a1.origin.slot)

    // Planning never reads media bytes and protects unclaimed paths
    const planner = new MediaPlanner()
    planner.protectFiles(input.unclaimed())
    planner.addMedia({
      id: 'a1',
      file: sharedLazy,
      origin: a1.origin,
      ownerDir: 'assets/sprites/Hero',
      preferredName: 'a.png'
    })
    planner.addMedia({
      id: 'a2',
      file: sharedLazy,
      origin: a2.origin,
      ownerDir: 'assets/sprites/Hero',
      preferredName: 'a.png'
    })
    planner.addMedia({
      id: 'ca1',
      file: sharedLazy,
      origin: ca1,
      ownerDir: 'assets/sprites/Hero2',
      preferredName: 'a.png'
    })
    planner.addMedia({
      id: 'ca2',
      file: sharedLazy,
      origin: ca2,
      ownerDir: 'assets/sprites/Hero2',
      preferredName: 'a.png'
    })
    planner.plan()

    expect(planner.getRelativePath('a1')).toBe('./a.png')
    expect(planner.getRelativePath('a2')).toBe('a.png')
    // Cloned uses preserve original relative spelling when it resolves to the same allocated file.
    expect(planner.getRelativePath('ca1')).toBe('./a.png')
    expect(planner.getRelativePath('ca2')).toBe('a.png')
    expect(() => planner.reserveRequired('assets/sounds/Bell/A.MP3')).toThrow(PathConflictError)
  })
})
