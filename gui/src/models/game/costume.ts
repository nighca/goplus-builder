import { reactive } from 'vue'
import { nanoid } from 'nanoid'

import { isSvgMimeType } from '@/utils/file'
import { encodeFilename, extname } from '@/utils/path'
import { adaptImg } from '@/utils/spx'
import { File, type Files } from '../common/file'
import { FileSlot, MediaPlanner, ProjectInput, cloneMediaOrigin, type MediaOrigin } from '../common/project-io'
import { JsonSource, type JsonObject } from '../common/source'
import { ImageAsset } from './common/image-asset'
import { getCostumeName, validateCostumeName } from './common/asset-name'
import type { Sprite } from './sprite'
import type { Animation } from './animation'

/** Offset of the costume’s pivot from the top-left corner of the image. */
export type Pivot = {
  /** The x offset. Positive value means right direction, negative means left direction. */
  x: number
  /** The y offset. Positive value means down direction, negative means up direction. */
  y: number
}

export type CostumeInits = {
  id?: string
  /**
   * Offset of the costume’s pivot from the top-left corner of the image.
   * Note: This value is relative to the costume's final size and is already divided by bitmapResolution;
   * for example, if the image is 200x200 and bitmapResolution is 2, then a pivot of (50, 50) represents the image center.
   */
  pivot?: Pivot
  faceRight?: number
  bitmapResolution?: number
}

export type RawCostumeConfig = Omit<CostumeInits, 'id' | 'pivot'> & {
  /**
   * Offset on x-axis of the costume pivot from left-top corner of the image.
   * Positive value means right direction, negative means left direction.
   * Note: This value is relative to the costume's raw size and is not divided by bitmapResolution;
   * for SVG, this image-top-left-based value differs from Scratch's rotationCenterX which is based on viewBox origin.
   */
  x?: number
  /**
   * Offset on y-axis of the costume pivot from left-top corner of the image.
   * Positive value means down direction, negative means up direction.
   * Note: This value is relative to the costume's raw size and is not divided by bitmapResolution;
   * for SVG, this image-top-left-based value differs from Scratch's rotationCenterY which is based on viewBox origin.
   */
  y?: number
  builder_id?: string
  name?: string
  path?: string
  /* Optional image width for engine performance optimization */
  imageWidth?: number
  /* Optional image height for engine performance optimization */
  imageHeight?: number
}

export type CostumeExportLoadOptions = {
  /** Path of directory which contains the sprite's config file */
  basePath: string
  includeId?: boolean
  namePrefix?: string
  runtimeId?: string
  legacyPivotOffset?: { x: number; y: number }
}

type CostumeOrigins = {
  persistedId: string | null
  jsonSource: JsonSource<RawCostumeConfig> | null
  mediaOrigin: MediaOrigin | null
}

export class Costume extends ImageAsset {
  id: string
  private persistedId: string | null

  parent: Sprite | Animation | null = null
  setParent(parent: Sprite | Animation | null) {
    this.parent = parent
  }

  name: string
  setName(
    name: string,
    /** Accept the name without interactive validation; used when loading or cloning existing data. */
    preserve = false
  ) {
    if (!preserve) {
      const err = validateCostumeName(name, this.parent)
      if (err != null) throw new Error(`invalid name ${name}: ${err.en}`)
    }
    this.name = name
  }

  /**
   * Offset of the costume’s pivot from the top-left corner of the image.
   * Note: This value is relative to the costume's final size and is already divided by bitmapResolution;
   * for example, if the image is 200x200 and bitmapResolution is 2, then a pivot of (50, 50) represents the image center.
   */
  pivot: Pivot
  setPivot(pivot: Pivot) {
    this.pivot = pivot
  }

  faceRight: number
  setFaceRight(faceRight: number) {
    this.faceRight = faceRight
  }

  private readonly jsonSource: JsonSource<RawCostumeConfig> | null
  private readonly mediaOrigin: MediaOrigin | null

  constructor(name: string, file: File, inits?: CostumeInits, origins?: CostumeOrigins) {
    super(file, inits?.bitmapResolution)
    this.name = name
    this.pivot = inits?.pivot ?? { x: 0, y: 0 }
    this.faceRight = inits?.faceRight ?? 0
    this.id = origins?.persistedId ?? inits?.id ?? nanoid()
    this.persistedId = origins != null ? origins.persistedId : inits?.id ?? null
    this.jsonSource = origins?.jsonSource ?? null
    this.mediaOrigin = origins?.mediaOrigin ?? null
    return reactive(this) as this
  }

  /** Whether this costume's pivot or bitmapResolution differs from its loaded baseline. */
  hasPivotOrResolutionChanged(): boolean {
    if (this.jsonSource == null) return true
    const expectedX = this.pivot.x * this.bitmapResolution
    const expectedY = this.pivot.y * this.bitmapResolution
    return (
      expectedX !== this.jsonSource.baseline.x ||
      expectedY !== this.jsonSource.baseline.y ||
      this.bitmapResolution !== this.jsonSource.baseline.bitmapResolution
    )
  }

  clone(preserveId = false, cloneMap = new Map<FileSlot, FileSlot>()) {
    return new Costume(
      this.name,
      this.img,
      {
        id: preserveId ? this.id : undefined,
        pivot: { ...this.pivot },
        faceRight: this.faceRight,
        bitmapResolution: this.bitmapResolution
      },
      {
        persistedId: preserveId ? this.persistedId : null,
        jsonSource: this.jsonSource?.clone() ?? null,
        mediaOrigin: cloneMediaOrigin(this.mediaOrigin, this.img, cloneMap)
      }
    )
  }

