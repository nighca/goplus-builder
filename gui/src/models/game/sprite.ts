/**
 * @file class Sprite
 * @desc Object-model definition for Sprite & Costume
 */

import { isEqual } from 'lodash'
import { reactive } from 'vue'
import { normalizeDegree } from '@/utils/utils'
import { join } from '@/utils/path'
import { Disposable } from '@/utils/disposable'
import { fromConfig, type Files } from '../common/file'
import { FileSlot, MediaPlanner, ProjectInput } from '../common/project-io'
import { fileEntries, setFile } from '../common/project-path'
import {
  JsonSource,
  TextSource,
  emitJsonConfig,
  parseJsonFile,
  recallRuntimeId,
  rememberRuntimeId,
  type JsonObject
} from '../common/source'
import {
  ensureValidAnimationName,
  ensureValidCostumeName,
  getSpriteName,
  validateSpriteName
} from './common/asset-name'
import type { AssetMetadata } from './common/asset'
import { type RawCostumeConfig, Costume, type Pivot as CostumePivot } from './costume'
import { Animation, type RawAnimationConfig } from './animation'
import { CostumeGen, type RawCostumeGenConfig } from './gen/costume-gen'
import { AnimationGen, type RawAnimationGenConfig } from './gen/animation-gen'
import { Monitor } from './widget/monitor'
import type { GameProject } from './project'
import { nanoid } from 'nanoid'
import type { Sound } from './sound'

export enum RotationStyle {
  None = 'none',
  Normal = 'normal',
  LeftRight = 'left-right'
}

export enum PhysicsMode {
  KinematicPhysics = 'kinematic',
  DynamicPhysics = 'dynamic',
  StaticPhysics = 'static',
  NoPhysics = 'no'
}

export enum State {
  Default = 'default',
  Die = 'die',
  Step = 'step',
  // not supported by builder:
  Turn = 'turn',
  Glide = 'glide'
}

export type Pivot = {
  /** The x offset. Positive value means right direction, negative means left direction. */
  x: number
  /** The y offset. Positive value means up direction, negative means down direction. */
  y: number
}

export type CollisionPivot = {
  /** The x offset. Positive value means right direction, negative means left direction. */
  x: number
  /** The y offset. Positive value means up direction, negative means down direction. */
  y: number
}

export enum CollisionShapeType {
  /** No collision */
  None = 'none',
  /** Automatically sized collider. Bounding box of non-transparent pixels in the sprite's default costume will be used. */
  Auto = 'auto',
  Circle = 'circle',
  Rect = 'rect',
  Capsule = 'capsule',
  Polygon = 'polygon'
}

/**
 * CollisionShapeParams specify numeric parameters for each CollisionShapeType:
 * - Rect: [width, height]
 * - Circle: [radius]
 * - Capsule: [radius, height]
 * - Polygon: [x1, y1, x2, y2, ...] — vertex coordinates in (x, y) pairs
 * - None / Auto: []
 */
export type CollisionShapeParams = number[]

export type SpriteInits = {
  id?: string
  heading?: number
  /**
   * The x offset of the sprite's origin position from center of the map.
   * Positive value means right direction, negative means left direction.
   */
  x?: number
  /**
   * The y offset of the sprite's origin position from center of the map.
   * Positive value means up direction, negative means down direction.
   */
  y?: number
  size?: number
  rotationStyle?: RotationStyle
  costumeIndex?: number
  visible?: boolean
  physicsMode?: PhysicsMode
  isDraggable?: boolean
  animationBindings?: Record<string, string | undefined>
  /** Offset of the sprite’s collider center from the sprite's origin position. */
  collisionPivot?: CollisionPivot
  collisionShapeType?: CollisionShapeType
  collisionShapeParams?: CollisionShapeParams
  assetMetadata?: AssetMetadata
  /** Additional config not recognized by builder */
  extraConfig?: object
}

export type RawSpriteConfig = Omit<SpriteInits, 'id' | 'animationBindings' | 'assetMetadata' | 'extraConfig'> & {
  builder_id?: string
  builder_assetMetadata?: AssetMetadata
  builder_animationOrder?: string[]
  /** Same as costumeIndex, for compatibility only */
  currentCostumeIndex?: number
  costumes?: RawCostumeConfig[]
  fAnimations?: Record<string, RawAnimationConfig | undefined>
  defaultAnimation?: string
  animBindings?: Record<string, string | undefined>
  /**
   * Offset of the sprite’s pivot from the top-left corner.
   * @deprecated Use the costume pivot (`Costume.x`, `Costume.y`) instead.
   */
  pivot?: Pivot
  // Not supported by builder:
  costumeSet?: unknown
  costumeMPSet?: unknown
  mAnimations?: unknown
  tAnimations?: unknown
}

type SpriteOrigins = {
  persistedId: string | null
  jsonSource: JsonSource<RawSpriteConfig> | null
  codeSource: TextSource | null
  loadedCostumes: Costume[]
  loadedAnimations: Animation[]
  animationOrderExplicit: boolean
  unresolvedBindings: Record<string, string>
}

export const spriteAssetPath = 'assets/sprites'

export function getSpriteAssetPath(name: string) {
  return join(spriteAssetPath, name)
}

export function getSpriteCodeFilePath(name: string) {
  return `${name}.spx`
}

export const spriteConfigFileName = 'index.json'

export function getSpriteConfigPath(name: string) {
  return join(getSpriteAssetPath(name), spriteConfigFileName)
}

const spriteContentGensDirName = 'gens'
const spriteContentGensConfigFileName = 'index.json'

