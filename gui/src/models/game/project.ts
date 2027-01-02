/**
 * @file class Project
 * @desc Object-model definition for Project
 */

import { isEqual } from 'lodash'
import { markRaw, reactive } from 'vue'

import { join } from '@/utils/path'
import { ProjectType } from '@/apis/project'
import { fromText, type Files } from '../common/file'
import { MediaPlanner, ProjectInput } from '../common/project-io'
import {
  PathConflictError,
  ancestorDirs,
  fileEntries,
  findPathConflict,
  getFile,
  indexOccupiedPaths,
  isValidPathSegment,
  setFile
} from '../common/project-path'
import {
  JsonSource,
  emitJsonConfig,
  formatJson,
  parseJsonFile,
  rememberRuntimeId,
  type JsonObject
} from '../common/source'
import { ensureValidSpriteName, ensureValidSoundName } from './common/asset-name'
import { defaultMapSize, LayerSortMode, MapMode, Stage, type RawStageConfig } from './stage'
import { DumbTilemap as Tilemap } from './tilemap'
import { Sprite, getSpriteCodeFilePath, getSpriteConfigPath } from './sprite'
import { SpriteGen } from './gen/sprite-gen'
import { Sound, getSoundConfigPath } from './sound'
import { createBasicChineseFontFamily, FontFamily, getFontConfigPath } from './font'
import type { RawWidgetConfig } from './widget'
import { Project, type ProjectSerialized } from '@/models/project'

const projectConfigFileName = 'index.json'
const assetsDir = 'assets'
export const projectConfigFilePath = join(assetsDir, projectConfigFileName)

type RawRunConfig = {
  width?: number
  height?: number
}

type RawAudioAttenuationConfig = {
  audioAttenuation?: number
  audioMaxDistance?: number
}

type RawCameraConfig = {
  /** Name of sprite to follow. Empty string means no following. */
  on?: string
}

type ZorderItem = string | RawWidgetConfig

export type ZOrderEntry =
  | { kind: 'sprite'; id: string }
  | { kind: 'widget'; id: string }
  | { kind: 'raw'; value: unknown }

export type RawProjectConfig = RawStageConfig &
  RawAudioAttenuationConfig & {
    zorder?: ZorderItem[]
    run?: RawRunConfig
    camera?: RawCameraConfig
    /**
     * Map path relative to assets: a legacy JSON file or a directory containing tilemap.json and optional decorator.json.
     */
    tilemapPath?: string
    /**
     * Sprite order info, used by Builder to determine the order of sprites.
     * `builderSpriteOrder` is [builder-only data](https://github.com/goplus/builder/issues/714#issuecomment-2274863055), whose name should be prefixed with `builder_` as a convention.
     */
    builder_spriteOrder?: string[]
    /**
     * Sound order info, used by Builder to determine the order of sounds.
     * `builderSoundOrder` is [builder-only data](https://github.com/goplus/builder/issues/714#issuecomment-2274863055), whose name should be prefixed with `builder_` as a convention.
     */
    builder_soundOrder?: string[]
    /**
     * Maximum FPS for the project.
     */
    maxFPS?: number
    fontPreferences?: string[]
  }

export type ViewportSize = {
  width: number
  height: number
}

const defaultViewportSize: ViewportSize = defaultMapSize
const maxAudioAttenuationViewportScale = 1.6 // The maximum scaling factor for the viewport
const disabledAudioAttenuationFlag = 0

export class GameProject extends Project {
  readonly type = ProjectType.Game
  maxFPS?: number

  stage: Stage
  tilemap?: Tilemap | null
  sprites: Sprite[]
  /** Ongoing sprite generations in this project. */
  spriteGens: SpriteGen[]
  // Sounds are kept at the project level (not in Stage) because sprite animations
  // reference sounds by ID, and `removeSound` must clean up those cross-sprite references.
  sounds: Sound[]
  fonts: FontFamily[]

  /** Interleaved drawing order of sprites, widgets, and any unrecognized zorder entries. */
  zorderEntries: ZOrderEntry[]

