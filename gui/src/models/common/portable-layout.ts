import { isPlainObject } from 'lodash'
import { markRaw } from 'vue'
import { extname } from '@/utils/path'
import { getExtFromMime } from '@/utils/file'
import { DefaultException } from '@/utils/exception'
import { isSupportedProjectType, type ProjectExtraSettings, type ProjectType } from '@/apis/project'
import {
  defaultProjectMetadata,
  type PortableMetaSource,
  type ProjectMetadata,
  type ProjectSerialized
} from '../project'
import type { File, Files } from './file'
import {
  PathConflictError,
  fileEntries,
  findPathConflict,
  getFile,
  indexOccupiedPaths,
  isValidPathSegment,
  setFile
} from './project-path'
import { JsonSource, TextSource, emitJsonConfig, parseJsonFile, type JsonObject } from './source'

const metadataFileName = 'builder-meta.json'
const thumbnailPrefix = 'builder-thumbnail.'
const aiDescriptionFileName = 'builder-ai-description.md'
const aiDescriptionHashFileName = 'builder-ai-description.hash'

type PortableMetaBaseline = {
  type: ProjectType
  displayName: string | undefined
  description: string | undefined
  instructions: string | undefined
  extraSettings: ProjectExtraSettings | undefined
}

function normalizeMetaBaseline(metadata: ProjectMetadata): PortableMetaBaseline {
  return {
    type: metadata.type,
    displayName: metadata.displayName === '' ? undefined : metadata.displayName,
    description: metadata.description === '' ? undefined : metadata.description,
    instructions: metadata.instructions === '' ? undefined : metadata.instructions,
    extraSettings: Object.keys(metadata.extraSettings).length === 0 ? undefined : metadata.extraSettings
  }
}

/** Older XBP archives and embedded games may omit the project type. */
export async function fromPortableLayout(
  input: Files,
  fallbackType?: ProjectType,
  signal?: AbortSignal
): Promise<ProjectSerialized> {
  const remaining: Files = {}
  let metaFile: File | null = null
  let thumbnailPath: string | null = null
  let thumbnailFile: File | null = null
  let aiDescFile: File | null = null
  let aiHashFile: File | null = null

  for (const [path, file] of fileEntries(input)) {
    if (path === metadataFileName) {
      metaFile = file
    } else if (path.startsWith(thumbnailPrefix) && !path.includes('/')) {
      const ext = path.slice(thumbnailPrefix.length)
      if (ext === '' || !isValidPathSegment(path) || thumbnailPath != null) {
        throw new Error(`Invalid or duplicate thumbnail "${path}"`)
      }
      thumbnailPath = path
      thumbnailFile = file
    } else if (path === aiDescriptionFileName) {
      aiDescFile = file
    } else if (path === aiDescriptionHashFileName) {
      aiHashFile = file
    } else {
      setFile(remaining, path, file)
    }
  }

  let rawMeta: JsonObject | null = null
  let parsedMeta = null
  if (metaFile != null) {
    parsedMeta = await parseJsonFile(metaFile, signal)
    rawMeta = parsedMeta.raw
  }

  const rawType = rawMeta?.type
  const candidateType = (typeof rawType === 'string' ? rawType : undefined) ?? fallbackType
  if (candidateType == null || !isSupportedProjectType(candidateType)) {
    throw new DefaultException({
      en: `The project type "${candidateType}" is not supported.`,
      zh: `该项目类型暂不支持：${candidateType}。`
    })
  }
  const type = candidateType as ProjectType

  const displayName =
    typeof rawMeta?.displayName === 'string' ? rawMeta.displayName : defaultProjectMetadata.displayName
  const description =
    typeof rawMeta?.description === 'string' ? rawMeta.description : defaultProjectMetadata.description
  const instructions =
    typeof rawMeta?.instructions === 'string' ? rawMeta.instructions : defaultProjectMetadata.instructions
  const extraSettings = isPlainObject(rawMeta?.extraSettings)
    ? (rawMeta!.extraSettings as ProjectExtraSettings)
    : defaultProjectMetadata.extraSettings

  const [aiDescriptionSource, aiDescriptionHashSource] = await Promise.all([
    TextSource.load(aiDescFile, signal),
    TextSource.load(aiHashFile, signal)
  ])

  const metadata: ProjectMetadata = {
    type,
    displayName,
    description,
    instructions,
    extraSettings,
    thumbnail: thumbnailFile,
    aiDescription: aiDescriptionSource.baseline,
    aiDescriptionHash: aiDescriptionHashSource.baseline
  }

  const metaSource =
    parsedMeta != null
      ? new JsonSource(parsedMeta.raw, normalizeMetaBaseline(metadata), parsedMeta.rawFile, parsedMeta.format)
      : null

  const portableMeta: PortableMetaSource = markRaw({
    metaSource,
    thumbnailPath,
    thumbnailFile,
    aiDescriptionSource,
    aiDescriptionHashSource
  })

  return { metadata, files: remaining, portableMeta }
}

/** Encode one project root, without reading any file bytes. */
export function toPortableLayout({ metadata, files, portableMeta }: ProjectSerialized): Files {
  const layout: Files = {}
  for (const [path, file] of fileEntries(files)) {
    setFile(layout, path, file)
  }

  const { occupiedFiles, occupiedDirs } = indexOccupiedPaths(layout)
  const writeReserved = (path: string, file: File) => {
    const conflict = findPathConflict(occupiedFiles, occupiedDirs, path)
    if (conflict != null) throw new PathConflictError(path, conflict)
    setFile(layout, path, file)
    occupiedFiles.add(path)
  }

  const metaFile = emitJsonConfig(metadataFileName, portableMeta?.metaSource ?? null, normalizeMetaBaseline(metadata))
  writeReserved(metadataFileName, metaFile)

  if (metadata.thumbnail != null) {
    let thumbPath: string
    if (
      portableMeta != null &&
      portableMeta.thumbnailPath != null &&
      metadata.thumbnail === portableMeta.thumbnailFile
    ) {
      thumbPath = portableMeta.thumbnailPath
    } else {
      const nameExt = extname(metadata.thumbnail.name)
      const mimeExt = getExtFromMime(metadata.thumbnail.type)
      const ext = nameExt.length > 1 && isValidPathSegment(nameExt) ? nameExt.slice(1) : mimeExt ?? 'jpg'
      thumbPath = `${thumbnailPrefix}${ext}`
    }
    writeReserved(thumbPath, metadata.thumbnail)
  }

  const aiDescFile =
    portableMeta != null
      ? portableMeta.aiDescriptionSource.export(aiDescriptionFileName, metadata.aiDescription)
      : metadata.aiDescription !== ''
        ? new TextSource('', null).export(aiDescriptionFileName, metadata.aiDescription)
        : null
  if (aiDescFile != null) writeReserved(aiDescriptionFileName, aiDescFile)

  const aiHashFile =
    portableMeta != null
      ? portableMeta.aiDescriptionHashSource.export(aiDescriptionHashFileName, metadata.aiDescriptionHash)
      : metadata.aiDescriptionHash !== ''
        ? new TextSource('', null).export(aiDescriptionHashFileName, metadata.aiDescriptionHash)
        : null
  if (aiHashFile != null) writeReserved(aiDescriptionHashFileName, aiHashFile)

  return layout
}

/** Check whether a content file path collides with reserved portable metadata files. */
export function isReservedPortablePath(path: string): boolean {
  return (
    path === metadataFileName ||
    path === aiDescriptionFileName ||
    path === aiDescriptionHashFileName ||
    (path.startsWith(thumbnailPrefix) && !path.includes('/'))
  )
}

export { getFile }