function getSpriteContentGensBasePath(name: string) {
  return join(getSpriteAssetPath(name), spriteContentGensDirName)
}

function getSpriteContentGensConfigPath(name: string) {
  return join(getSpriteContentGensBasePath(name), spriteContentGensConfigFileName)
}

type RawSpriteContentGensConfig = {
  costumeConfigs?: RawCostumeGenConfig[]
  animationConfigs?: RawAnimationGenConfig[]
}

export type SpriteExportLoadOptions = {
  sounds: Sound[]
  includeId?: boolean
  includeCode?: boolean
  includeAssetMetadata?: boolean
  includeSoundRefs?: boolean
}

export class Sprite extends Disposable {
  id: string
  persistedId: string | null

  project: GameProject | null = null
  setProject(project: GameProject | null) {
    this.project = project
  }

  name: string
  setName(name: string) {
    const err = validateSpriteName(name, this.project)
    if (err != null) throw new Error(`invalid name ${name}: ${err.en}`)
    const oldName = this.name
    if (name !== oldName) {
      this.project?.assertRequiredPathsAvailable([getSpriteConfigPath(name), getSpriteCodeFilePath(name)], this)
    }
    this.name = name
    if (name !== oldName && this.project != null) {
      for (const widget of this.project.stage.widgets) {
        if (widget instanceof Monitor && widget.target === oldName) {
          widget.setTarget(name)
        }
      }
    }
  }

  code: string
  setCode(code: string) {
    this.code = code
  }
  get codeFilePath() {
    return getSpriteCodeFilePath(this.name)
  }

  /** Complete ordered costume sequence matching `costumes` in `index.json`, including animation frames. */
  allCostumes: Costume[]

  private defaultCostumeId: string | null = null
  private pendingCostumeIndex: number

  /** Ordinary costumes not currently inside any animation's frame range. */
  get costumes(): Costume[] {
    if (this.animations.length === 0) return this.allCostumes
    const animatedIds = this.getAnimatedCostumeIds()
    if (animatedIds.size === 0) return this.allCostumes
    return this.allCostumes.filter((c) => !animatedIds.has(c.id))
  }

  get defaultCostume(): Costume | null {
    if (this.defaultCostumeId != null) {
      const found = this.allCostumes.find((c) => c.id === this.defaultCostumeId)
      if (found != null) return found
    }
    return this.allCostumes[this.pendingCostumeIndex] ?? this.allCostumes[0] ?? null
  }

  setDefaultCostume(id: string) {
    const found = this.allCostumes.find((c) => c.id === id)
    if (found == null) throw new Error(`costume ${id} not found`)
    this.defaultCostumeId = found.id
  }

  private getAnimatedCostumeIds(excludeAnimationId?: string): Set<string> {
    const ids = new Set<string>()
    for (const animation of this.animations) {
      if (excludeAnimationId != null && animation.id === excludeAnimationId) continue
      for (const frame of animation.costumes) ids.add(frame.id)
    }
    return ids
  }

  private getAnimationSnapshot(): Array<{ id: string; name: string; frameIds: string[] }> {
    return this.animations.map((a) => ({
      id: a.id,
      name: a.name,
      frameIds: a.costumes.map((c) => c.id)
    }))
  }

  removeCostume(id: string) {
    const idx = this.allCostumes.findIndex((c) => c.id === id)
    if (idx === -1) throw new Error(`costume ${id} not found`)
    for (const animation of this.animations) {
      const bounds = animation.getFrameBounds()
      if (bounds != null && bounds.minIdx <= idx && idx <= bounds.maxIdx) {
        throw new Error(`costume ${this.allCostumes[idx].name} is used by animation ${animation.name}`)
      }
    }
    const [costume] = this.allCostumes.splice(idx, 1)
    costume.setParent(null)
    if (this.defaultCostumeId === id) {
      this.defaultCostumeId = this.allCostumes[0]?.id ?? null
    }
  }

  private prepareAddCostume(costume: Costume, preserve: boolean) {
    if (!preserve) {
      const newCostumeName = ensureValidCostumeName(costume.name, this)
      costume.setName(newCostumeName, true)
    }
    costume.setParent(this)
  }

  /** Add given costume to sprite. */
  addCostume(
    costume: Costume,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    this.prepareAddCostume(costume, preserve)
    this.allCostumes.push(costume)
    if (this.defaultCostumeId == null && this.allCostumes.length - 1 === this.pendingCostumeIndex) {
      this.defaultCostumeId = costume.id
    }
  }

  /** Add given costume after the specified reference costume. */
  addCostumeAfter(
    /** Costume to be added */
    costume: Costume,
    /** ID of the reference costume */
    referenceId: string,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    const index = this.allCostumes.findIndex((c) => c.id === referenceId)
    if (index === -1) throw new Error(`costume ${referenceId} not found`)
    for (const animation of this.animations) {
      const bounds = animation.getFrameBounds()
      if (bounds != null && bounds.minIdx <= index && index < bounds.maxIdx) {
        throw new Error(`cannot insert costume inside animation ${animation.name} range`)
      }
    }
    this.prepareAddCostume(costume, preserve)
    this.allCostumes.splice(index + 1, 0, costume)
  }

  /** Move a costume within the ordinary costumes view, without changing default costume or animations. */
  moveCostume(from: number, to: number) {
    const ordinary = this.costumes
    if (from < 0 || from >= ordinary.length) throw new Error(`invalid from index: ${from}`)
    if (to < 0 || to >= ordinary.length) throw new Error(`invalid to index: ${to}`)
    if (from === to) return
    const fromAllIdx = this.allCostumes.indexOf(ordinary[from])
    const toAllIdx = this.allCostumes.indexOf(ordinary[to])
    this.moveAllCostume(fromAllIdx, toAllIdx)
  }

