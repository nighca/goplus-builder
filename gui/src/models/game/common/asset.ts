import type { Prettify } from '@/utils/types'
import type { LocaleMessage } from '@/utils/i18n'
import { AssetType, type AssetData } from '@/apis/asset'
import { Sound } from '../sound'
import { Sprite } from '../sprite'
import { Backdrop, type RawBackdropConfig } from '../backdrop'
import type { SpriteGen } from '../gen/sprite-gen'
import type { BackdropGen } from '../gen/backdrop-gen'
import { fromConfig, toConfig, type Files } from '../../common/file'
import { FileSlot, MediaPlanner } from '../../common/project-io'
import { fileEntries, setFile } from '../../common/project-path'
import { getFiles, saveFiles } from '../../common/cloud/file'
import { resourceBackdropName, resourceSoundName, resourceSpriteName } from './resource'

export type AssetMetadata = Partial<Omit<AssetData, 'files'>>

/**
 * Partial asset data includes
 * - (required) essential data: type, files, filesHash
 * - (optional) metadata: the rest fields in AssetData
 */
export type PartialAssetData = Prettify<Pick<AssetData, 'type' | 'files' | 'filesHash'> & AssetMetadata>

export type AssetModel<T extends AssetType = AssetType> = T extends AssetType.Sound
  ? Sound
  : T extends AssetType.Sprite
    ? Sprite
    : T extends AssetType.Backdrop
      ? Backdrop
      : never

export type AssetGenModel<T extends AssetType = AssetType> = T extends AssetType.Sprite
  ? SpriteGen
  : T extends AssetType.Backdrop
    ? BackdropGen
    : never

const assetTypeMessages = {
  [AssetType.Backdrop]: resourceBackdropName,
  [AssetType.Sprite]: resourceSpriteName,
  [AssetType.Sound]: resourceSoundName
}

export function humanizeAssetType(type: AssetType): LocaleMessage {
  return assetTypeMessages[type]
}

/**
 * Options controlling the boundary of a standalone sprite asset bundle.
 * Today's asset library omits scripts and sound bindings; flipping these flags
 * lets future asset bundles include scripts and referenced project sounds using
 * the exact same `MediaPlanner` and `FileSlot` pipeline.
 */
export type SpriteAssetBundleOptions = {
  includeCode?: boolean
  includeReferencedSounds?: boolean
  projectSounds?: Sound[]
}

/**
 * Export a self-contained sprite file bundle (for asset library or cross-project transfer).
 * Preserves internal media sharing, isolates files from the source project, and excludes
 * unrelated project files, editor IDs, asset metadata, and generation drafts.
 */
export function exportSpriteAssetFiles(
  sprite: Sprite,
  { includeCode = false, includeReferencedSounds = false, projectSounds = [] }: SpriteAssetBundleOptions = {}
): Files {
  const cloneMap = new Map<FileSlot, FileSlot>()
  const detached = sprite.clone(false, cloneMap)
  const bundledSounds: Sound[] = []
  if (includeReferencedSounds) {
    const referencedIds = new Set<string>()
    for (const anim of detached.animations) {
      if (anim.onStartSoundId != null) referencedIds.add(anim.onStartSoundId)
      if (anim.onPlaySoundId != null) referencedIds.add(anim.onPlaySoundId)
    }
    const soundIdMap = new Map<string, string>()
    for (const s of projectSounds) {
      if (!referencedIds.has(s.id)) continue
      const copy = s.clone(false, cloneMap)
      soundIdMap.set(s.id, copy.id)
      bundledSounds.push(copy)
    }
    for (const anim of detached.animations) {
      if (anim.onStartSoundId != null) anim.setOnStartSound(soundIdMap.get(anim.onStartSoundId) ?? null)
      if (anim.onPlaySoundId != null) anim.setOnPlaySound(soundIdMap.get(anim.onPlaySoundId) ?? null)
    }
  }
  const planner = new MediaPlanner()
  detached.collectMedia(planner, { includeCode, includeGens: false })
  for (const s of bundledSounds) s.collectMedia(planner)
  planner.plan()

  const emitted: Files = {}
  const spriteFiles = detached.exportConfigFiles(planner, {
    sounds: bundledSounds,
    includeId: false,
    includeCode,
    includeAssetMetadata: false,
    includeGens: false,
    includeSoundRefs: includeReferencedSounds
  })
  for (const [p, f] of fileEntries(spriteFiles)) setFile(emitted, p, f)
  for (const s of bundledSounds) {
    const soundFiles = s.exportConfigFiles(planner, { includeId: false, includeAssetMetadata: false })
    for (const [p, f] of fileEntries(soundFiles)) setFile(emitted, p, f)
  }
  detached.dispose()
  bundledSounds.forEach((s) => s.dispose())
  return planner.buildFiles(emitted)
}

export async function sprite2Asset(sprite: Sprite): Promise<PartialAssetData> {
  const { fileCollection, fileCollectionHash } = await saveFiles(exportSpriteAssetFiles(sprite))
  return {
    ...sprite.assetMetadata,
    type: AssetType.Sprite,
    files: fileCollection,
    filesHash: fileCollectionHash
  }
}

export async function asset2Sprite({ files: fileCollection, ...metadata }: AssetData) {
  const files = getFiles(fileCollection)
  const sprites = await Sprite.loadAll(files, {
    sounds: [],
    includeId: false,
    includeCode: false,
    includeAssetMetadata: false
  })
  if (sprites.length === 0) throw new Error('no sprite loaded')
  const sprite = sprites[0]
  sprite.setAssetMetadata(metadata)
  return sprite
}

// Config for backdrop is not a standalone file in a project, but part of config for the project (`assets/index.json`).
// To save config for backdrop in asset data, we make a virtual file which contains the backdrop's config only.
const virtualBackdropConfigFileName = 'assets/__backdrop__.json'

export async function backdrop2Asset(backdrop: Backdrop): Promise<PartialAssetData> {
  const detached = backdrop.clone(false)
  const [config, files] = detached.export({ includeId: false, includeAssetMetadata: false })
  files[virtualBackdropConfigFileName] = fromConfig(virtualBackdropConfigFileName, config)
  const { fileCollection, fileCollectionHash } = await saveFiles(files)
  return {
    ...backdrop.assetMetadata,
    type: AssetType.Backdrop,
    files: fileCollection,
    filesHash: fileCollectionHash
  }
}

export async function asset2Backdrop({ files: fileCollection, ...metadata }: AssetData) {
  const files = getFiles(fileCollection)
  const configFile = files[virtualBackdropConfigFileName]
  if (configFile == null) throw new Error('no config file found')
  const config = (await toConfig(configFile)) as RawBackdropConfig
  const backdrop = await Backdrop.load(config, files, { includeId: false, includeAssetMetadata: false })
  backdrop.setAssetMetadata(metadata)
  return backdrop
}

export async function sound2Asset(sound: Sound): Promise<PartialAssetData> {
  const detached = sound.clone(false)
  const { fileCollection, fileCollectionHash } = await saveFiles(
    detached.export({ includeId: false, includeAssetMetadata: false })
  )
  detached.dispose()
  return {
    ...sound.assetMetadata,
    type: AssetType.Sound,
    files: fileCollection,
    filesHash: fileCollectionHash
  }
}

export async function asset2Sound({ files: fileCollection, ...metadata }: AssetData) {
  const files = getFiles(fileCollection)
  const sounds = await Sound.loadAll(files, { includeId: false, includeAssetMetadata: false })
  if (sounds.length === 0) throw new Error('no sound loaded')
  const sound = sounds[0]
  sound.setAssetMetadata(metadata)
  return sound
}
