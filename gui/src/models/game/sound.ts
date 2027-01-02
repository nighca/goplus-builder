import { reactive } from 'vue'
import { extname, join } from '@/utils/path'
import { adaptAudio } from '@/utils/spx'
import { Disposable } from '@/utils/disposable'
import { File, type Files } from '../common/file'
import { FileSlot, MediaPlanner, ProjectInput, cloneMediaOrigin, type MediaOrigin } from '../common/project-io'
import { preferredMediaFilename } from '../common/project-path'
import {
  JsonSource,
  emitJsonConfig,
  parseJsonFile,
  recallRuntimeId,
  rememberRuntimeId,
  type JsonObject
} from '../common/source'
import { getSoundName, validateSoundName } from './common/asset-name'
import type { AssetMetadata } from './common/asset'
import type { GameProject } from './project'
import { nanoid } from 'nanoid'

export type SoundInits = {
  id?: string
  rate?: number
  sampleCount?: number
  assetMetadata?: AssetMetadata
  /** Additional config not recognized by builder */
  extraConfig?: object
}

export type RawSoundConfig = Omit<SoundInits, 'id' | 'assetMetadata' | 'extraConfig'> & {
  builder_id?: string
  builder_assetMetadata?: AssetMetadata
  path?: string
}

type SoundOrigins = {
  persistedId: string | null
  jsonSource: JsonSource<RawSoundConfig> | null
  mediaOrigin: MediaOrigin | null
}

export const soundAssetPath = 'assets/sounds'
export const soundConfigFileName = 'index.json'

export function getSoundAssetPath(name: string) {
  return join(soundAssetPath, name)
}

export function getSoundConfigPath(name: string) {
  return join(getSoundAssetPath(name), soundConfigFileName)
}

export type SoundExportLoadOptions = {
  includeId?: boolean
  includeAssetMetadata?: boolean
}

export class Sound extends Disposable {
  id: string
  persistedId: string | null

  _project: GameProject | null = null
  setProject(project: GameProject | null) {
    this._project = project
  }

  name: string
  setName(name: string) {
    const err = validateSoundName(name, this._project)
    if (err != null) throw new Error(`invalid name ${name}: ${err.en}`)
    if (name !== this.name) {
      this._project?.assertRequiredPathsAvailable([getSoundConfigPath(name)], this)
    }
    this.name = name
  }

  file: File
  setFile(file: File) {
    this.file = file
  }

  rate: number
  setRate(rate: number) {
    this.rate = rate
  }

  sampleCount: number
  setSampleCount(sampleCount: number) {
    this.sampleCount = sampleCount
  }

  assetMetadata: AssetMetadata | null
  setAssetMetadata(metadata: AssetMetadata | null) {
    this.assetMetadata = metadata
  }

  extraConfig: object
  setExtraConfig(extraConfig: object) {
    this.extraConfig = extraConfig
  }

  private readonly jsonSource: JsonSource<RawSoundConfig> | null
  private readonly mediaOrigin: MediaOrigin | null

  constructor(name: string, file: File, inits?: SoundInits, origins?: SoundOrigins) {
    super()
    this.name = name
    this.file = file
    this.rate = inits?.rate ?? 0
    this.sampleCount = inits?.sampleCount ?? 0
    this.id = origins?.persistedId ?? inits?.id ?? nanoid()
    this.persistedId = origins != null ? origins.persistedId : inits?.id ?? null
    this.assetMetadata = inits?.assetMetadata ?? null
    this.extraConfig = inits?.extraConfig ?? {}
    this.jsonSource = origins?.jsonSource ?? null
    this.mediaOrigin = origins?.mediaOrigin ?? null
    return reactive(this) as this
  }

  /**
   * Create instance with default inits
   * NOTE: the "default" means default behavior for builder, not the default behavior of spx
   */
  static async create(nameBase: string, file: File, inits?: SoundInits) {
    const adaptedFile = await adaptAudio(file)
    return new Sound(getSoundName(null, nameBase), adaptedFile, inits)
  }