  /** Move a costume within `allCostumes`, refusing if it would alter any animation's frame sequence. */
  moveAllCostume(from: number, to: number) {
    if (from < 0 || from >= this.allCostumes.length) throw new Error(`invalid from index: ${from}`)
    if (to < 0 || to >= this.allCostumes.length) throw new Error(`invalid to index: ${to}`)
    if (from === to) return
    const before = this.getAnimationSnapshot()
    const [costume] = this.allCostumes.splice(from, 1)
    this.allCostumes.splice(to, 0, costume)
    for (const snap of before) {
      const anim = this.animations.find((a) => a.id === snap.id)
      const afterIds = anim?.costumes.map((c) => c.id) ?? []
      if (!isEqual(snap.frameIds, afterIds)) {
        // Restore original order before throwing so the sprite remains untouched.
        this.allCostumes.splice(to, 1)
        this.allCostumes.splice(from, 0, costume)
        throw new Error(`moving costume would change animation ${snap.name}`)
      }
    }
  }

  /** Get all costumes, including those in animations. */
  getAllCostumes() {
    return [...this.allCostumes]
  }

  /** Ongoing costume generations in this sprite. */
  costumeGens: CostumeGen[]
  hasCostumeName(name: string) {
    return this.allCostumes.some((c) => c.name === name) || this.costumeGens.some((g) => g.name === name)
  }
  private prepareAddCostumeGen(gen: CostumeGen, preserve: boolean) {
    if (!preserve) {
      const newName = ensureValidCostumeName(gen.name, this)
      gen.setSettings({ name: newName })
    }
    gen.setParent(this)
  }
  /** Add given costume generation to sprite. */
  addCostumeGen(
    gen: CostumeGen,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading existing data.
     */
    preserve = false
  ) {
    this.prepareAddCostumeGen(gen, preserve)
    this.costumeGens.push(gen)
  }
  removeCostumeGen(id: string) {
    const idx = this.costumeGens.findIndex((g) => g.id === id)
    if (idx === -1) throw new Error(`costume gen ${id} not found`)
    const [gen] = this.costumeGens.splice(idx, 1)
    gen.dispose()
  }

  animations: Animation[]

  removeAnimation(id: string, { removeUnusedFrames = false }: { removeUnusedFrames?: boolean } = {}) {
    const idx = this.animations.findIndex((a) => a.id === id)
    if (idx === -1) throw new Error(`animation ${id} not found`)
    const animation = this.animations[idx]
    const framesToConsider = removeUnusedFrames ? [...animation.costumes] : []
    this.animations.splice(idx, 1)
    Object.entries(this.animationBindings).forEach(([state, boundId]) => {
      if (boundId === animation.id) this.animationBindings[state] = undefined
    })
    animation.setSprite(null)
    animation.dispose()

    if (removeUnusedFrames && framesToConsider.length > 0) {
      const stillUsed = this.getAnimatedCostumeIds()
      for (const frame of framesToConsider) {
        if (stillUsed.has(frame.id)) continue
        const frameIdx = this.allCostumes.indexOf(frame)
        if (frameIdx >= 0) {
          this.allCostumes.splice(frameIdx, 1)
          frame.setParent(null)
          if (this.defaultCostumeId === frame.id) {
            this.defaultCostumeId = this.allCostumes[0]?.id ?? null
          }
        }
      }
    }
  }

  private prepareAddAnimation(animation: Animation, preserve: boolean) {
    if (!preserve) {
      const newAnimationName = ensureValidAnimationName(animation.name, this)
      animation.setName(newAnimationName)
    }
    const existingFrames = animation.costumes
    if (animation.frameFromId == null && existingFrames.length > 0) {
      for (const frame of existingFrames) {
        if (!this.allCostumes.includes(frame)) {
          if (preserve && this.allCostumes.some((c) => c.name === frame.name)) {
            frame.setName(`__animation_${animation.name}_${frame.name}`, true)
          }
          this.prepareAddCostume(frame, preserve)
          this.allCostumes.push(frame)
        }
      }
      animation.setFrameRange(existingFrames[0].id, existingFrames[existingFrames.length - 1].id)
    } else if (animation.frameFromId != null && animation.frameToId != null) {
      for (const frame of existingFrames) {
        frame.setParent(this)
      }
    }
    animation.setSprite(this)
  }

  /** Add given animation to sprite. */
  addAnimation(
    animation: Animation,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    this.prepareAddAnimation(animation, preserve)
    this.animations.push(animation)
  }

  /** Add given animation after the specified reference animation. */
  addAnimationAfter(
    /** Animation to be added */
    animation: Animation,
    /** ID of the reference animation */
    referenceId: string,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    const index = this.animations.findIndex((a) => a.id === referenceId)
    if (index === -1) throw new Error(`animation ${referenceId} not found`)
    this.prepareAddAnimation(animation, preserve)
    this.animations.splice(index + 1, 0, animation)
    this.animationOrderExplicit = true
  }

  /** Move an animation within the animations list, without changing frame order. */
  moveAnimation(from: number, to: number) {
    if (from < 0 || from >= this.animations.length) throw new Error(`invalid from index: ${from}`)
    if (to < 0 || to >= this.animations.length) throw new Error(`invalid to index: ${to}`)
    if (from === to) return
    const animation = this.animations[from]
    this.animations.splice(from, 1)
    this.animations.splice(to, 0, animation)
    this.animationOrderExplicit = true
  }

