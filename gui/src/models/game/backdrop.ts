import { reactive } from 'vue'
import { nanoid } from 'nanoid'
import { isSvgMimeType } from '@/utils/file'
import { encodeFilename, extname } from '@/utils/path'
import { adaptImg } from '@/utils/spx'
import { getImageSize, type File, type Files } from '../common/file'
import { FileSlot, MediaPlanner, ProjectInput, cloneMediaOrigin, type MediaOrigin } from '../common/project-io'
import { JsonSource, type JsonObject } from '../common/source'
import { ImageAsset } from './common/image-asset'
import { getBackdropName, validateBackdropName } from './common/asset-name'
import type { AssetMetadata } from './common/asset'
import type { Pivot } from './costume'
import type { Stage } from './stage'

export type BackdropInits = {
  id?: string
  pivot?: Pivot
  bitmapResolution?: number
  assetMetadata?: AssetMetadata
}

export type RawBackdropConfig = Omit<BackdropInits, 'id' | 'assetMetadata' | 'pivot'> & {
  /**
   * Offset on x-axis of the backdrop pivot from left-top corner of the image.
   * Positive value means right direction, negative means left direction.
   * Note: This value is relative to the backdrop's raw size and is not divided by bitmapResolution;
   * for SVG, this image-top-left-based value differs from Scratch's rotationCenterX which is based on viewBox origin.
   */
  x?: number
  /**
   * Offset on y-axis of the backdrop pivot from left-top corner of the image.
   * Positive value means down direction, negative means up direction.
   * Note: This value is relative to the backdrop's raw size and is not divided by bitmapResolution;
   * for SVG, this image-top-left-based value differs from Scratch's rotationCenterY which is based on viewBox origin.
   */
  y?: number
  builder_id?: string
  builder_assetMetadata?: AssetMetadata
  name?: string
  path?: string
  /* Optional image width for engine performance optimization */
  imageWidth?: number
  /* Optional image height for engine performance optimization */
  imageHeight?: number
  /**
   * @deprecated Legacy compatibility field produced by old Builder backdrop export behavior
   * that reused costume logic. This is not part of SPX behavior/spec.
   * Used only when loading historical Builder data.
   */
  faceRight?: number
}

const backdropAssetPath = 'assets'

export type BackdropExportLoadOptions = {
  includeId?: boolean
  includeAssetMetadata?: boolean
  /** Path of directory which contains the backdrop's asset (image) file. Defaults to 'assets' */
  assetPath?: string
  runtimeId?: string
}

type BackdropOrigins = {
  persistedId: string | null
  jsonSource: JsonSource<RawBackdropConfig> | null
  mediaOrigin: MediaOrigin | null
}

export class Backdrop extends ImageAsset {
  id: string
  private persistedId: string | null

  stage: Stage | null = null
  setStage(stage: Stage | null) {
    this.stage = stage
  }

  name: string
  setName(name: string) {
    const err = validateBackdropName(name, this.stage)
    if (err != null) throw new Error(`invalid name ${name}: ${err.en}`)
    this.name = name
  }

  pivot: Pivot
  setPivot(pivot: Pivot) {
    this.pivot = pivot
  }

  assetMetadata: AssetMetadata | null
  setAssetMetadata(metadata: AssetMetadata | null) {
    this.assetMetadata = metadata
  }

  private readonly jsonSource: JsonSource<RawBackdropConfig> | null
  private readonly mediaOrigin: MediaOrigin | null

  constructor(name: string, file: File, inits?: BackdropInits, origins?: BackdropOrigins) {
    super(file, inits?.bitmapResolution)
    this.name = name
    this.pivot = inits?.pivot ?? { x: 0, y: 0 }
    this.id = origins?.persistedId ?? inits?.id ?? nanoid()
    this.persistedId = origins != null ? origins.persistedId : inits?.id ?? null
    this.assetMetadata = inits?.assetMetadata ?? null
    this.jsonSource = origins?.jsonSource ?? null
    this.mediaOrigin = origins?.mediaOrigin ?? null
    return reactive(this) as this
  }

  /**
   * Create instance with default inits
   * NOTE: the "default" means default behavior for builder, not the default behavior of spx
   */
  static async create(nameBase: string, file: File, { bitmapResolution, pivot, ...extraInits }: BackdropInits = {}) {
    const adaptedFile = await adaptImg(file)
    if (bitmapResolution == null) {
      bitmapResolution = isSvgMimeType(file.type) ? 1 : 2
    }
    if (pivot == null) {
      const size = await getImageSize(adaptedFile)
      pivot = {
        x: size.width / bitmapResolution / 2,
        y: size.height / bitmapResolution / 2
      }
    }
    return new Backdrop(getBackdropName(null, nameBase), adaptedFile, {
      ...extraInits,
      bitmapResolution,
      pivot
    })
  }

  clone(preserveId = false, cloneMap = new Map<FileSlot, FileSlot>()) {
    return new Backdrop(
      this.name,
      this.img,
      {
        id: preserveId ? this.id : undefined,
        pivot: { ...this.pivot },
        bitmapResolution: this.bitmapResolution,
        assetMetadata: this.assetMetadata ?? undefined
      },
      {
        persistedId: preserveId ? this.persistedId : null,
        jsonSource: this.jsonSource?.clone() ?? null,
        mediaOrigin: cloneMediaOrigin(this.mediaOrigin, this.img, cloneMap)
      }
    )
  }

