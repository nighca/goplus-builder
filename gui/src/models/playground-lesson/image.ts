import { nanoid } from 'nanoid'
import { reactive } from 'vue'
import { z } from 'zod'

import { extname, join } from '@/utils/path'
import type { File, Files } from '@/models/common/file'
import { FileSlot, MediaPlanner, ProjectInput, cloneMediaOrigin, type MediaOrigin } from '@/models/common/project-io'
import { preferredMediaFilename } from '@/models/common/project-path'
import { JsonSource, emitJsonConfig, parseJsonFile, recallRuntimeId, rememberRuntimeId } from '@/models/common/source'

import { validateImageName } from './asset-name'
import type { PlaygroundLessonProject } from './project'

export type ImageInits = {
  id?: string
}

const rawImageConfigSchema = z.object({
  /** Stable editor ID for this image. The editor assigns one when omitted. */
  builder_id: z.string().optional(),
  /** Path to the image file, resolved from this resource's directory. */
  path: z.string()
})
export type RawImageConfig = z.infer<typeof rawImageConfigSchema>

type ImageOrigins = {
  persistedId: string | null
  jsonSource: JsonSource<RawImageConfig> | null
  mediaOrigin: MediaOrigin | null
}

export const imageAssetPath = 'assets/images'
const imageConfigFileName = 'index.json'

export function getImageAssetPath(name: string) {
  return join(imageAssetPath, name)
}

export function getImageConfigPath(name: string) {
  return join(getImageAssetPath(name), imageConfigFileName)
}

export class Image {
  /** Editor identity preserved when the resource is renamed. */
  id: string
  private persistedId: string | null

  /** Owning lesson, or null while the resource is detached. */
  _project: PlaygroundLessonProject | null = null
  setProject(project: PlaygroundLessonProject | null) {
    this._project = project
  }

  /** Unique name for this image within the lesson’s image collection. */
  name: string
  setName(name: string) {
    const error = validateImageName(name, this._project)
    if (error != null) throw new Error(`invalid image name ${name}: ${error.en}`)
    if (name !== this.name) {
      this._project?.assertRequiredPathsAvailable([getImageConfigPath(name)])
    }
    this.name = name
  }

  /** The source file for this image. */
  file: File
  setFile(file: File) {
    this.file = file
  }

  private readonly jsonSource: JsonSource<RawImageConfig> | null
  private readonly mediaOrigin: MediaOrigin | null

  constructor(name: string, file: File, inits?: ImageInits, origins?: ImageOrigins) {
    this.id = origins?.persistedId ?? inits?.id ?? nanoid()
    this.persistedId = origins != null ? origins.persistedId : inits?.id ?? null
    this.name = name
    this.file = file
    this.jsonSource = origins?.jsonSource ?? null
    this.mediaOrigin = origins?.mediaOrigin ?? null
    return reactive(this) as this
  }

  clone(preserveId = false, cloneMap = new Map<FileSlot, FileSlot>()): Image {
    return new Image(
      this.name,
      this.file,
      { id: preserveId ? this.id : undefined },
      {
        persistedId: preserveId ? this.persistedId : null,
        jsonSource: this.jsonSource?.clone() ?? null,
        mediaOrigin: cloneMediaOrigin(this.mediaOrigin, this.file, cloneMap)
      }
    )
  }

  static async load(name: string, filesOrInput: Files | ProjectInput, signal?: AbortSignal) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const pathPrefix = getImageAssetPath(name)
    const configFile = input.claimFile(join(pathPrefix, imageConfigFileName))
    if (configFile == null) return null
    const parsed = await parseJsonFile(configFile, signal)
    const { builder_id: rawId, path } = rawImageConfigSchema.parse(parsed.raw)
    const { file, origin: mediaOrigin } = input.claimMedia(pathPrefix, path)
    const persistedId = rawId ?? null
    const runtimeId = persistedId ?? recallRuntimeId(configFile, 'image')
    const baseline: RawImageConfig = {
      path,
      builder_id: persistedId ?? undefined
    }
    const jsonSource = new JsonSource(parsed.raw, baseline, parsed.rawFile, parsed.format)
    return new Image(name, file, { id: runtimeId }, { persistedId, jsonSource, mediaOrigin })
  }

  static async loadAll(filesOrInput: Files | ProjectInput, signal?: AbortSignal) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const names = input.listResourceDirs(imageAssetPath, imageConfigFileName)
    const images = (await Promise.all(names.map((name) => Image.load(name, input, signal)))).filter(
      (image): image is Image => image != null
    )
    return images
  }

  private get mediaUseId() {
    return `lesson-image:${this.id}`
  }

  collectMedia(planner: MediaPlanner) {
    const assetPath = getImageAssetPath(this.name)
    planner.reserveRequired(join(assetPath, imageConfigFileName))
    planner.addMedia({
      id: this.mediaUseId,
      file: this.file,
      origin: this.mediaOrigin,
      ownerDir: assetPath,
      preferredName: preferredMediaFilename(this.file.name, `image${extname(this.file.name)}`)
    })
  }

  exportConfigFiles(planner: MediaPlanner): Files {
    const assetPath = getImageAssetPath(this.name)
    const path = planner.getRelativePath(this.mediaUseId)
    const config: RawImageConfig = {
      path,
      builder_id: this.persistedId ?? undefined
    }
    const configFile = emitJsonConfig(imageConfigFileName, this.jsonSource, config)
    rememberRuntimeId(configFile, 'image', this.id)
    return {
      [join(assetPath, imageConfigFileName)]: configFile
    }
  }

  export(): Files {
    const planner = new MediaPlanner()
    this.collectMedia(planner)
    planner.plan()
    return planner.buildFiles(this.exportConfigFiles(planner))
  }
}