  /** Ongoing animation generations in this sprite. */
  animationGens: AnimationGen[]
  hasAnimationName(name: string) {
    return this.animations.some((a) => a.name === name) || this.animationGens.some((g) => g.name === name)
  }
  private prepareAddAnimationGen(gen: AnimationGen, preserve: boolean) {
    if (!preserve) {
      const newName = ensureValidAnimationName(gen.name, this)
      gen.setSettings({ name: newName })
    }
    gen.setParent(this)
  }
  /** Add given animation generation to sprite. */
  addAnimationGen(
    gen: AnimationGen,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading existing data.
     */
    preserve = false
  ) {
    this.prepareAddAnimationGen(gen, preserve)
    this.animationGens.push(gen)
  }
  removeAnimationGen(id: string) {
    const idx = this.animationGens.findIndex((g) => g.id === id)
    if (idx === -1) throw new Error(`animation gen ${id} not found`)
    const [gen] = this.animationGens.splice(idx, 1)
    gen.dispose()
  }

  private animationBindings: Record<string, string | undefined>
  private unresolvedBindings: Record<string, string>
  getAnimationBoundStates(animationId: string) {
    const states: State[] = []
    Object.entries(this.animationBindings).forEach(([state, id]) => {
      if (id === animationId) states.push(state as State)
    })
    return states
  }
  setAnimationBoundStates(
    animationId: string,
    states: State[],
    /** Whether to overwrite existing bindings */
    overwrite: boolean = true
  ) {
    for (const state of Object.keys(this.animationBindings)) {
      const bound = this.animationBindings[state]
      if (states.includes(state as State)) {
        if (bound != null && bound !== animationId && !overwrite) continue
        this.animationBindings[state] = animationId
        delete this.unresolvedBindings[state]
      } else if (bound === animationId) {
        this.animationBindings[state] = undefined
      }
    }
  }
  getDefaultAnimation() {
    return this.animations.find((a) => a.id === this.animationBindings[State.Default]) ?? null
  }

  heading: number
  setHeading(heading: number) {
    this.heading = heading
  }

  x: number
  setX(x: number) {
    this.x = x
  }

  y: number
  setY(y: number) {
    this.y = y
  }

  size: number
  setSize(size: number) {
    this.size = size
  }

  rotationStyle: RotationStyle
  setRotationStyle(rotationStyle: RotationStyle) {
    this.rotationStyle = rotationStyle
  }

  physicsMode: PhysicsMode
  setPhysicsMode(physicsMode: PhysicsMode) {
    this.physicsMode = physicsMode
    if (physicsMode !== PhysicsMode.NoPhysics && this.collisionShapeType === CollisionShapeType.None) {
      this.setCollisionShapeAuto()
    } else if (physicsMode === PhysicsMode.NoPhysics && this.collisionShapeType !== CollisionShapeType.None) {
      this.setCollisionShapeNone()
    }
  }

  visible: boolean
  setVisible(visible: boolean) {
    this.visible = visible
  }

  isDraggable: boolean
  setIsDraggable(isDraggable: boolean) {
    this.isDraggable = isDraggable
  }

  collisionPivot: CollisionPivot
  setCollisionPivot(p: CollisionPivot) {
    this.collisionPivot = p
  }

  collisionShapeType: CollisionShapeType
  collisionShapeParams: CollisionShapeParams
  private setCollisionShape(type: CollisionShapeType, params: CollisionShapeParams) {
    this.collisionShapeType = type
    this.collisionShapeParams = params
  }
  setCollisionShapeNone() {
    this.setCollisionShape(CollisionShapeType.None, [])
  }
  setCollisionShapeAuto() {
    this.setCollisionShape(CollisionShapeType.Auto, [])
  }
  setCollisionShapeCircle(radius: number) {
    this.setCollisionShape(CollisionShapeType.Circle, [radius])
  }
  setCollisionShapeRect(width: number, height: number) {
    this.setCollisionShape(CollisionShapeType.Rect, [width, height])
  }
  setCollisionShapeCapsule(radius: number, height: number) {
    this.setCollisionShape(CollisionShapeType.Capsule, [radius, height])
  }
  setCollisionShapePolygon(points: number[]) {
    this.setCollisionShape(CollisionShapeType.Polygon, points)
  }

  /**
   * Apply pivot change once per costume in `allCostumes` so shared animation frames
   * are never shifted twice.
   */
  applyCostumesPivotChange(dCostumePivot: CostumePivot) {
    for (const c of this.allCostumes) {
      c.setPivot({
        x: c.pivot.x + dCostumePivot.x,
        y: c.pivot.y + dCostumePivot.y
      })
    }
  }

  assetMetadata: AssetMetadata | null
  setAssetMetadata(metadata: AssetMetadata | null) {
    this.assetMetadata = metadata
  }

  extraConfig: object
  setExtraConfig(extraConfig: object) {
    this.extraConfig = extraConfig
  }

  private readonly jsonSource: JsonSource<RawSpriteConfig> | null
  private readonly codeSource: TextSource | null
  private readonly loadedCostumes: Costume[]
  private readonly loadedAnimations: Animation[]
  private animationOrderExplicit: boolean