  /** Sprite drawing order derived from `zorderEntries`. Setting it permutes only sprite slots. */
  get zorder(): string[] {
    return this.zorderEntries.filter((e): e is { kind: 'sprite'; id: string } => e.kind === 'sprite').map((e) => e.id)
  }
  set zorder(spriteIds: string[]) {
    const spriteSlots: number[] = []
    for (let i = 0; i < this.zorderEntries.length; i++) {
      if (this.zorderEntries[i].kind === 'sprite') spriteSlots.push(i)
    }
    if (spriteSlots.length === spriteIds.length) {
      const next = [...this.zorderEntries]
      for (let i = 0; i < spriteIds.length; i++) {
        next[spriteSlots[i]] = { kind: 'sprite', id: spriteIds[i] }
      }
      this.zorderEntries = next
      return
    }
    const nonSprites = this.zorderEntries.filter((e) => e.kind !== 'sprite')
    this.zorderEntries = [...spriteIds.map((id): ZOrderEntry => ({ kind: 'sprite', id })), ...nonSprites]
  }

  /** Widget drawing order helpers used by `Stage` to keep widget/sprite interleaving intact. */
  getWidgetZorderIds(): string[] {
    return this.zorderEntries.filter((e): e is { kind: 'widget'; id: string } => e.kind === 'widget').map((e) => e.id)
  }
  setWidgetZorderIds(widgetIds: string[]) {
    const widgetSlots: number[] = []
    for (let i = 0; i < this.zorderEntries.length; i++) {
      if (this.zorderEntries[i].kind === 'widget') widgetSlots.push(i)
    }
    if (widgetSlots.length === widgetIds.length) {
      const next = [...this.zorderEntries]
      for (let i = 0; i < widgetIds.length; i++) {
        next[widgetSlots[i]] = { kind: 'widget', id: widgetIds[i] }
      }
      this.zorderEntries = next
      return
    }
    const nonWidgets = this.zorderEntries.filter((e) => e.kind !== 'widget')
    this.zorderEntries = [...nonWidgets, ...widgetIds.map((id): ZOrderEntry => ({ kind: 'widget', id }))]
  }
  ensureWidgetInZorder(widgetId: string) {
    if (!this.zorderEntries.some((e) => e.kind === 'widget' && e.id === widgetId)) {
      this.zorderEntries = [...this.zorderEntries, { kind: 'widget', id: widgetId }]
    }
  }
  ensureWidgetInZorderAfter(widgetId: string, referenceId: string) {
    if (this.zorderEntries.some((e) => e.kind === 'widget' && e.id === widgetId)) return
    const idx = this.zorderEntries.findIndex((e) => e.kind === 'widget' && e.id === referenceId)
    const next = [...this.zorderEntries]
    if (idx === -1) next.push({ kind: 'widget', id: widgetId })
    else next.splice(idx + 1, 0, { kind: 'widget', id: widgetId })
    this.zorderEntries = next
  }
  removeWidgetFromZorder(widgetId: string) {
    this.zorderEntries = this.zorderEntries.filter((e) => !(e.kind === 'widget' && e.id === widgetId))
  }

  private explicitFontPreferences: string[] | null = ['default']
  get fontPreferences(): string[] {
    return this.explicitFontPreferences ?? ['default']
  }
  setFontPreferences(fontPreferences: string[]) {
    this.explicitFontPreferences = [...fontPreferences]
  }

  private stageConfigSource: JsonSource<RawProjectConfig> | null = null
  private unclaimedFiles: Files = markRaw({})
  private spriteOrderExplicit = false
  private soundOrderExplicit = false

  /**
   * Pre-flight conflict check called before mutating resource names or adding resources.
   * Ensures a blocked required path fails atomically without leaving broken references.
   */
  assertRequiredPathsAvailable(paths: string[], excludeOwner?: Sprite | Sound | FontFamily) {
    const { occupiedFiles, occupiedDirs } = indexOccupiedPaths(this.unclaimedFiles)
    const addOccupied = (path: string) => {
      occupiedFiles.add(path)
      for (const dir of ancestorDirs(path)) occupiedDirs.add(dir)
    }
    if (this.tilemap != null) {
      for (const [p] of fileEntries(this.tilemap.files)) addOccupied(p)
    }
    addOccupied(projectConfigFilePath)
    for (const s of this.sprites) {
      if (s === excludeOwner) continue
      addOccupied(getSpriteConfigPath(s.name))
      addOccupied(getSpriteCodeFilePath(s.name))
    }
    for (const sound of this.sounds) {
      if (sound === excludeOwner) continue
      addOccupied(getSoundConfigPath(sound.name))
    }
    for (const font of this.fonts) {
      if (font === excludeOwner) continue
      addOccupied(getFontConfigPath(font.name))
    }
    for (const target of paths) {
      const conflict = findPathConflict(occupiedFiles, occupiedDirs, target)
      if (conflict != null) throw new PathConflictError(target, conflict)
    }
  }

