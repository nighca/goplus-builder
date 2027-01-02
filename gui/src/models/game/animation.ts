import { reactive } from 'vue'
import { nanoid } from 'nanoid'

import { Disposable } from '@/utils/disposable'
import { ensureValidCostumeName, getAnimationName, validateAnimationName } from './common/asset-name'
import type { Files } from '../common/file'
import { FileSlot, MediaPlanner } from '../common/project-io'
import { JsonSource, type JsonObject } from '../common/source'
import type { Costume, RawCostumeConfig, Pivot as CostumePivot } from './costume'
import type { Sprite } from './sprite'
import type { Sound } from './sound'

type ActionConfig = {
  /** Sound name to play */
  play?: string
  // not supported by builder:
  costumes?: unknown
}

/** GUI default FPS for newly created animations. */
export const defaultFps = 10

/** SPX runtime default FPS when `frameFps` is omitted or zero. */
export const spxDefaultFps = 25

/** Convert a requested duration in seconds into a positive integer FPS without IEEE-754 drift. */
export function fpsFromDuration(frameCount: number, duration: number): number {
  if (frameCount <= 0 || !Number.isFinite(duration) || duration <= 0) return defaultFps
  return Math.max(1, Math.ceil((frameCount / duration) * (1 - 1e-12)))
}

export enum AnimationSoundPlayback {
  /** Play once and let the sound complete independently of the animation. */
  Once = 'once',
  /** Loop during each animation playback and stop when the animation stops. */
  Loop = 'loop'
}

export type AnimationInits = {
  id?: string
  /** Positive integer playback speed in frames per second. */
  frameFps?: number
  /** Duration (in seconds) for animation to be played once. */
  duration?: number
  sound?: string
  soundPlayback?: AnimationSoundPlayback
  onStartSound?: string | null
  onPlaySound?: string | null
}

export type RawAnimationConfig = {
  builder_id?: string
  frameFrom?: string
  frameTo?: string
  frameFps?: number
  onPlay?: ActionConfig

  // legacy APIs, for compatibility only:
  from?: number | string
  to?: number | string
  fps?: number
  onStart?: ActionConfig

  // not supported by builder:
  duration?: number
  anitype?: number
  isLoop?: boolean
}

export type AnimationExportLoadOptions = {
  sounds: Sound[]
  includeId?: boolean
  includeSoundRefs?: boolean
  forcePersistId?: boolean
  runtimeId?: string
}

type AnimationOrigins = {
  persistedId: string | null
  jsonSource: JsonSource<RawAnimationConfig> | null
  frameFromId: string | null
  frameToId: string | null
  unresolvedOnStartSound: string | null
  unresolvedOnPlaySound: string | null
}

export class Animation extends Disposable {
  id: string
  persistedId: string | null

  sprite: Sprite | null = null
  setSprite(sprite: Sprite | null) {
    this.sprite = sprite
  }

  name: string
  setName(name: string) {
    const err = validateAnimationName(name, this.sprite)
    if (err != null) throw new Error(`invalid name ${name}: ${err.en}`)
    this.name = name
  }

  /** First frame costume ID in `sprite.allCostumes` when attached. */
  frameFromId: string | null = null
  /** Last frame costume ID in `sprite.allCostumes` when attached (may precede `frameFromId` for reverse playback). */
  frameToId: string | null = null

  /** Detached frames owned by this animation before it is added to a sprite. */
  private detachedCostumes: Costume[] = []

  /** Frames played by this animation, in playback order (inclusive range, supporting reverse playback). */
  get costumes(): Costume[] {
    if (this.sprite != null && this.frameFromId != null && this.frameToId != null) {
      const all = this.sprite.allCostumes
      const fromIdx = all.findIndex((c) => c.id === this.frameFromId)
      const toIdx = all.findIndex((c) => c.id === this.frameToId)
      if (fromIdx === -1 || toIdx === -1) return []
      if (fromIdx <= toIdx) return all.slice(fromIdx, toIdx + 1)
      return all.slice(toIdx, fromIdx + 1).reverse()
    }
    return this.detachedCostumes
  }