  constructor(name: string, code: string = '', inits?: SpriteInits, origins?: SpriteOrigins) {
    super()
    this.name = name
    this.code = code
    this.allCostumes = []
    this.costumeGens = []
    this.animations = []
    this.animationGens = []
    this.addDisposer(() => {
      this.costumeGens.splice(0).forEach((g) => g.dispose())
      this.animations.splice(0).forEach((a) => a.dispose())
      this.animationGens.splice(0).forEach((g) => g.dispose())
    })
    this.animationBindings = {
      [State.Default]: undefined,
      [State.Die]: undefined,
      [State.Step]: undefined,
      [State.Turn]: undefined,
      [State.Glide]: undefined,
      ...inits?.animationBindings
    }
    this.unresolvedBindings = { ...origins?.unresolvedBindings }
    this.heading = inits?.heading ?? 0
    this.x = inits?.x ?? 0
    this.y = inits?.y ?? 0
    this.size = inits?.size ?? 0
    this.rotationStyle = inits?.rotationStyle ?? RotationStyle.Normal
    this.physicsMode = inits?.physicsMode ?? PhysicsMode.NoPhysics
    this.pendingCostumeIndex = inits?.costumeIndex ?? 0
    this.visible = inits?.visible ?? false
    this.isDraggable = inits?.isDraggable ?? false
    this.collisionPivot = inits?.collisionPivot ?? { x: 0, y: 0 }
    this.collisionShapeType = inits?.collisionShapeType ?? CollisionShapeType.None
    this.collisionShapeParams = inits?.collisionShapeParams ?? []
    this.id = origins?.persistedId ?? inits?.id ?? nanoid()
    this.persistedId = origins != null ? origins.persistedId : inits?.id ?? null
    this.assetMetadata = inits?.assetMetadata ?? null
    this.extraConfig = inits?.extraConfig ?? {}
    this.jsonSource = origins?.jsonSource ?? null
    this.codeSource = origins?.codeSource ?? null
    this.loadedCostumes = origins?.loadedCostumes ?? []
    this.loadedAnimations = origins?.loadedAnimations ?? []
    this.animationOrderExplicit = origins?.animationOrderExplicit ?? false
    return reactive(this) as this
  }

  /**
   * Adjust position & size to fit current project
   * TODO: review the relation between `autoFit` & `Sprite.create` / `asset2Sprite` / `Project addSprite`
   */
  async autoFit() {
    const { defaultCostume, project } = this
    if (project == null) throw new Error('`autoFit` should be called after added to a project')
    if (defaultCostume != null) {
      const [mapSize, costumeSize] = await Promise.all([project.stage.getMapSize(), defaultCostume.getSize()])
      let size = this.size
      if (mapSize != null) {
        // ensure the sprite's size no larger than half-of-mapSize
        size = Math.min(mapSize.width / 2 / costumeSize.width, mapSize.height / 2 / costumeSize.height, this.size)
        this.setSize(size)
      }
      // ensure the sprite placed in the center of stage
      this.setX(0)
      this.setY(0)
    }
  }

  /** Create sprite within builder (by user actions) */
  static create(nameBase: string, code?: string, inits?: SpriteInits) {
    return new Sprite(getSpriteName(null, nameBase), code, {
      heading: 90,
      x: 0,
      y: 0,
      size: 1,
      visible: true,
      ...inits
    })
  }

  static async load(
    name: string,
    filesOrInput: Files | ProjectInput,
    { sounds, includeId = true, includeCode = true, includeAssetMetadata = true }: SpriteExportLoadOptions
  ) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const pathPrefix = getSpriteAssetPath(name)
    const configFile = input.claimFile(join(pathPrefix, spriteConfigFileName))
    if (configFile == null) return null
    const parsed = await parseJsonFile(configFile)
    const raw = parsed.raw as RawSpriteConfig & JsonObject
    const {
      builder_id: rawId,
      builder_assetMetadata: metadata,
      builder_animationOrder: animationOrder,
      currentCostumeIndex,
      costumes: costumeConfigs,
      costumeSet,
      costumeMPSet,
      fAnimations: animationConfigs,
      mAnimations,
      tAnimations,
      defaultAnimation,
      animBindings,
      x,
      y,
      size,
      visible,
      heading,
      rotationStyle,
      physicsMode,
      costumeIndex,
      isDraggable,
      pivot: legacyPivot,
      collisionPivot,
      collisionShapeType,
      collisionShapeParams,
      ...extraConfig
    } = raw

    let codeSource: TextSource | null = null
    if (includeCode) {
      const codeFile = input.claimFile(getSpriteCodeFilePath(name))
      codeSource = await TextSource.load(codeFile)
    }

    const costumes: Costume[] = []
    if (costumeConfigs != null) {
      for (let i = 0; i < costumeConfigs.length; i++) {
        const config = costumeConfigs[i]
        const runtimeId = recallRuntimeId(configFile, `costume:${i}`)
        const costume = Costume.load(config, input, {
          basePath: pathPrefix,
          includeId,
          runtimeId,
          legacyPivotOffset: legacyPivot
        })
        costumes.push(costume)
      }
    } else {
      if (costumeSet != null) console.warn(`unsupported field: costumeSet for sprite ${name}`)
      else if (costumeMPSet != null) console.warn(`unsupported field: costumeMPSet for sprite ${name}`)
      else console.warn(`no costume found for sprite: ${name}`)
    }

    const animations: Animation[] = []
    if (animationConfigs != null) {
      for (const [animName, config] of Object.entries(animationConfigs)) {
        if (config == null) continue
        const runtimeId = recallRuntimeId(configFile, `animation:${animName}`)
        const [animation] = Animation.load(animName, config, costumes, { sounds, includeId, runtimeId })
        animations.push(animation)
      }
    }
    const orderedAnimations = orderAnimations(animations, animationOrder)