  addFont(font: FontFamily) {
    if (this.fonts.some((item) => item.name === font.name)) throw new Error(`font ${font.name} already exists`)
    this.assertRequiredPathsAvailable([getFontConfigPath(font.name)])
    this.fonts.push(font)
  }

  removeSprite(id: string) {
    const idx = this.sprites.findIndex((s) => s.id === id)
    if (idx < 0) throw new Error(`sprite ${id} not found`)
    const [sprite] = this.sprites.splice(idx, 1)
    this.zorderEntries = this.zorderEntries.filter((e) => !(e.kind === 'sprite' && e.id === sprite.id))
    if (this.cameraFollowSpriteId === sprite.id) this.cameraFollowSpriteId = null
    sprite.dispose()
  }

  private prepareAddSprite(sprite: Sprite, preserve: boolean) {
    const targetName = preserve ? sprite.name : ensureValidSpriteName(sprite.name, this)
    if (isValidPathSegment(targetName)) {
      this.assertRequiredPathsAvailable([getSpriteConfigPath(targetName), getSpriteCodeFilePath(targetName)])
    }
    if (!preserve && targetName !== sprite.name) {
      sprite.setName(targetName)
    }
    sprite.setProject(this)
    sprite.addDisposer(() => sprite.setProject(null))
  }

  /** Add given sprite to project. */
  addSprite(
    sprite: Sprite,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    this.prepareAddSprite(sprite, preserve)
    this.sprites.push(sprite)
    if (!this.zorderEntries.some((e) => e.kind === 'sprite' && e.id === sprite.id)) {
      this.zorderEntries = [...this.zorderEntries, { kind: 'sprite', id: sprite.id }]
    }
  }

  /** Add a sprite after the specified reference sprite. */
  addSpriteAfter(
    /** Sprite to be added */
    sprite: Sprite,
    /** ID of the reference sprite */
    referenceId: string,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    const index = this.sprites.findIndex((s) => s.id === referenceId)
    if (index === -1) throw new Error(`sprite ${referenceId} not found`)

    this.prepareAddSprite(sprite, preserve)
    this.sprites.splice(index + 1, 0, sprite)
    if (!this.zorderEntries.some((e) => e.kind === 'sprite' && e.id === sprite.id)) {
      const idx = this.zorderEntries.findIndex((e) => e.kind === 'sprite' && e.id === referenceId)
      const next = [...this.zorderEntries]
      if (idx === -1) next.push({ kind: 'sprite', id: sprite.id })
      else next.splice(idx + 1, 0, { kind: 'sprite', id: sprite.id })
      this.zorderEntries = next
    }
  }

  /**
   * Move a sprite within the sprites array, without changing the sprite zorder.
   * TODO: Consider merging this with set-sprite-zorder
   */
  moveSprite(from: number, to: number) {
    if (from < 0 || from >= this.sprites.length) throw new Error(`invalid from index: ${from}`)
    if (to < 0 || to >= this.sprites.length) throw new Error(`invalid to index: ${to}`)
    if (from === to) return
    const sprite = this.sprites[from]
    this.sprites.splice(from, 1)
    this.sprites.splice(to, 0, sprite)
    this.spriteOrderExplicit = true
  }

  private setSpriteZorderIdx(id: string, newIdx: number | ((idx: number, length: number) => number)) {
    const current = this.zorder
    const idx = current.findIndex((v) => v === id)
    if (idx < 0) throw new Error(`sprite ${id} not found in zorder`)
    const newIdxVal = typeof newIdx === 'function' ? newIdx(idx, current.length) : newIdx
    const next = current.filter((v) => v !== id)
    next.splice(newIdxVal, 0, id)
    this.zorder = next
  }
  upSpriteZorder(id: string) {
    this.setSpriteZorderIdx(id, (i, len) => Math.min(i + 1, len - 1))
  }
  downSpriteZorder(id: string) {
    this.setSpriteZorderIdx(id, (i) => Math.max(i - 1, 0))
  }
  topSpriteZorder(id: string) {
    this.setSpriteZorderIdx(id, (_, len) => len - 1)
  }
  bottomSpriteZorder(id: string) {
    this.setSpriteZorderIdx(id, 0)
  }

