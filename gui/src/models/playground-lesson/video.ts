import { nanoid } from 'nanoid'
import { reactive } from 'vue'
import { z } from 'zod'

import { extname, join } from '@/utils/path'
import type { File, Files } from '@/models/common/file'
import { FileSlot, MediaPlanner, ProjectInput, cloneMediaOrigin, type MediaOrigin } from '@/models/common/project-io'
import { preferredMediaFilename } from '@/models/common/project-path'
import { JsonSource, emitJsonConfig, parseJsonFile, recallRuntimeId, rememberRuntimeId } from '@/models/common/source'

import { validateVideoName } from './asset-name'
import type { PlaygroundLessonProject } from './project'

export type VideoInits = {
  id?: string
}

const rawVideoConfigSchema = z.object({
  /** Stable editor ID for this video. The editor assigns one when omitted. */
  builder_id: z.string().optional(),
  /** Path to the video file, resolved from this resource's directory. */
  path: z.string(),
  /** Video frame width in pixels, when known. */
  width: z.number().optional().catch(undefined),
  /** Video frame height in pixels, when known. */
  height: z.number().optional().catch(undefined)
})
export type RawVideoConfig = z.infer<typeof rawVideoConfigSchema>

type VideoOrigins = {
  persistedId: string | null
  jsonSource: JsonSource<RawVideoConfig> | null
  mediaOrigin: MediaOrigin | null
}

export const videoAssetPath = 'assets/videos'
const videoConfigFileName = 'index.json'

export function getVideoAssetPath(name: string) {
  return join(videoAssetPath, name)
}

export function getVideoConfigPath(name: string) {
  return join(getVideoAssetPath(name), videoConfigFileName)
}

export class Video {
  /** Editor identity preserved when the resource is renamed. */
  id: string
  private persistedId: string | null

  /** Owning lesson, or null while the resource is detached. */
  _project: PlaygroundLessonProject | null = null
  setProject(project: PlaygroundLessonProject | null) {
    this._project = project
  }

  /** Unique name for this video within the lesson’s video collection. */
  name: string
  setName(name: string) {
    const error = validateVideoName(name, this._project)
    if (error != null) throw new Error(`invalid video name ${name}: ${error.en}`)
    if (name !== this.name) {
      this._project?.assertRequiredPathsAvailable([getVideoConfigPath(name)])
    }
    this.name = name
  }

  /** Video width in pixels, or null when unknown. */
  width: number | null = null
  /** Video height in pixels, or null when unknown. */
  height: number | null = null

  get aspectRatio() {
    return this.width != null && this.height != null ? this.width / this.height : null
  }

  setDimensions(width: number | null, height: number | null) {
    const valid = isValidVideoDimensions(width, height)
    this.width = valid ? width : null
    this.height = valid ? height : null
    if (valid) this.file.meta.videoSize = { width: width!, height: height! }
  }

  /** The source file for this video. */
  file!: File
  setFile(file: File) {
    this.file = file
    const size = file.meta.videoSize
    this.setDimensions(size?.width ?? null, size?.height ?? null)
  }

  private readonly jsonSource: JsonSource<RawVideoConfig> | null
  private readonly mediaOrigin: MediaOrigin | null

  constructor(name: string, file: File, inits?: VideoInits, origins?: VideoOrigins) {
    this.id = origins?.persistedId ?? inits?.id ?? nanoid()
    this.persistedId = origins != null ? origins.persistedId : inits?.id ?? null
    this.name = name
    this.jsonSource = origins?.jsonSource ?? null
    this.mediaOrigin = origins?.mediaOrigin ?? null
    this.setFile(file)
    return reactive(this) as this
  }

  clone(preserveId = false, cloneMap = new Map<FileSlot, FileSlot>()): Video {
    const copy = new Video(
      this.name,
      this.file,
      { id: preserveId ? this.id : undefined },
      {
        persistedId: preserveId ? this.persistedId : null,
        jsonSource: this.jsonSource?.clone() ?? null,
        mediaOrigin: cloneMediaOrigin(this.mediaOrigin, this.file, cloneMap)
      }
    )
    copy.setDimensions(this.width, this.height)
    return copy
  }

  static async load(name: string, filesOrInput: Files | ProjectInput, signal?: AbortSignal) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const pathPrefix = getVideoAssetPath(name)
    const configFile = input.claimFile(join(pathPrefix, videoConfigFileName))
    if (configFile == null) return null
    const parsed = await parseJsonFile(configFile, signal)
    const { builder_id: rawId, path, width, height } = rawVideoConfigSchema.parse(parsed.raw)
    const { file, origin: mediaOrigin } = input.claimMedia(pathPrefix, path)
    const validDims = isValidVideoDimensions(width, height)
    if (file.meta.videoSize == null && validDims) {
      file.meta.videoSize = { width: width!, height: height! }
    }
    const persistedId = rawId ?? null
    const runtimeId = persistedId ?? recallRuntimeId(configFile, 'video')
    const baseline: RawVideoConfig = {
      path,
      builder_id: persistedId ?? undefined,
      width: validDims ? width : undefined,
      height: validDims ? height : undefined
    }
    const jsonSource = new JsonSource(parsed.raw, baseline, parsed.rawFile, parsed.format)
    const video = new Video(name, file, { id: runtimeId }, { persistedId, jsonSource, mediaOrigin })
    // Ensure loaded dimensions match config (not a stale file.meta.videoSize from elsewhere).
    video.width = validDims ? width! : null
    video.height = validDims ? height! : null
    return video
  }

  static async loadAll(filesOrInput: Files | ProjectInput, signal?: AbortSignal) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const names = input.listResourceDirs(videoAssetPath, videoConfigFileName)
    const videos = (await Promise.all(names.map((name) => Video.load(name, input, signal)))).filter(
      (video): video is Video => video != null
    )
    return videos
  }

  private get mediaUseId() {
    return `lesson-video:${this.id}`
  }

  collectMedia(planner: MediaPlanner) {
    const assetPath = getVideoAssetPath(this.name)
    planner.reserveRequired(join(assetPath, videoConfigFileName))
    planner.addMedia({
      id: this.mediaUseId,
      file: this.file,
      origin: this.mediaOrigin,
      ownerDir: assetPath,
      preferredName: preferredMediaFilename(this.file.name, `video${extname(this.file.name)}`)
    })
  }

  exportConfigFiles(planner: MediaPlanner): Files {
    const assetPath = getVideoAssetPath(this.name)
    const path = planner.getRelativePath(this.mediaUseId)
    const hasDims = isValidVideoDimensions(this.width, this.height)
    const config: RawVideoConfig = {
      path,
      builder_id: this.persistedId ?? undefined,
      width: hasDims ? this.width! : undefined,
      height: hasDims ? this.height! : undefined
    }
    const configFile = emitJsonConfig(videoConfigFileName, this.jsonSource, config)
    rememberRuntimeId(configFile, 'video', this.id)
    return {
      [join(assetPath, videoConfigFileName)]: configFile
    }
  }

  export(): Files {
    const planner = new MediaPlanner()
    this.collectMedia(planner)
    planner.plan()
    return planner.buildFiles(this.exportConfigFiles(planner))
  }
}

function isValidVideoDimensions(width: number | null | undefined, height: number | null | undefined) {
  return (
    typeof width === 'number' &&
    Number.isInteger(width) &&
    width > 0 &&
    typeof height === 'number' &&
    Number.isInteger(height) &&
    height > 0
  )
}
