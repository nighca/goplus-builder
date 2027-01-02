import { cloneDeep, isEqual, isPlainObject } from 'lodash'
import { markRaw } from 'vue'
import { fromText, type File } from './file'

export type JsonObject = Record<string, unknown>

export type JsonFormat = Readonly<{
  indent: string
  newline: string
  trailingNewline: boolean
}>

const defaultJsonFormat: JsonFormat = {
  indent: '  ',
  newline: '\n',
  trailingNewline: true
}

const utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true })

/** Decode file bytes as strict UTF-8 (rejecting invalid byte sequences). */
export async function readStrictUtf8(file: File, signal?: AbortSignal): Promise<string> {
  const ab = await file.arrayBuffer(signal)
  try {
    return utf8StrictDecoder.decode(ab)
  } catch {
    throw new Error(`Invalid UTF-8 in "${file.name}"`)
  }
}

/**
 * Reject duplicate decoded object keys in RFC 8259 JSON text.
 * Runs in a single linear pass before `JSON.parse` so duplicate keys never silently overwrite.
 */
export function assertNoDuplicateJsonKeys(text: string, label: string): void {
  const len = text.length
  let i = 0
  type Frame = { type: 'object'; keys: Set<string>; expectKey: boolean } | { type: 'array' }
  const stack: Frame[] = []

  const skipWs = () => {
    while (i < len) {
      const ch = text.charCodeAt(i)
      if (ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d) i++
      else break
    }
  }

  const readString = (): string => {
    const start = i
    i++ // opening quote
    while (i < len) {
      const ch = text.charCodeAt(i)
      if (ch === 0x5c) {
        i += 2
        continue
      }
      if (ch === 0x22) {
        i++
        return JSON.parse(text.slice(start, i)) as string
      }
      i++
    }
    throw new Error(`Unterminated JSON string in "${label}"`)
  }

  while (i < len) {
    skipWs()
    if (i >= len) break
    const ch = text[i]
    const top = stack[stack.length - 1]

    if (ch === '{') {
      if (top != null && top.type === 'object') top.expectKey = false
      stack.push({ type: 'object', keys: new Set(), expectKey: true })
      i++
    } else if (ch === '}') {
      stack.pop()
      i++
    } else if (ch === '[') {
      if (top != null && top.type === 'object') top.expectKey = false
      stack.push({ type: 'array' })
      i++
    } else if (ch === ']') {
      stack.pop()
      i++
    } else if (ch === ',') {
      if (top != null && top.type === 'object') top.expectKey = true
      i++
    } else if (ch === ':') {
      if (top != null && top.type === 'object') top.expectKey = false
      i++
    } else if (ch === '"') {
      const value = readString()
      if (top != null && top.type === 'object' && top.expectKey) {
        if (top.keys.has(value)) {
          throw new Error(`Duplicate JSON key "${value}" in "${label}"`)
        }
        top.keys.add(value)
        top.expectKey = false
      }
    } else {
      if (top != null && top.type === 'object') top.expectKey = false
      i++
    }
  }
}