  hasSpriteName(name: string) {
    return this.sprites.some((s) => s.name === name) || this.spriteGens.some((g) => g.name === name)
  }
  private prepareAddSpriteGen(gen: SpriteGen, preserve: boolean) {
    if (!preserve) {
      const newName = ensureValidSpriteName(gen.settings.name, this)
      gen.setSettings({ name: newName })
    }
    gen.setParent(this)
  }
  /** Add given sprite generation to project. */
  addSpriteGen(
    gen: SpriteGen,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    this.prepareAddSpriteGen(gen, preserve)
    this.spriteGens.push(gen)
  }
  removeSpriteGen(id: string) {
    const idx = this.spriteGens.findIndex((g) => g.id === id)
    if (idx < 0) throw new Error(`sprite gen ${id} not found`)
    const [gen] = this.spriteGens.splice(idx, 1)
    gen.dispose()
  }

  removeSound(id: string) {
    const idx = this.sounds.findIndex((s) => s.id === id)
    if (idx < 0) throw new Error(`sound ${id} not found`)
    const [sound] = this.sounds.splice(idx, 1)
    for (const sprite of this.sprites) {
      for (const animation of sprite.animations) {
        animation.clearSoundReference(sound.id)
      }
    }
    sound.dispose()
  }

  private prepareAddSound(sound: Sound, preserve: boolean) {
    const targetName = preserve ? sound.name : ensureValidSoundName(sound.name, this)
    if (isValidPathSegment(targetName)) {
      this.assertRequiredPathsAvailable([getSoundConfigPath(targetName)])
    }
    if (!preserve && targetName !== sound.name) {
      sound.setName(targetName)
    }
    sound.setProject(this)
    sound.addDisposer(() => sound.setProject(null))
  }

  /** Add given sound to project. */
  addSound(
    sound: Sound,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    this.prepareAddSound(sound, preserve)
    this.sounds.push(sound)
  }

  /** Add a sound after the specified reference sound. */
  addSoundAfter(
    /** Sound to be added */
    sound: Sound,
    /** ID of the reference sound */
    referenceId: string,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    const index = this.sounds.findIndex((s) => s.id === referenceId)
    if (index === -1) throw new Error(`sound ${referenceId} not found`)

    this.prepareAddSound(sound, preserve)
    this.sounds.splice(index + 1, 0, sound)
  }

  /** Move a sound within the sounds array, without changing the sound zorder */
  moveSound(from: number, to: number) {
    if (from < 0 || from >= this.sounds.length) throw new Error(`invalid from index: ${from}`)
    if (to < 0 || to >= this.sounds.length) throw new Error(`invalid to index: ${to}`)
    if (from === to) return
    const sound = this.sounds[from]
    this.sounds.splice(from, 1)
    this.sounds.splice(to, 0, sound)
    this.soundOrderExplicit = true
  }

  readonly viewportSize = defaultViewportSize

  private cameraFollowSpriteId: string | null
  private unresolvedCameraTarget: string | null = null
  get cameraFollowSprite(): Sprite | null {
    if (this.cameraFollowSpriteId == null) return null
    return this.sprites.find((s) => s.id === this.cameraFollowSpriteId) ?? null
  }
  setCameraFollowSprite(spriteId: string | null) {
    this.cameraFollowSpriteId = spriteId
    this.unresolvedCameraTarget = null
  }

  /**
   * Camera is considered enabled if the map size is larger than viewport size.
   * To keep backward-compatibility, we optionally enables other camera-related features
   * (e.g. audio attenuation, camera following) by checking this flag.
   */
  get isCameraEnabled() {
    const mapSize = this.stage.getMapSize()
    const viewport = this.viewportSize
    return mapSize.width > viewport.width || mapSize.height > viewport.height
  }

  constructor(key: string | null = null) {
    super(key)
    const reactiveThis = reactive(this) as this
    this.zorderEntries = []
    this.fonts = []
    this.stage = new Stage()
    this.stage.setProject(reactiveThis)
    this.sprites = []
    this.spriteGens = []
    this.sounds = []
    this.addDisposer(() => {
      this.sprites.splice(0).forEach((s) => s.dispose())
      this.spriteGens.splice(0).forEach((g) => g.dispose())
      this.sounds.splice(0).forEach((s) => s.dispose())
      this.zorderEntries = []
      this.fonts.splice(0)
      this.stage.setProject(null)
      this.stage.dispose()
      this.tilemap?.dispose()
      this.tilemap = null
    })
    this.cameraFollowSpriteId = null
    this.exportGame = this.createExport((project) => project.exportPlayableFiles())
    return reactiveThis
  }