  /** Inclusive index bounds in `sprite.allCostumes`, or null when detached/empty. */
  getFrameBounds(): { fromIdx: number; toIdx: number; minIdx: number; maxIdx: number } | null {
    if (this.sprite == null || this.frameFromId == null || this.frameToId == null) return null
    const all = this.sprite.allCostumes
    const fromIdx = all.findIndex((c) => c.id === this.frameFromId)
    const toIdx = all.findIndex((c) => c.id === this.frameToId)
    if (fromIdx === -1 || toIdx === -1) return null
    return {
      fromIdx,
      toIdx,
      minIdx: Math.min(fromIdx, toIdx),
      maxIdx: Math.max(fromIdx, toIdx)
    }
  }

  setFrameRange(frameFromId: string | null, frameToId: string | null) {
    this.frameFromId = frameFromId
    this.frameToId = frameToId
  }

  hasCostumeName(name: string) {
    return this.costumes.some((c) => c.name === name)
  }

  /** Replace this animation's detached frames (before attaching to a sprite) or update detached frames. */
  setCostumes(
    costumes: Costume[],
    /**
     * Preserve frame names and duration; otherwise correct names and initialize zero duration.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    const prevCount = this.costumes.length
    for (const costume of costumes) {
      if (!preserve) {
        costume.setName(ensureValidCostumeName(costume.name, this), true)
      }
      costume.setParent(this.sprite ?? this)
    }
    if (this.sprite != null) {
      this.detachedCostumes = []
      if (costumes.length === 0) {
        this.frameFromId = null
        this.frameToId = null
      } else {
        for (const costume of costumes) {
          if (!this.sprite.allCostumes.includes(costume)) {
            this.sprite.addCostume(costume, preserve)
          }
        }
        this.frameFromId = costumes[0].id
        this.frameToId = costumes[costumes.length - 1].id
      }
    } else {
      this.detachedCostumes = [...costumes]
      if (costumes.length > 0 && this.pendingDuration != null) {
        if (this.pendingDuration > 0) {
          this.frameFps = fpsFromDuration(costumes.length, this.pendingDuration)
          this.zeroDuration = false
        } else {
          this.zeroDuration = true
        }
        this.pendingDuration = null
      } else if (!preserve && (this.zeroDuration || (prevCount === 0 && this.frameFps <= 0))) {
        this.zeroDuration = false
        this.frameFps = defaultFps
      }
    }
  }

  applyCostumesPivotChange(dCostumePivot: CostumePivot) {
    for (const c of this.costumes) {
      c.setPivot({
        x: c.pivot.x + dCostumePivot.x,
        y: c.pivot.y + dCostumePivot.y
      })
    }
  }

  /** Authoritative positive integer playback speed in frames per second. */
  frameFps: number
  setFrameFps(fps: number) {
    if (!Number.isInteger(fps) || fps < 1) throw new Error(`invalid frameFps: ${fps}`)
    this.frameFps = fps
    this.zeroDuration = false
    this.pendingDuration = null
  }

  private pendingDuration: number | null = null
  private zeroDuration = false

  /** Effective duration (in seconds) derived from frame count and integer `frameFps`. */
  get duration(): number {
    if (this.zeroDuration) return 0
    if (this.pendingDuration != null) return this.pendingDuration
    const count = this.costumes.length
    if (count === 0) return 0
    return count / this.frameFps
  }

  setDuration(duration: number) {
    if (duration === 0) {
      this.zeroDuration = true
      this.pendingDuration = null
      return
    }
    this.zeroDuration = false
    const count = this.costumes.length
    if (count === 0) {
      this.pendingDuration = duration
      return
    }
    this.pendingDuration = null
    this.frameFps = fpsFromDuration(count, duration)
  }

  /** Sound ID played once via `onStart.play`. */
  onStartSoundId: string | null = null
  /** Sound ID looped via `onPlay.play`. */
  onPlaySoundId: string | null = null
  private unresolvedOnStartSound: string | null = null
  private unresolvedOnPlaySound: string | null = null
  private preferredPlayback: AnimationSoundPlayback = AnimationSoundPlayback.Once

  get sound(): string | null {
    return this.onPlaySoundId ?? this.onStartSoundId
  }

  setSound(soundId: string | null) {
    if (soundId == null) {
      this.onStartSoundId = null
      this.onPlaySoundId = null
      this.unresolvedOnStartSound = null
      this.unresolvedOnPlaySound = null
      return
    }
    if (this.preferredPlayback === AnimationSoundPlayback.Loop) {
      this.onPlaySoundId = soundId
      this.unresolvedOnPlaySound = null
      this.onStartSoundId = null
      this.unresolvedOnStartSound = null
    } else {
      this.onStartSoundId = soundId
      this.unresolvedOnStartSound = null
      this.onPlaySoundId = null
      this.unresolvedOnPlaySound = null
    }
  }

  get soundPlayback(): AnimationSoundPlayback {
    if (this.onPlaySoundId != null) return AnimationSoundPlayback.Loop
    if (this.onStartSoundId != null) return AnimationSoundPlayback.Once
    return this.preferredPlayback
  }

  setSoundPlayback(playback: AnimationSoundPlayback) {
    this.preferredPlayback = playback
    const current = this.sound
    if (current == null) return
    if (playback === AnimationSoundPlayback.Loop) {
      this.onPlaySoundId = current
      this.onStartSoundId = null
      this.unresolvedOnStartSound = null
    } else {
      this.onStartSoundId = current
      this.onPlaySoundId = null
      this.unresolvedOnPlaySound = null
    }
  }

  setOnStartSound(soundId: string | null) {
    this.onStartSoundId = soundId
    this.unresolvedOnStartSound = null
  }

  setOnPlaySound(soundId: string | null) {
    this.onPlaySoundId = soundId
    this.unresolvedOnPlaySound = null
  }

  /** Clear references to a removed project sound independently across `onStart` and `onPlay`. */
  clearSoundReference(soundId: string) {
    if (this.onStartSoundId === soundId) this.onStartSoundId = null
    if (this.onPlaySoundId === soundId) this.onPlaySoundId = null
  }

  private readonly jsonSource: JsonSource<RawAnimationConfig> | null

  constructor(name: string, inits?: AnimationInits, origins?: AnimationOrigins) {
    super()
    this.name = name
    this.id = origins?.persistedId ?? inits?.id ?? nanoid()
    this.persistedId = origins != null ? origins.persistedId : inits?.id ?? null
    this.frameFps = inits?.frameFps ?? defaultFps
    if (inits?.duration != null && inits?.frameFps == null) {
      if (inits.duration === 0) this.zeroDuration = true
      else this.pendingDuration = inits.duration
    }
    if (inits?.onStartSound !== undefined || inits?.onPlaySound !== undefined) {
      this.onStartSoundId = inits.onStartSound ?? null
      this.onPlaySoundId = inits.onPlaySound ?? null
      this.preferredPlayback = this.onPlaySoundId != null ? AnimationSoundPlayback.Loop : AnimationSoundPlayback.Once
    } else {
      this.preferredPlayback = inits?.soundPlayback ?? AnimationSoundPlayback.Once
      if (inits?.sound != null) this.setSound(inits.sound)
    }
    this.frameFromId = origins?.frameFromId ?? null
    this.frameToId = origins?.frameToId ?? null
    this.unresolvedOnStartSound = origins?.unresolvedOnStartSound ?? null
    this.unresolvedOnPlaySound = origins?.unresolvedOnPlaySound ?? null
    this.jsonSource = origins?.jsonSource ?? null

    return reactive(this) as this
  }

  clone(
    preserveId = false,
    options?: {
      costumeIdMap?: Map<string, string>
      cloneMap?: Map<FileSlot, FileSlot>
    }
  ): Animation {
    const costumeIdMap = options?.costumeIdMap
    const cloneMap = options?.cloneMap ?? new Map<FileSlot, FileSlot>()
    const mappedFromId =
      costumeIdMap != null && this.frameFromId != null ? costumeIdMap.get(this.frameFromId) ?? null : null
    const mappedToId = costumeIdMap != null && this.frameToId != null ? costumeIdMap.get(this.frameToId) ?? null : null

    const animation = new Animation(
      this.name,
      {
        id: preserveId ? this.id : undefined,
        frameFps: this.frameFps,
        onStartSound: this.onStartSoundId,
        onPlaySound: this.onPlaySoundId
      },
      {
        persistedId: preserveId ? this.persistedId : null,
        jsonSource: this.jsonSource?.clone() ?? null,
        frameFromId: mappedFromId,
        frameToId: mappedToId,
        unresolvedOnStartSound: this.unresolvedOnStartSound,
        unresolvedOnPlaySound: this.unresolvedOnPlaySound
      }
    )
    animation.preferredPlayback = this.preferredPlayback
    animation.zeroDuration = this.zeroDuration
    animation.pendingDuration = this.pendingDuration

    if (costumeIdMap == null) {
      const clonedCostumes = this.costumes.map((c) => c.clone(preserveId, cloneMap))
      animation.setCostumes(clonedCostumes, true)
    }
    return animation
  }

  /**
   * Create instance with default inits
   * NOTE: the "default" means default behavior for builder, not the default behavior of spx
   */
  static create(nameBase: string, costumes: Costume[], inits?: AnimationInits) {
    const animation = new Animation(getAnimationName(null, nameBase), inits)
    animation.setCostumes(costumes)
    return animation
  }

  static load(
    name: string,
    rawConfig: RawAnimationConfig,
    costumes: Costume[],
    { sounds, includeId = true, runtimeId }: AnimationExportLoadOptions
  ): [animation: Animation, animationCostumeIds: string[]] {
    const { builder_id: rawId, frameFrom, frameTo, frameFps, from, to, fps, onPlay, onStart } = rawConfig
    const finalFrom = frameFrom ?? from
    const finalTo = frameTo ?? to
    if (finalFrom == null || finalTo == null) throw new Error(`from and to expected for Animation ${name}`)
    const fromIndex = getCostumeIndex(costumes, finalFrom)
    const toIndex = getCostumeIndex(costumes, finalTo)
    const fromCostume = costumes[fromIndex]
    const toCostume = costumes[toIndex]
    if (fromCostume == null || toCostume == null) {
      throw new Error(`costume range [${finalFrom}, ${finalTo}] out of bounds for Animation ${name}`)
    }

    const rawRate = frameFps ?? fps
    const effectiveFps = rawRate != null && rawRate > 0 ? Math.round(rawRate) : spxDefaultFps

    let onStartSoundId: string | null = null
    let unresolvedOnStartSound: string | null = null
    if (onStart?.play != null) {
      const sound = sounds.find((s) => s.name === onStart.play)
      if (sound != null) onStartSoundId = sound.id
      else unresolvedOnStartSound = onStart.play
    }

    let onPlaySoundId: string | null = null
    let unresolvedOnPlaySound: string | null = null
    if (onPlay?.play != null) {
      const sound = sounds.find((s) => s.name === onPlay.play)
      if (sound != null) onPlaySoundId = sound.id
      else unresolvedOnPlaySound = onPlay.play
    }

    const persistedId = includeId ? rawId ?? null : null
    const baseline: RawAnimationConfig = {
      frameFrom: fromCostume.name,
      frameTo: toCostume.name,
      frameFps: effectiveFps,
      builder_id: persistedId ?? undefined,
      onStart: onStart?.play != null ? { play: onStart.play } : undefined,
      onPlay: onPlay?.play != null ? { play: onPlay.play } : undefined
    }
    const jsonSource = new JsonSource(rawConfig as JsonObject, baseline)

    const animation = new Animation(
      name,
      {
        id: persistedId ?? runtimeId,
        frameFps: effectiveFps,
        onStartSound: onStartSoundId,
        onPlaySound: onPlaySoundId
      },
      {
        persistedId,
        jsonSource,
        frameFromId: fromCostume.id,
        frameToId: toCostume.id,
        unresolvedOnStartSound,
        unresolvedOnPlaySound
      }
    )

    const minIdx = Math.min(fromIndex, toIndex)
    const maxIdx = Math.max(fromIndex, toIndex)
    const rangeCostumes =
      fromIndex <= toIndex ? costumes.slice(minIdx, maxIdx + 1) : costumes.slice(minIdx, maxIdx + 1).reverse()
    animation.detachedCostumes = rangeCostumes
    const rangeIds = rangeCostumes.map((c) => c.id)
    return [animation, rangeIds]
  }

  /** Export only this animation's JSON config entry inside `fAnimations`. */
  exportConfig({
    sounds,
    includeId = true,
    includeSoundRefs = true,
    forcePersistId = false
  }: AnimationExportLoadOptions): { config: RawAnimationConfig; changed: boolean } {
    const frames = this.costumes
    const fromName = frames[0]?.name
    const toName = frames[frames.length - 1]?.name

    const resolveSoundName = (soundId: string | null, unresolved: string | null) => {
      if (!includeSoundRefs) return undefined
      if (soundId != null) return sounds.find((s) => s.id === soundId)?.name
      return unresolved ?? undefined
    }

    const onStartName = resolveSoundName(this.onStartSoundId, this.unresolvedOnStartSound)
    const onPlayName = resolveSoundName(this.onPlaySoundId, this.unresolvedOnPlaySound)

    const effectiveFps = this.frameFps > 0 ? this.frameFps : defaultFps

    const current: RawAnimationConfig = {
      frameFrom: fromName,
      frameTo: toName,
      frameFps: effectiveFps,
      builder_id: includeId ? this.persistedId ?? (forcePersistId ? this.id : undefined) : undefined,
      onStart: onStartName != null ? { play: onStartName } : undefined,
      onPlay: onPlayName != null ? { play: onPlayName } : undefined
    }

    if (this.jsonSource == null) {
      const clean: RawAnimationConfig = {
        frameFrom: fromName,
        frameTo: toName,
        frameFps: effectiveFps
      }
      if (onStartName != null) clean.onStart = { play: onStartName }
      if (onPlayName != null) clean.onPlay = { play: onPlayName }
      if (includeId) clean.builder_id = this.persistedId ?? this.id
      return { config: clean, changed: true }
    }

    const patched = this.jsonSource.patch(current, (draft, changedKeys) => {
      if (changedKeys.has('frameFrom')) delete draft.from
      if (changedKeys.has('frameTo')) delete draft.to
      if (changedKeys.has('frameFps')) delete draft.fps
      // Preserve unknown keys inside onStart/onPlay when only `play` was removed.
      for (const actionKey of ['onStart', 'onPlay'] as const) {
        if (!changedKeys.has(actionKey) || current[actionKey] != null) continue
        const origAction = this.jsonSource!.raw[actionKey]
        if (origAction != null && typeof origAction === 'object' && !Array.isArray(origAction)) {
          const rest = { ...(origAction as JsonObject) }
          delete rest.play
          if (Object.keys(rest).length > 0) draft[actionKey] = rest
        }
      }
    })
    return { config: patched.value as RawAnimationConfig, changed: patched.changed }
  }

  /** Standalone export helper kept for isolated unit tests. */
  export(
    basePath: string,
    { sounds, includeId = true, includeSoundRefs = true }: AnimationExportLoadOptions
  ): [RawAnimationConfig, RawCostumeConfig[], Files] {
    const planner = new MediaPlanner()
    const frames = this.costumes
    frames.forEach((c, idx) => c.collectMedia(planner, basePath, `anim-frame:${idx}:${c.id}`))
    planner.plan()
    const costumeConfigs = frames.map(
      (c, idx) => c.exportConfig(planner.getRelativePath(`anim-frame:${idx}:${c.id}`), { includeId }).config
    )
    const { config } = this.exportConfig({ sounds, includeId, includeSoundRefs })
    return [config, costumeConfigs, planner.buildFiles({})]
  }
}

function getCostumeIndex(costumes: Costume[], costume: string | number) {
  if (typeof costume === 'number') return costume
  const index = costumes.findIndex((c) => c.name === costume)
  if (index === -1) throw new Error(`costume ${costume} not found`)
  return index
}