  /**
   * Set pivot (x, y) automatically based on the image size.
   * TODO: review the relation between `autoFit` & `Costume.create`
   */
  async autoFit() {
    const size = await this.getSize()
    this.setPivot({
      x: size.width / 2,
      y: size.height / 2
    })
  }

  /**
   * Create instance with default inits
   * NOTE: the "default" means default behavior for builder, not the default behavior of spx
   */
  static async create(nameBase: string, file: File, inits?: CostumeInits) {
    const adaptedFile = await adaptImg(file)
    return new Costume(getCostumeName(null, nameBase), adaptedFile, {
      bitmapResolution: isSvgMimeType(file.type) ? 1 : 2,
      ...inits
    })
  }

  static load(
    rawConfig: RawCostumeConfig,
    filesOrInput: Files | ProjectInput,
    { basePath, includeId = true, runtimeId, legacyPivotOffset }: CostumeExportLoadOptions
  ) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const {
      builder_id: rawId,
      name,
      path,
      x = 0,
      y = 0,
      faceRight = 0,
      bitmapResolution = 1,
      imageWidth,
      imageHeight
    } = rawConfig
    if (name == null) throw new Error(`name expected for costume`)
    if (path == null) throw new Error(`path expected for costume ${name}`)
    const { file, origin: mediaOrigin } = input.claimMedia(basePath, path)
    if (imageWidth != null && imageHeight != null && file.meta.imgSize == null) {
      file.meta.imgSize = { width: imageWidth, height: imageHeight }
    }
    const pivot: Pivot = {
      x: x / bitmapResolution + (legacyPivotOffset?.x ?? 0),
      y: y / bitmapResolution - (legacyPivotOffset?.y ?? 0)
    }
    const persistedId = includeId ? rawId ?? null : null
    const hasDims = imageWidth != null && imageHeight != null
    const baseline: RawCostumeConfig = {
      name,
      path,
      x: pivot.x * bitmapResolution,
      y: pivot.y * bitmapResolution,
      faceRight,
      bitmapResolution,
      builder_id: persistedId ?? undefined,
      imageWidth: hasDims ? imageWidth : undefined,
      imageHeight: hasDims ? imageHeight : undefined
    }
    const jsonSource = new JsonSource(rawConfig as JsonObject, baseline)
    const costume = new Costume(
      name,
      file,
      {
        id: persistedId ?? runtimeId,
        bitmapResolution,
        pivot,
        faceRight
      },
      { persistedId, jsonSource, mediaOrigin }
    )
    return costume
  }

  collectMedia(planner: MediaPlanner, ownerDir: string, useId: string, namePrefix = '') {
    const name = namePrefix + this.name
    planner.addMedia({
      id: useId,
      file: this.img,
      origin: this.mediaOrigin,
      ownerDir,
      preferredName: encodeFilename('costume-' + name + extname(this.img.name))
    })
  }

  exportConfig(
    resolvedPath: string,
    {
      includeId = true,
      namePrefix = '',
      forceWritePivot = false
    }: { includeId?: boolean; namePrefix?: string; forceWritePivot?: boolean } = {}
  ): { config: RawCostumeConfig; changed: boolean } {
    const name = namePrefix + this.name
    const isImageReplaced = this.mediaOrigin == null || this.img !== this.mediaOrigin.slot.sourceFile
    const hadDimsInRaw =
      this.jsonSource != null && this.jsonSource.raw.imageWidth != null && this.jsonSource.raw.imageHeight != null
    const emitDims = this.rawSize != null && (this.jsonSource == null || isImageReplaced || hadDimsInRaw)
    const current: RawCostumeConfig = {
      x: this.pivot.x * this.bitmapResolution,
      y: this.pivot.y * this.bitmapResolution,
      faceRight: this.faceRight,
      bitmapResolution: this.bitmapResolution,
      name,
      path: resolvedPath,
      builder_id: includeId ? this.persistedId ?? undefined : undefined,
      imageWidth: emitDims ? this.rawSize!.width : undefined,
      imageHeight: emitDims ? this.rawSize!.height : undefined
    }
    if (this.jsonSource == null) {
      const clean: RawCostumeConfig = {
        x: current.x,
        y: current.y,
        faceRight: current.faceRight,
        bitmapResolution: current.bitmapResolution,
        name: current.name,
        path: current.path
      }
      if (includeId) clean.builder_id = this.persistedId ?? this.id
      if (current.imageWidth != null && current.imageHeight != null) {
        clean.imageWidth = current.imageWidth
        clean.imageHeight = current.imageHeight
      }
      return { config: clean, changed: true }
    }
    const patched = this.jsonSource.patch(current, (draft) => {
      if (forceWritePivot) {
        draft.x = current.x
        draft.y = current.y
      }
    })
    return { config: patched.value as RawCostumeConfig, changed: patched.changed }
  }

  export({ basePath, includeId = true, namePrefix = '' }: CostumeExportLoadOptions): [RawCostumeConfig, Files] {
    const planner = new MediaPlanner()
    const useId = `costume:${this.id}`
    this.collectMedia(planner, basePath, useId, namePrefix)
    planner.plan()
    const resolvedPath = planner.getRelativePath(useId)
    const { config } = this.exportConfig(resolvedPath, { includeId, namePrefix })
    return [config, planner.buildFiles({})]
  }
}