  protected async loadFiles(files: Files, signal?: AbortSignal) {
    const input = new ProjectInput(files)
    const configFile = input.claimFile(projectConfigFilePath)
    let parsedConfig = null
    const config: RawProjectConfig = {}
    if (configFile != null) {
      parsedConfig = await parseJsonFile(configFile, signal)
      Object.assign(config, parsedConfig.raw)
    }

    const {
      zorder: rawZorder,
      run: _runConfig,
      camera: cameraConfig,
      builder_spriteOrder: spriteOrder,
      builder_soundOrder: soundOrder,
      builder_widgetOrder: widgetOrder,
      tilemapPath,
      maxFPS,
      fontPreferences,
      audioAttenuation: _audioAttenuation,
      audioMaxDistance: _audioMaxDistance,
      ...rawStageConfig
    } = config

    const sounds = await Sound.loadAll(input)
    const sprites = await Sprite.loadAll(input, { sounds })
    const fonts = await FontFamily.loadAll(input)

    // Claim sprite-gen directories strictly by their index.json so unrelated files remain unclaimed.
    const spriteGenNames = input.listResourceDirs('assets/sprite-gens', 'index.json')
    let spriteGens: SpriteGen[] = []
    if (spriteGenNames.length > 0) {
      const spriteGenFiles = input.claimMatching((p) =>
        spriteGenNames.some((name) => p.startsWith(`assets/sprite-gens/${name}/`))
      )
      spriteGens = await SpriteGen.loadAll(this, spriteGenFiles)
    }

    const widgets: RawWidgetConfig[] = []
    type RawZorderPlanItem =
      | { kind: 'sprite'; id: string }
      | { kind: 'widget'; widgetIndex: number }
      | { kind: 'raw'; value: unknown }
    const zorderPlan: RawZorderPlanItem[] = []
    rawZorder?.forEach((item) => {
      if (typeof item === 'string') {
        const sprite = sprites.find((s) => s.name === item)
        if (sprite != null) {
          zorderPlan.push({ kind: 'sprite', id: sprite.id })
        } else {
          zorderPlan.push({ kind: 'raw', value: item })
        }
      } else if (item != null && typeof item === 'object' && item.type === 'monitor') {
        zorderPlan.push({ kind: 'widget', widgetIndex: widgets.length })
        widgets.push(item)
      } else {
        zorderPlan.push({ kind: 'raw', value: item })
      }
    })

    const stageConfig: RawStageConfig = { ...rawStageConfig, widgets, builder_widgetOrder: widgetOrder }
    const stage = await Stage.load(stageConfig, input, { configFile })
    // Map widget index in rawZorder to the loaded widget instance by drawing order.
    const widgetsInZorderOrder = stage.widgetsZorder.map((id) => stage.widgets.find((w) => w.id === id)!)
    const zorderEntries: ZOrderEntry[] = zorderPlan.map((entry) => {
      if (entry.kind === 'widget') {
        return { kind: 'widget', id: widgetsInZorderOrder[entry.widgetIndex].id }
      }
      return entry
    })

    const loadedTilemap = tilemapPath != null ? await Tilemap.load(tilemapPath, assetsDir, files, input) : null
    const unclaimed = input.unclaimed()

    const orderedSprites = orderBy(sprites, spriteOrder)
    const orderedSounds = orderBy(sounds, soundOrder)

    let cameraFollowSprite: Sprite | null = null
    let unresolvedCameraTarget: string | null = null
    const cameraOn = cameraConfig?.on || null
    if (cameraOn != null) {
      cameraFollowSprite = orderedSprites.find((s) => s.name === cameraOn) ?? null
      if (cameraFollowSprite == null) unresolvedCameraTarget = cameraOn
    }

    const baseline: RawProjectConfig = {
      backdrops: rawStageConfig.backdrops ?? rawStageConfig.scenes ?? rawStageConfig.costumes,
      backdropIndex: stage.backdropIndex,
      map: { width: stage.mapWidth, height: stage.mapHeight, mode: stage.mapMode },
      physics: stage.physics.enabled,
      globalGravity: stage.physics.gravity,
      globalFriction: stage.physics.friction,
      globalAirDrag: stage.physics.airDrag,
      layerSortMode: stage.layerSortMode,
      autoSetCollisionLayer: !stage.physics.enabled,
      camera: { on: cameraOn ?? '' },
      tilemapPath,
      zorder: rawZorder,
      builder_spriteOrder: spriteOrder,
      builder_soundOrder: soundOrder,
      builder_widgetOrder: widgetOrder,
      maxFPS,
      fontPreferences: fontPreferences != null ? [...fontPreferences] : undefined
    }
    const stageConfigSource =
      parsedConfig != null
        ? new JsonSource(parsedConfig.raw, baseline, parsedConfig.rawFile, parsedConfig.format)
        : null

    // Commit loaded state atomically after all parsing and validation succeed.
    this.stageConfigSource = stageConfigSource
    this.unclaimedFiles = unclaimed
    this.spriteOrderExplicit = spriteOrder != null
    this.soundOrderExplicit = soundOrder != null
    this.explicitFontPreferences = fontPreferences != null ? [...fontPreferences] : null
    this.maxFPS = maxFPS

    this.stage.setProject(null)
    this.stage.dispose()
    stage.setProject(this)
    this.stage = stage

    this.sprites.splice(0).forEach((s) => s.dispose())
    for (const sprite of orderedSprites) {
      sprite.setProject(this)
      sprite.addDisposer(() => sprite.setProject(null))
      this.sprites.push(sprite)
    }

    this.spriteGens.splice(0).forEach((g) => g.dispose())
    for (const gen of spriteGens) {
      this.addSpriteGen(gen, true)
    }

    this.sounds.splice(0).forEach((s) => s.dispose())
    for (const sound of orderedSounds) {
      sound.setProject(this)
      sound.addDisposer(() => sound.setProject(null))
      this.sounds.push(sound)
    }

    this.zorderEntries = zorderEntries
    this.fonts.splice(0, this.fonts.length, ...fonts)

    this.tilemap?.dispose()
    this.tilemap = loadedTilemap

    this.cameraFollowSpriteId = cameraFollowSprite?.id ?? null
    this.unresolvedCameraTarget = unresolvedCameraTarget
  }