function detectJsonFormat(text: string): JsonFormat {
  const newline = text.includes('\r\n') ? '\r\n' : '\n'
  const indentMatch = text.match(/\r?\n([ \t]+)"/)
  const hasNewline = text.trim().includes('\n')
  const indent = indentMatch != null ? indentMatch[1] : hasNewline ? '  ' : ''
  const trailingNewline = text.endsWith('\n')
  return { indent, newline, trailingNewline }
}

export function formatJson(value: JsonObject, format: JsonFormat = defaultJsonFormat): string {
  let content = JSON.stringify(value, null, format.indent)
  if (format.newline !== '\n') content = content.replaceAll('\n', format.newline)
  if (format.trailingNewline) content += format.newline
  return content
}

export type ParsedJsonFile = Readonly<{
  raw: JsonObject
  rawFile: File
  format: JsonFormat
}>

/** Parse a JSON config file with strict UTF-8, duplicate-key, and object-root validation. */
export async function parseJsonFile(file: File, signal?: AbortSignal): Promise<ParsedJsonFile> {
  const text = await readStrictUtf8(file, signal)
  assertNoDuplicateJsonKeys(text, file.name)
  const parsed: unknown = JSON.parse(text)
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in "${file.name}"`)
  }
  return {
    raw: parsed as JsonObject,
    rawFile: file,
    format: detectJsonFormat(text)
  }
}

/**
 * Recursively apply only semantic differences between `baseline` and `current` onto `raw`.
 * Untouched keys keep their original presence, omission, defaults, and unknown siblings.
 */
export function patchJsonObject(raw: JsonObject, baseline: JsonObject, current: JsonObject): JsonObject {
  const result: JsonObject = Object.assign({}, raw)
  const keys = new Set([...Object.keys(baseline), ...Object.keys(current)])
  for (const key of keys) {
    const before = baseline[key]
    const after = current[key]
    if (isEqual(before, after)) continue
    if (after === undefined) {
      delete result[key]
    } else if (isPlainObject(before) && isPlainObject(after) && isPlainObject(raw[key])) {
      result[key] = patchJsonObject(raw[key] as JsonObject, before as JsonObject, after as JsonObject)
    } else {
      result[key] = after
    }
  }
  return result
}

/**
 * Immutable source binding attached to a JSON-backed model or nested config object.
 * Never mutated during editing; travels with the object across renames, reorders, and clones.
 */
export class JsonSource<T extends JsonObject = JsonObject> {
  readonly raw: JsonObject
  readonly baseline: T
  readonly rawFile: File | null
  readonly format: JsonFormat | null

  constructor(raw: JsonObject, baseline: T, rawFile: File | null = null, format: JsonFormat | null = null) {
    this.raw = cloneDeep(raw)
    this.baseline = cloneDeep(baseline)
    this.rawFile = rawFile
    this.format = format
    markRaw(this)
  }

  /** Create a detached copy preserving unknown fields and baseline, without reusing the source file. */
  clone(): JsonSource<T> {
    return new JsonSource(this.raw, this.baseline, null, this.format)
  }

  /** Compute the patched JSON object and whether it semantically changed from `raw`. */
  patch(
    current: T,
    postPatch?: (draft: JsonObject, changedKeys: ReadonlySet<string>) => void
  ): {
    value: JsonObject
    changed: boolean
  } {
    if (isEqual(this.baseline, current)) {
      return { value: this.raw, changed: false }
    }
    const changedKeys = new Set<string>()
    for (const key of new Set([...Object.keys(this.baseline), ...Object.keys(current)])) {
      if (!isEqual(this.baseline[key], current[key])) changedKeys.add(key)
    }
    const draft = patchJsonObject(this.raw, this.baseline, current)
    postPatch?.(draft, changedKeys)
    return {
      value: draft,
      changed: !isEqual(draft, this.raw)
    }
  }

  /** Emit the original `rawFile` when unchanged, or a freshly serialized file when changed. */
  emitFile(
    fileName: string,
    current: T,
    postPatch?: (draft: JsonObject, changedKeys: ReadonlySet<string>) => void
  ): File {
    const { value, changed } = this.patch(current, postPatch)
    if (!changed && this.rawFile != null) return this.rawFile
    return fromText(fileName, formatJson(value, this.format ?? defaultJsonFormat))
  }
}

/** Emit a JSON config file using an optional `JsonSource`. */
export function emitJsonConfig<T extends JsonObject>(
  fileName: string,
  source: JsonSource<T> | null,
  current: T,
  postPatch?: (draft: JsonObject, changedKeys: ReadonlySet<string>) => void
): File {
  if (source != null) return source.emitFile(fileName, current, postPatch)
  const clean: JsonObject = {}
  for (const [key, value] of Object.entries(current)) {
    if (value !== undefined) clean[key] = value
  }
  return fromText(fileName, formatJson(clean, defaultJsonFormat))
}

/**
 * Immutable source binding for plain-text files (scripts, Markdown prompts, lesson code).
 * Distinguishes an absent file (`rawFile == null`) from an explicitly empty file (`rawFile != null`).
 */
export class TextSource {
  constructor(
    readonly baseline: string,
    readonly rawFile: File | null
  ) {
    markRaw(this)
  }

  static async load(file: File | null, signal?: AbortSignal): Promise<TextSource> {
    if (file == null) return new TextSource('', null)
    const text = await readStrictUtf8(file, signal)
    return new TextSource(text, file)
  }

  /** Reuse `rawFile` when text is unchanged (preserving absence, empty file, BOM, and line endings). */
  export(fileName: string, current: string, emitWhenNewAndEmpty = false): File | null {
    if (this.rawFile == null) {
      if (current === '' && !emitWhenNewAndEmpty) return null
      return fromText(fileName, current)
    }
    if (current === this.baseline) return this.rawFile
    return fromText(fileName, current)
  }
}

/**
 * Ephemeral in-memory map preserving runtime editor IDs across History undo/redo
 * when a config file omits `builder_id`. Never serialized to disk.
 */
const runtimeIdMap = new WeakMap<File, Map<string, string>>()

export function rememberRuntimeId(file: File, key: string, id: string): File {
  let map = runtimeIdMap.get(file)
  if (map == null) {
    map = new Map()
    runtimeIdMap.set(file, map)
  }
  map.set(key, id)
  return file
}

export function recallRuntimeId(file: File | null | undefined, key: string): string | undefined {
  if (file == null) return undefined
  return runtimeIdMap.get(file)?.get(key)
}