    const animationBindings: Record<string, string | undefined> = {
      [State.Default]: undefined,
      [State.Die]: undefined,
      [State.Step]: undefined,
      [State.Turn]: undefined,
      [State.Glide]: undefined
    }
    const unresolvedBindings: Record<string, string> = {}

    const resolveAnimationBinding = (stateKey: string, animName: string | undefined) => {
      if (animName == null) return
      const found = orderedAnimations.find((a) => a.name === animName)
      if (found != null) animationBindings[stateKey] = found.id
      else unresolvedBindings[stateKey] = animName
    }
    resolveAnimationBinding(State.Default, defaultAnimation)
    if (animBindings != null) {
      for (const [stateKey, animName] of Object.entries(animBindings)) {
        resolveAnimationBinding(stateKey, animName)
      }
    }

    const resolvedCostumeIndex = costumeIndex ?? currentCostumeIndex ?? 0
    const persistedId = includeId ? rawId ?? null : null
    const runtimeId = persistedId ?? recallRuntimeId(configFile, 'sprite')

    const baselineBindings: Record<string, string | undefined> | undefined =
      animBindings != null ? { ...animBindings } : undefined

    const baseline: RawSpriteConfig = {
      heading: heading ?? 0,
      x: x ?? 0,
      y: y ?? 0,
      size: size ?? 0,
      rotationStyle: rotationStyle ?? RotationStyle.Normal,
      physicsMode: physicsMode ?? PhysicsMode.NoPhysics,
      costumeIndex: resolvedCostumeIndex,
      visible: visible ?? false,
      isDraggable: isDraggable ?? false,
      collisionPivot: { x: collisionPivot?.x ?? 0, y: collisionPivot?.y ?? 0 },
      collisionShapeType: collisionShapeType ?? CollisionShapeType.None,
      collisionShapeParams: collisionShapeParams ?? [],
      costumes: costumeConfigs,
      fAnimations: animationConfigs,
      defaultAnimation,
      animBindings: baselineBindings,
      builder_id: persistedId ?? undefined,
      builder_assetMetadata: includeAssetMetadata ? metadata : undefined,
      builder_animationOrder: animationOrder
    }

    const jsonSource = new JsonSource(parsed.raw, baseline, parsed.rawFile, parsed.format)

    const sprite = new Sprite(
      name,
      codeSource?.baseline ?? '',
      {
        id: runtimeId,
        x,
        y,
        size,
        visible,
        heading,
        rotationStyle,
        physicsMode,
        costumeIndex: resolvedCostumeIndex,
        isDraggable,
        collisionPivot: collisionPivot != null ? { x: collisionPivot.x ?? 0, y: collisionPivot.y ?? 0 } : undefined,
        collisionShapeType,
        collisionShapeParams,
        animationBindings,
        assetMetadata: includeAssetMetadata ? metadata : undefined,
        extraConfig
      },
      {
        persistedId,
        jsonSource,
        codeSource,
        loadedCostumes: [...costumes],
        loadedAnimations: [...orderedAnimations],
        animationOrderExplicit: animationOrder != null,
        unresolvedBindings
      }
    )

    for (const costume of costumes) {
      sprite.addCostume(costume, true)
    }
    if (costumes[resolvedCostumeIndex] != null) {
      sprite.setDefaultCostume(costumes[resolvedCostumeIndex].id)
    }
    for (const animation of orderedAnimations) {
      sprite.addAnimation(animation, true)
    }

    const gensConfigPath = getSpriteContentGensConfigPath(name)
    const gensConfigFile = input.claimFile(gensConfigPath)
    if (gensConfigFile != null) {
      const gensBasePath = getSpriteContentGensBasePath(name)
      const gensFiles = input.claimMatching((p) => p.startsWith(gensBasePath + '/'))
      const parsedGens = await parseJsonFile(gensConfigFile)
      const { costumeConfigs: cGens = [], animationConfigs: aGens = [] } = parsedGens.raw as RawSpriteContentGensConfig
      for (const cc of cGens) {
        sprite.addCostumeGen(CostumeGen.load(cc, gensFiles, gensBasePath), true)
      }
      for (const ac of aGens) {
        sprite.addAnimationGen(AnimationGen.load(ac, gensFiles, gensBasePath), true)
      }
    }