  protected exportFiles(includeGens = true): Files {
    return this.exportFilesInternal(includeGens).files
  }

  private exportFilesInternal(includeGens: boolean): { files: Files; stageConfig: JsonObject } {
    const planner = new MediaPlanner()
    planner.protectFiles(this.unclaimedFiles)
    if (this.tilemap != null) {
      planner.protectFiles(this.tilemap.export(assetsDir))
    }
    planner.reserveRequired(projectConfigFilePath)
    this.stage.collectMedia(planner)
    for (const sprite of this.sprites) sprite.collectMedia(planner, { includeCode: true, includeGens })
    for (const sound of this.sounds) sound.collectMedia(planner)
    for (const font of this.fonts) font.collectMedia(planner)
    planner.plan()

    const emitted: Files = {}
    const {
      backdrops,
      backdropsChanged,
      files: stageFiles,
      stageFields
    } = this.stage.exportConfigAndFiles(planner, {
      includeGens
    })
    for (const [p, f] of fileEntries(stageFiles)) setFile(emitted, p, f)

    const forceSpriteIds = this.spriteOrderExplicit
    const forceSoundIds = this.soundOrderExplicit
    const forceWidgetIds = this.stage.widgetOrderExplicit

    let widgetAnyChanged = false
    const zorderOut: ZorderItem[] = this.zorderEntries.map((entry) => {
      if (entry.kind === 'sprite') {
        const sprite = this.sprites.find((s) => s.id === entry.id)
        if (sprite == null) throw new Error(`sprite ${entry.id} not found`)
        return sprite.name
      }
      if (entry.kind === 'widget') {
        const widget = this.stage.widgets.find((w) => w.id === entry.id)
        if (widget == null) throw new Error(`widget ${entry.id} not found`)
        const { config, changed } = widget.exportConfig(forceWidgetIds)
        if (changed) widgetAnyChanged = true
        return config
      }
      return entry.value as ZorderItem
    })

    const zorderUnchanged =
      this.stageConfigSource != null &&
      !widgetAnyChanged &&
      isEqual(
        this.stageConfigSource.baseline.zorder,
        zorderOut.length === 0 && this.stageConfigSource.baseline.zorder == null ? undefined : zorderOut
      )

    const cameraOn = this.cameraFollowSprite?.name ?? this.unresolvedCameraTarget ?? ''

    const currentConfig: RawProjectConfig = {
      ...stageFields,
      backdrops:
        this.stageConfigSource != null && !backdropsChanged ? this.stageConfigSource.baseline.backdrops : backdrops,
      camera: { on: cameraOn },
      tilemapPath: this.tilemap?.tilemapPath,
      zorder: zorderUnchanged
        ? this.stageConfigSource!.baseline.zorder
        : zorderOut.length > 0 || this.stageConfigSource?.baseline.zorder != null
          ? zorderOut
          : undefined,
      builder_spriteOrder: forceSpriteIds ? this.sprites.map((s) => s.persistedId ?? s.id) : undefined,
      builder_soundOrder: forceSoundIds ? this.sounds.map((s) => s.persistedId ?? s.id) : undefined,
      builder_widgetOrder: forceWidgetIds ? this.stage.widgets.map((w) => w.persistedId ?? w.id) : undefined,
      maxFPS: this.maxFPS,
      fontPreferences: this.explicitFontPreferences != null ? [...this.explicitFontPreferences] : undefined
    }

    let configFile
    let resolvedStageObj: JsonObject
    if (this.stageConfigSource != null) {
      const postPatch = (draft: JsonObject, changedKeys: ReadonlySet<string>) => {
        if (changedKeys.has('backdrops')) {
          delete draft.scenes
          delete draft.costumes
        }
        if (changedKeys.has('backdropIndex')) {
          delete draft.sceneIndex
          delete draft.currentCostumeIndex
        }
      }
      const patched = this.stageConfigSource.patch(currentConfig, postPatch)
      resolvedStageObj = patched.value
      configFile =
        !patched.changed && this.stageConfigSource.rawFile != null
          ? this.stageConfigSource.rawFile
          : fromText(projectConfigFileName, formatJson(patched.value, this.stageConfigSource.format ?? undefined))
    } else {
      const { width, height } = this.viewportSize
      const freshConfig: RawProjectConfig = {
        ...stageFields,
        ...this.stage.extraConfig,
        audioAttenuation: this.isCameraEnabled ? 1 : disabledAudioAttenuationFlag,
        audioMaxDistance: Math.max(width, height) * maxAudioAttenuationViewportScale,
        run: { width, height },
        camera: { on: cameraOn },
        tilemapPath: this.tilemap?.tilemapPath,
        zorder: zorderOut,
        builder_spriteOrder: this.sprites.map((s) => s.persistedId ?? s.id),
        builder_soundOrder: this.sounds.map((s) => s.persistedId ?? s.id),
        maxFPS: this.maxFPS ?? 60,
        fontPreferences: this.fontPreferences
      }
      if (forceWidgetIds) {
        freshConfig.builder_widgetOrder = this.stage.widgets.map((w) => w.persistedId ?? w.id)
      }
      resolvedStageObj = freshConfig as JsonObject
      configFile = emitJsonConfig(projectConfigFileName, null, freshConfig)
    }

    for (let i = 0; i < this.stage.backdrops.length; i++) {
      rememberRuntimeId(configFile, `backdrop:${i}`, this.stage.backdrops[i].id)
    }
    const widgetsInZorder = this.getWidgetZorderIds().map((id) => this.stage.widgets.find((w) => w.id === id)!)
    for (let i = 0; i < widgetsInZorder.length; i++) {
      rememberRuntimeId(configFile, `widget:${i}`, widgetsInZorder[i].id)
    }
    setFile(emitted, projectConfigFilePath, configFile)

    for (const sprite of this.sprites) {
      const spriteFiles = sprite.exportConfigFiles(planner, {
        sounds: this.sounds,
        includeGens,
        forcePersistId: forceSpriteIds || this.stageConfigSource == null
      })
      for (const [p, f] of fileEntries(spriteFiles)) setFile(emitted, p, f)
    }
    if (includeGens) {
      for (const gen of this.spriteGens) {
        for (const [p, f] of fileEntries(gen.export())) setFile(emitted, p, f)
      }
    }
    for (const sound of this.sounds) {
      const soundFiles = sound.exportConfigFiles(planner, {
        forcePersistId: forceSoundIds || this.stageConfigSource == null
      })
      for (const [p, f] of fileEntries(soundFiles)) setFile(emitted, p, f)
    }
    for (const font of this.fonts) {
      const fontFiles = font.exportConfigFiles(planner)
      for (const [p, f] of fileEntries(fontFiles)) setFile(emitted, p, f)
    }

    return { files: planner.buildFiles(emitted), stageConfig: resolvedStageObj }
  }

