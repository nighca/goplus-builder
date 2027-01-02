import { reactive } from 'vue'
import { nanoid } from 'nanoid'

import { extname, join } from '@/utils/path'
import { createFileWithWebUrl } from '../common/cloud/file'
import { File, type Files } from '../common/file'
import { MediaPlanner, ProjectInput, type MediaOrigin } from '../common/project-io'
import {
  JsonSource,
  emitJsonConfig,
  parseJsonFile,
  recallRuntimeId,
  rememberRuntimeId,
  type JsonObject
} from '../common/source'
import { validateFontName } from './common/asset-name'

export const fontAssetPath = 'assets/fonts'
const fontConfigFileName = 'index.json'

export function getFontAssetPath(name: string) {
  return join(fontAssetPath, name)
}

export function getFontConfigPath(name: string) {
  return join(getFontAssetPath(name), fontConfigFileName)
}

type RawFontFaceConfig = {
  path?: string
}

type RawFontConfig = {
  builder_id?: string
  faces?: RawFontFaceConfig[]
}

type FontOrigins = {
  id?: string
  persistedId: string | null
  jsonSource: JsonSource<RawFontConfig> | null
  faceSource: JsonSource<RawFontFaceConfig> | null
  mediaOrigin: MediaOrigin | null
}

export class FontFamily {
  readonly id: string
  private readonly persistedId: string | null
  name: string
  file: File

  private readonly jsonSource: JsonSource<RawFontConfig> | null
  private readonly faceSource: JsonSource<RawFontFaceConfig> | null
  private readonly mediaOrigin: MediaOrigin | null

  constructor(name: string, file: File, origins?: FontOrigins) {
    const err = validateFontName(name)
    if (err != null) throw new Error(`invalid font family name ${name}: ${err.en}`)
    this.id = origins?.persistedId ?? origins?.id ?? nanoid()
    this.persistedId = origins?.persistedId ?? null
    this.name = name
    this.file = file
    this.jsonSource = origins?.jsonSource ?? null
    this.faceSource = origins?.faceSource ?? null
    this.mediaOrigin = origins?.mediaOrigin ?? null
    return reactive(this) as this
  }

  static async load(name: string, filesOrInput: Files | ProjectInput) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const err = validateFontName(name)
    if (err != null) throw new Error(`invalid font family name ${name}: ${err.en}`)
    const prefix = getFontAssetPath(name)
    const configFile = input.claimFile(join(prefix, fontConfigFileName))
    if (configFile == null) throw new Error(`font configuration not found for ${name}`)
    const parsed = await parseJsonFile(configFile)
    const config = parsed.raw as RawFontConfig
    if (config.faces?.length !== 1) throw new Error(`font family ${name} must have exactly one face`)
    const rawFace = config.faces[0]
    const path = rawFace?.path
    if (path == null) throw new Error(`font file path not found for ${name}`)
    const { file, origin: mediaOrigin } = input.claimMedia(prefix, path)
    const persistedId = typeof config.builder_id === 'string' ? config.builder_id : null
    const runtimeId = persistedId ?? recallRuntimeId(configFile, 'font')
    const faceBaseline: RawFontFaceConfig = { path }
    const faceSource = new JsonSource(rawFace as JsonObject, faceBaseline)
    const baseline: RawFontConfig = {
      builder_id: persistedId ?? undefined,
      faces: [rawFace]
    }
    const jsonSource = new JsonSource(parsed.raw, baseline, parsed.rawFile, parsed.format)
    return new FontFamily(name, file, {
      id: runtimeId,
      persistedId,
      jsonSource,
      faceSource,
      mediaOrigin
    })
  }

  static async loadAll(filesOrInput: Files | ProjectInput) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const names = input.listResourceDirs(fontAssetPath, fontConfigFileName)
    return Promise.all(names.map((name) => FontFamily.load(name, input)))
  }

  private get mediaUseId() {
    return `font:${this.id}`
  }

  collectMedia(planner: MediaPlanner) {
    const prefix = getFontAssetPath(this.name)
    planner.reserveRequired(join(prefix, fontConfigFileName))
    planner.addMedia({
      id: this.mediaUseId,
      file: this.file,
      origin: this.mediaOrigin,
      ownerDir: prefix,
      preferredName: `font${extname(this.file.name)}`
    })
  }

  exportConfigFiles(planner: MediaPlanner): Files {
    const prefix = getFontAssetPath(this.name)
    const path = planner.getRelativePath(this.mediaUseId)
    const facePatched = this.faceSource != null ? this.faceSource.patch({ path }) : { value: { path }, changed: true }
    const config: RawFontConfig = {
      builder_id: this.persistedId ?? undefined,
      faces: [facePatched.value as RawFontFaceConfig]
    }
    const configFile = emitJsonConfig(fontConfigFileName, this.jsonSource, config)
    rememberRuntimeId(configFile, 'font', this.id)
    return {
      [join(prefix, fontConfigFileName)]: configFile
    }
  }

  export(): Files {
    const planner = new MediaPlanner()
    this.collectMedia(planner)
    planner.plan()
    return planner.buildFiles(this.exportConfigFiles(planner))
  }
}

export const basicChineseFontFamilyName = 'basic-chinese'

const basicChineseFontUrl = new URL('../../assets/fonts/basic-chinese/basic-chinese.ttf', import.meta.url).href

export function createBasicChineseFontFamily() {
  return new FontFamily(basicChineseFontFamilyName, createFileWithWebUrl(basicChineseFontUrl, 'basic-chinese.ttf'))
}