    return sprite
  }

  static async loadAll(filesOrInput: Files | ProjectInput, options: SpriteExportLoadOptions) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    const spriteNames = input.listResourceDirs(spriteAssetPath, spriteConfigFileName)
    const sprites = (
      await Promise.all(
        spriteNames.map(async (spriteName) => {
          const sprite = await Sprite.load(spriteName, input, options)
          if (sprite == null) console.warn('failed to load sprite:', spriteName)
          return sprite
        })
      )
    ).filter((s): s is Sprite => s != null)
    return sprites
  }

  clone(preserveId = false, cloneMap = new Map<FileSlot, FileSlot>()) {
    const costumeIdMap = new Map<string, string>()
    const clonedCostumes = this.allCostumes.map((costume) => {
      const copy = costume.clone(preserveId, cloneMap)
      costumeIdMap.set(costume.id, copy.id)
      return copy
    })

    const animIdMap = new Map<string, string>()
    const clonedAnimations = this.animations.map((animation) => {
      const copy = animation.clone(preserveId, { costumeIdMap, cloneMap })
      animIdMap.set(animation.id, copy.id)
      return copy
    })

    const remappedBindings: Record<string, string | undefined> = {}
    for (const [state, animId] of Object.entries(this.animationBindings)) {
      remappedBindings[state] = animId != null ? animIdMap.get(animId) : undefined
    }

    const defaultIdx = this.defaultCostume != null ? this.allCostumes.indexOf(this.defaultCostume) : 0
    const sprite = new Sprite(
      this.name,
      this.code,
      {
        id: preserveId ? this.id : undefined,
        heading: this.heading,
        x: this.x,
        y: this.y,
        size: this.size,
        rotationStyle: this.rotationStyle,
        physicsMode: this.physicsMode,
        visible: this.visible,
        isDraggable: this.isDraggable,
        collisionPivot: { ...this.collisionPivot },
        collisionShapeType: this.collisionShapeType,
        collisionShapeParams: [...this.collisionShapeParams],
        costumeIndex: defaultIdx >= 0 ? defaultIdx : 0,
        animationBindings: remappedBindings,
        assetMetadata: this.assetMetadata ?? undefined,
        extraConfig: { ...this.extraConfig }
      },
      {
        persistedId: preserveId ? this.persistedId : null,
        jsonSource: this.jsonSource?.clone() ?? null,
        codeSource: this.codeSource != null ? new TextSource(this.codeSource.baseline, null) : null,
        loadedCostumes: clonedCostumes,
        loadedAnimations: clonedAnimations,
        animationOrderExplicit: this.animationOrderExplicit,
        unresolvedBindings: { ...this.unresolvedBindings }
      }
    )

    for (const costume of clonedCostumes) {
      sprite.addCostume(costume, true)
    }
    if (this.defaultCostumeId != null) {
      const mappedDefault = costumeIdMap.get(this.defaultCostumeId)
      if (mappedDefault != null) sprite.setDefaultCostume(mappedDefault)
    }
    for (const animation of clonedAnimations) {
      sprite.addAnimation(animation, true)
    }
    return sprite
  }

  collectMedia(
    planner: MediaPlanner,
    { includeCode = true, includeGens = false }: { includeCode?: boolean; includeGens?: boolean } = {}
  ) {
    const assetPath = getSpriteAssetPath(this.name)
    planner.reserveRequired(join(assetPath, spriteConfigFileName))
    if (includeCode) {
      const willEmitCode =
        this.codeSource == null ? true : this.code !== this.codeSource.baseline || this.codeSource.rawFile != null
      if (willEmitCode) planner.reserveRequired(getSpriteCodeFilePath(this.name))
    }
    for (let i = 0; i < this.allCostumes.length; i++) {
      const c = this.allCostumes[i]
      c.collectMedia(planner, assetPath, this.costumeMediaUseId(i, c))
    }
    if (includeGens && (this.costumeGens.length > 0 || this.animationGens.length > 0)) {
      planner.reserveRequired(getSpriteContentGensConfigPath(this.name))
    }
  }

  private costumeMediaUseId(index: number, costume: Costume) {
    return `sprite:${this.id}:costume:${index}:${costume.id}`
  }

  exportConfigFiles(
    planner: MediaPlanner,
    {
      includeCode = true,
      includeId = true,
      includeAssetMetadata = true,
      includeGens = false,
      includeSoundRefs = true,
      forcePersistId = false,
      sounds
    }: SpriteExportLoadOptions & { includeGens?: boolean; forcePersistId?: boolean }
  ): Files {
    const assetPath = getSpriteAssetPath(this.name)
    const files: Files = {}

    const hasLegacyPivot = this.jsonSource != null && this.jsonSource.raw.pivot != null
    const shouldDropLegacyPivot =
      hasLegacyPivot &&
      (this.allCostumes.length !== this.loadedCostumes.length ||
        this.allCostumes.some((c) => !this.loadedCostumes.includes(c) || c.hasPivotOrResolutionChanged()))

    const costumeResults = this.allCostumes.map((c, idx) => {
      const resolvedPath = planner.getRelativePath(this.costumeMediaUseId(idx, c))
      return c.exportConfig(resolvedPath, {
        includeId,
        forceWritePivot: shouldDropLegacyPivot
      })
    })
    const costumesOrderSame =
      this.allCostumes.length === this.loadedCostumes.length &&
      this.allCostumes.every((c, i) => c === this.loadedCostumes[i])
    const costumesChanged = !costumesOrderSame || costumeResults.some((r) => r.changed)

    const shouldEmitAnimOrder = includeId && this.animationOrderExplicit && this.animations.length > 0
    const animationResults = this.animations.map((a) => ({
      animation: a,
      ...a.exportConfig({ sounds, includeId, includeSoundRefs, forcePersistId: shouldEmitAnimOrder })
    }))
    const animationsOrderSame =
      this.animations.length === this.loadedAnimations.length &&
      this.animations.every((a, i) => a === this.loadedAnimations[i] && a.name === this.loadedAnimations[i].name)
    const animationsChanged = !animationsOrderSame || animationResults.some((r) => r.changed)

    const exportedFAnimations: Record<string, RawAnimationConfig> = {}
    for (const r of animationResults) {
      exportedFAnimations[r.animation.name] = r.config
    }

    const resolveBindingName = (stateKey: string): string | undefined => {
      const boundId = this.animationBindings[stateKey]
      if (boundId != null) {
        return this.animations.find((a) => a.id === boundId)?.name
      }
      return this.unresolvedBindings[stateKey]
    }

    const defaultAnimationName = resolveBindingName(State.Default)
    const animBindingsOut: Record<string, string | undefined> = {}
    const allBindingStates = new Set([...Object.keys(this.animationBindings), ...Object.keys(this.unresolvedBindings)])
    for (const stateKey of allBindingStates) {
      if (stateKey === State.Default) continue
      const targetName = resolveBindingName(stateKey)
      if (targetName != null) animBindingsOut[stateKey] = targetName
    }

    const currentCostumeIndex = (() => {
      if (this.defaultCostumeId != null) {
        const idx = this.allCostumes.findIndex((c) => c.id === this.defaultCostumeId)
        if (idx >= 0) return idx
      }
      return this.pendingCostumeIndex
    })()

    const effectiveId = includeId ? this.persistedId ?? (forcePersistId ? this.id : undefined) : undefined
    const currentAnimOrder = shouldEmitAnimOrder ? this.animations.map((a) => a.persistedId ?? a.id) : undefined

    const current: RawSpriteConfig = {
      heading: this.heading,
      x: this.x,
      y: this.y,
      size: this.size,
      rotationStyle: this.rotationStyle,
      physicsMode: this.physicsMode,
      costumeIndex: currentCostumeIndex,
      visible: this.visible,
      isDraggable: this.isDraggable,
      collisionPivot: { x: this.collisionPivot.x, y: this.collisionPivot.y },
      collisionShapeType: this.collisionShapeType,
      collisionShapeParams: [...this.collisionShapeParams],
      costumes:
        this.jsonSource != null && !costumesChanged
          ? this.jsonSource.baseline.costumes
          : costumeResults.map((r) => r.config),
      fAnimations:
        this.jsonSource != null && !animationsChanged
          ? this.jsonSource.baseline.fAnimations
          : Object.keys(exportedFAnimations).length > 0
            ? exportedFAnimations
            : this.jsonSource?.baseline.fAnimations != null &&
                Object.keys(this.jsonSource.baseline.fAnimations).length === 0
              ? {}
              : undefined,
      defaultAnimation: defaultAnimationName,
      animBindings:
        Object.keys(animBindingsOut).length > 0
          ? animBindingsOut
          : this.jsonSource?.baseline.animBindings != null &&
              Object.keys(this.jsonSource.baseline.animBindings).length === 0
            ? {}
            : undefined,
      builder_id: effectiveId,
      builder_assetMetadata: includeAssetMetadata ? this.assetMetadata ?? undefined : undefined,
      builder_animationOrder: currentAnimOrder
    }

    const configFile =
      this.jsonSource != null
        ? emitJsonConfig(spriteConfigFileName, this.jsonSource, current, (draft, changedKeys) => {
            if (changedKeys.has('costumeIndex')) delete draft.currentCostumeIndex
            if (shouldDropLegacyPivot) delete draft.pivot
          })
        : emitJsonConfig(spriteConfigFileName, null, {
            ...this.extraConfig,
            ...current,
            builder_id: includeId ? this.persistedId ?? this.id : undefined
          })

    rememberRuntimeId(configFile, 'sprite', this.id)
    for (let i = 0; i < this.allCostumes.length; i++) {
      rememberRuntimeId(configFile, `costume:${i}`, this.allCostumes[i].id)
    }
    for (const anim of this.animations) {
      rememberRuntimeId(configFile, `animation:${anim.name}`, anim.id)
    }

    setFile(files, join(assetPath, spriteConfigFileName), configFile)

    if (includeCode) {
      const codeFilePath = getSpriteCodeFilePath(this.name)
      const codeFile =
        this.codeSource != null
          ? this.codeSource.export(codeFilePath, this.code, false)
          : new TextSource('', null).export(codeFilePath, this.code, true)
      if (codeFile != null) setFile(files, codeFilePath, codeFile)
    }

    if (includeGens && (this.costumeGens.length > 0 || this.animationGens.length > 0)) {
      const gensBasePath = getSpriteContentGensBasePath(this.name)
      const costumeGenConfigs = this.costumeGens.map((gen) => {
        const [genConfig, genFiles] = gen.export(gensBasePath, { includeFinishResult: false })
        for (const [p, f] of fileEntries(genFiles)) setFile(files, p, f)
        return genConfig
      })
      const animationGenConfigs = this.animationGens.map((gen) => {
        const [genConfig, genFiles] = gen.export(gensBasePath, { includeFinishResult: false })
        for (const [p, f] of fileEntries(genFiles)) setFile(files, p, f)
        return genConfig
      })
      const gensConfig: RawSpriteContentGensConfig = {
        costumeConfigs: costumeGenConfigs,
        animationConfigs: animationGenConfigs
      }
      setFile(files, getSpriteContentGensConfigPath(this.name), fromConfig(spriteContentGensConfigFileName, gensConfig))
    }

    return files
  }

  export(options: SpriteExportLoadOptions & { includeGens?: boolean }): Files {
    const planner = new MediaPlanner()
    this.collectMedia(planner, { includeCode: options.includeCode ?? true, includeGens: options.includeGens ?? false })
    planner.plan()
    return planner.buildFiles(this.exportConfigFiles(planner, options))
  }
}

function orderAnimations(animations: Animation[], order: string[] | undefined): Animation[] {
  if (order == null || order.length === 0) return animations
  const orderMap = new Map(order.map((id, idx) => [id, idx]))
  return animations.slice().sort((a, b) => {
    const ai = a.persistedId != null ? orderMap.get(a.persistedId) ?? -1 : -1
    const bi = b.persistedId != null ? orderMap.get(b.persistedId) ?? -1 : -1
    return ai - bi
  })
}

export enum LeftRight {
  left = 'left',
  right = 'right'
}

export function headingToLeftRight(heading: number): LeftRight {
  heading = normalizeDegree(heading)
  if (heading >= 0) return LeftRight.right
  return LeftRight.left
}

export function leftRightToHeading(leftRight: LeftRight) {
  return leftRight === LeftRight.right ? 90 : -90
}