  /**
   * Playable runtime projection derived from the same authoritative model without mutating it.
   * Excludes unfinished generation drafts, retains extra scripts/data/tilemaps, and supplies
   * legacy SPX runtime defaults (such as the Chinese fallback font) only in the projected output.
   */
  private exportPlayableFiles(): Files {
    const { files: baseFiles, stageConfig } = this.exportFilesInternal(false)
    const needsLegacyFont = this.explicitFontPreferences == null && this.fonts.length === 0
    const needsRuntimeDefaults =
      needsLegacyFont ||
      stageConfig.run == null ||
      stageConfig.audioAttenuation == null ||
      stageConfig.audioMaxDistance == null ||
      stageConfig.maxFPS == null ||
      stageConfig.autoSetCollisionLayer == null

    if (!needsRuntimeDefaults) return baseFiles

    const projected: Files = {}
    for (const [p, f] of fileEntries(baseFiles)) setFile(projected, p, f)

    const { width, height } = this.viewportSize
    let legacyFontName: string | null = null
    if (needsLegacyFont) {
      const font = createBasicChineseFontFamily()
      const fontConfigPath = getFontConfigPath(font.name)
      if (getFile(projected, fontConfigPath) == null) {
        for (const [p, f] of fileEntries(font.export())) {
          if (getFile(projected, p) == null) setFile(projected, p, f)
        }
        legacyFontName = font.name
      }
    }

    const stagePatch: JsonObject = { ...stageConfig }
    if (stagePatch.run == null) stagePatch.run = { width, height }
    if (stagePatch.audioAttenuation == null) {
      stagePatch.audioAttenuation = this.isCameraEnabled ? 1 : disabledAudioAttenuationFlag
    }
    if (stagePatch.audioMaxDistance == null) {
      stagePatch.audioMaxDistance = Math.max(width, height) * maxAudioAttenuationViewportScale
    }
    if (stagePatch.maxFPS == null) stagePatch.maxFPS = this.maxFPS ?? 60
    if (stagePatch.map == null) {
      stagePatch.map = { width: this.stage.mapWidth, height: this.stage.mapHeight, mode: this.stage.mapMode }
    }
    if (stagePatch.layerSortMode == null && this.stage.layerSortMode !== LayerSortMode.Default) {
      stagePatch.layerSortMode = this.stage.layerSortMode
    }
    if (stagePatch.autoSetCollisionLayer == null) {
      stagePatch.autoSetCollisionLayer = !this.stage.physics.enabled
    }
    if (legacyFontName != null && stagePatch.fontPreferences == null) {
      stagePatch.fontPreferences = [legacyFontName, 'default']
    }
    setFile(projected, projectConfigFilePath, fromText(projectConfigFileName, formatJson(stagePatch)))
    return projected
  }

  /** Export a playable snapshot without unfinished generation state. */
  readonly exportGame: () => ProjectSerialized

  /** Detect AI Interaction in stage and sprite code, independent of any stored description. */
  usesAIInteraction() {
    return aiPlayerPattern.test(this.stage.code) || this.sprites.some((sprite) => aiPlayerPattern.test(sprite.code))
  }

  /** Whether running this game requires a signed-in user. */
  requiresSignInToRun() {
    return this.usesAIInteraction()
  }
}

const aiPlayerPattern = /\sai\.Player/

/** Get full name for project, which stands for a globally unique identifier for the project */
export function fullName(owner: string, name: string) {
  return `${owner}/${name}`
}

function orderBy<T extends Sprite | Sound>(list: T[], order: string[] | undefined) {
  if (order == null || order.length === 0) return list
  const orderMap = new Map(order.map((id, idx) => [id, idx]))
  return list.slice().sort((a, b) => {
    const ai = a.persistedId != null ? orderMap.get(a.persistedId) ?? -1 : -1
    const bi = b.persistedId != null ? orderMap.get(b.persistedId) ?? -1 : -1
    return ai - bi
  })
}

export { MapMode }