  static async load(
    name: string,
    filesOrInput: Files | ProjectInput,
    { includeId = true, includeAssetMetadata = true }: SoundExportLoadOptions = {}
  ) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const pathPrefix = getSoundAssetPath(name)
    const configFile = input.claimFile(join(pathPrefix, soundConfigFileName))
    if (configFile == null) return null
    const parsed = await parseJsonFile(configFile)
    const {
      builder_id: rawId,
      builder_assetMetadata: metadata,
      path,
      rate = 0,
      sampleCount = 0,
      ...extraConfig
    } = parsed.raw as RawSoundConfig & JsonObject
    if (path == null) throw new Error(`path expected for sound ${name}`)
    const { file, origin: mediaOrigin } = input.claimMedia(pathPrefix, path)
    const persistedId = includeId ? rawId ?? null : null
    const runtimeId = persistedId ?? recallRuntimeId(configFile, 'sound')
    const baseline: RawSoundConfig = {
      path,
      rate,
      sampleCount,
      builder_id: persistedId ?? undefined,
      builder_assetMetadata: includeAssetMetadata ? metadata : undefined
    }
    const jsonSource = new JsonSource(parsed.raw, baseline, parsed.rawFile, parsed.format)
    return new Sound(
      name,
      file,
      {
        id: runtimeId,
        rate,
        sampleCount,
        assetMetadata: includeAssetMetadata ? metadata : undefined,
        extraConfig
      },
      { persistedId, jsonSource, mediaOrigin }
    )
  }

  clone(preserveId = false, cloneMap = new Map<FileSlot, FileSlot>()) {
    return new Sound(
      this.name,
      this.file,
      {
        id: preserveId ? this.id : undefined,
        rate: this.rate,
        sampleCount: this.sampleCount,
        assetMetadata: this.assetMetadata ?? undefined,
        extraConfig: { ...this.extraConfig }
      },
      {
        persistedId: preserveId ? this.persistedId : null,
        jsonSource: this.jsonSource?.clone() ?? null,
        mediaOrigin: cloneMediaOrigin(this.mediaOrigin, this.file, cloneMap)
      }
    )
  }

  static async loadAll(filesOrInput: Files | ProjectInput, options?: SoundExportLoadOptions) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const soundNames = input.listResourceDirs(soundAssetPath, soundConfigFileName)
    const sounds = (
      await Promise.all(
        soundNames.map(async (soundName) => {
          const sound = await Sound.load(soundName, input, options)
          if (sound == null) console.warn('failed to load sound:', soundName)
          return sound
        })
      )
    ).filter((s): s is Sound => s != null)
    return sounds
  }

  private get mediaUseId() {
    return `sound:${this.id}`
  }

  collectMedia(planner: MediaPlanner) {
    const assetPath = getSoundAssetPath(this.name)
    planner.reserveRequired(join(assetPath, soundConfigFileName))
    planner.addMedia({
      id: this.mediaUseId,
      file: this.file,
      origin: this.mediaOrigin,
      ownerDir: assetPath,
      preferredName: preferredMediaFilename(this.file.name, `sound${extname(this.file.name)}`)
    })
  }

  exportConfigFiles(
    planner: MediaPlanner,
    {
      includeId = true,
      includeAssetMetadata = true,
      forcePersistId = false
    }: SoundExportLoadOptions & { forcePersistId?: boolean } = {}
  ): Files {
    const assetPath = getSoundAssetPath(this.name)
    const path = planner.getRelativePath(this.mediaUseId)
    const effectiveId = includeId ? this.persistedId ?? (forcePersistId ? this.id : undefined) : undefined
    const config: RawSoundConfig = {
      rate: this.rate,
      sampleCount: this.sampleCount,
      path,
      builder_id: effectiveId,
      builder_assetMetadata: includeAssetMetadata ? this.assetMetadata ?? undefined : undefined
    }
    const configFile =
      this.jsonSource != null
        ? emitJsonConfig(soundConfigFileName, this.jsonSource, config)
        : emitJsonConfig(soundConfigFileName, null, {
            ...this.extraConfig,
            ...config,
            builder_id: includeId ? this.persistedId ?? this.id : undefined
          })
    rememberRuntimeId(configFile, 'sound', this.id)
    return {
      [join(assetPath, soundConfigFileName)]: configFile
    }
  }

  // config is included in files
  export(options: SoundExportLoadOptions = {}): Files {
    const planner = new MediaPlanner()
    this.collectMedia(planner)
    planner.plan()
    return planner.buildFiles(this.exportConfigFiles(planner, options))
  }
}