  static async load(
    rawConfig: RawBackdropConfig,
    filesOrInput: Files | ProjectInput,
    {
      includeId = true,
      includeAssetMetadata = true,
      assetPath = backdropAssetPath,
      runtimeId
    }: BackdropExportLoadOptions = {}
  ) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const {
      name,
      path,
      x,
      y,
      faceRight,
      bitmapResolution = 1,
      builder_id: rawId,
      builder_assetMetadata: assetMetadata,
      imageWidth,
      imageHeight
    } = rawConfig
    if (name == null) throw new Error(`name expected for backdrop`)
    if (path == null) throw new Error(`path expected for backdrop ${name}`)
    const { file, origin: mediaOrigin } = input.claimMedia(assetPath, path)
    if (imageWidth != null && imageHeight != null && file.meta.imgSize == null) {
      file.meta.imgSize = { width: imageWidth, height: imageHeight }
    }
    // Compatibility: some legacy backdrop data was exported via costume logic and may carry
    // meaningless x/y = 0 together with a numeric faceRight. Avoid eager image decode during load;
    // use already-cached dimensions when available.
    const isLegacyMeaninglessPivot = typeof faceRight === 'number' && x === 0 && y === 0
    const usePivotFromConfig = x != null && y != null && !isLegacyMeaninglessPivot
    let pivot: Pivot
    if (usePivotFromConfig) {
      pivot = { x: x / bitmapResolution, y: y / bitmapResolution }
    } else if (file.meta.imgSize != null) {
      pivot = {
        x: file.meta.imgSize.width / bitmapResolution / 2,
        y: file.meta.imgSize.height / bitmapResolution / 2
      }
    } else {
      pivot = { x: 0, y: 0 }
    }

    const persistedId = includeId ? rawId ?? null : null
    const hasDims = imageWidth != null && imageHeight != null
    const baseline: RawBackdropConfig = {
      name,
      path,
      x: pivot.x * bitmapResolution,
      y: pivot.y * bitmapResolution,
      bitmapResolution,
      builder_id: persistedId ?? undefined,
      builder_assetMetadata: includeAssetMetadata ? assetMetadata : undefined,
      imageWidth: hasDims ? imageWidth : undefined,
      imageHeight: hasDims ? imageHeight : undefined
    }
    const jsonSource = new JsonSource(rawConfig as JsonObject, baseline)
    return new Backdrop(
      name,
      file,
      {
        id: persistedId ?? runtimeId,
        bitmapResolution,
        pivot,
        assetMetadata: includeAssetMetadata ? assetMetadata : undefined
      },
      { persistedId, jsonSource, mediaOrigin }
    )
  }

  collectMedia(planner: MediaPlanner, assetPath = backdropAssetPath, useId = `backdrop:${this.id}`) {
    planner.addMedia({
      id: useId,
      file: this.img,
      origin: this.mediaOrigin,
      ownerDir: assetPath,
      preferredName: encodeFilename('backdrop-' + this.name + extname(this.img.name))
    })
  }

  exportConfig(
    resolvedPath: string,
    { includeId = true, includeAssetMetadata = true }: { includeId?: boolean; includeAssetMetadata?: boolean } = {}
  ): { config: RawBackdropConfig; changed: boolean } {
    const isImageReplaced = this.mediaOrigin == null || this.img !== this.mediaOrigin.slot.sourceFile
    const hadDimsInRaw =
      this.jsonSource != null && this.jsonSource.raw.imageWidth != null && this.jsonSource.raw.imageHeight != null
    const emitDims = this.rawSize != null && (this.jsonSource == null || isImageReplaced || hadDimsInRaw)
    const current: RawBackdropConfig = {
      x: this.pivot.x * this.bitmapResolution,
      y: this.pivot.y * this.bitmapResolution,
      bitmapResolution: this.bitmapResolution,
      name: this.name,
      path: resolvedPath,
      builder_id: includeId ? this.persistedId ?? undefined : undefined,
      builder_assetMetadata: includeAssetMetadata ? this.assetMetadata ?? undefined : undefined,
      imageWidth: emitDims ? this.rawSize!.width : undefined,
      imageHeight: emitDims ? this.rawSize!.height : undefined
    }
    if (this.jsonSource == null) {
      const clean: RawBackdropConfig = {
        x: current.x,
        y: current.y,
        bitmapResolution: current.bitmapResolution,
        name: current.name,
        path: current.path
      }
      if (includeId) clean.builder_id = this.persistedId ?? this.id
      if (includeAssetMetadata && this.assetMetadata != null) clean.builder_assetMetadata = this.assetMetadata
      if (current.imageWidth != null && current.imageHeight != null) {
        clean.imageWidth = current.imageWidth
        clean.imageHeight = current.imageHeight
      }
      return { config: clean, changed: true }
    }
    const patched = this.jsonSource.patch(current)
    return { config: patched.value as RawBackdropConfig, changed: patched.changed }
  }

  export({
    includeId = true,
    includeAssetMetadata = true,
    assetPath = backdropAssetPath
  }: BackdropExportLoadOptions = {}): [RawBackdropConfig, Files] {
    const planner = new MediaPlanner()
    const useId = `backdrop:${this.id}`
    this.collectMedia(planner, assetPath, useId)
    planner.plan()
    const resolvedPath = planner.getRelativePath(useId)
    const { config } = this.exportConfig(resolvedPath, { includeId, includeAssetMetadata })
    return [config, planner.buildFiles({})]
  }
}
