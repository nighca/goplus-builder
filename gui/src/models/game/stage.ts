/**
 * @file class Stage
 * @desc Object-model definition for Stage & Costume
 */

import { reactive } from 'vue'
import { filename } from '@/utils/path'
import { Disposable } from '@/utils/disposable'
import type { Files } from '../common/file'
import { MediaPlanner, ProjectInput } from '../common/project-io'
import { fileEntries, setFile } from '../common/project-path'
import { TextSource, recallRuntimeId, rememberRuntimeId } from '../common/source'
import type { Size } from '../common'
import { ensureValidBackdropName, ensureValidWidgetName } from './common/asset-name'
import { Backdrop, type RawBackdropConfig } from './backdrop'
import { BackdropGen } from './gen/backdrop-gen'
import { type RawWidgetConfig, type Widget, loadWidget } from './widget'
import type { GameProject } from './project'

export type StageInits = {
  backdropIndex: number
  mapWidth?: number
  mapHeight?: number
  mapMode?: MapMode
  physics?: Physics
  layerSortMode?: LayerSortMode
  /** Additional config not recognized by builder */
  extraConfig?: object
}

type RawMapConfig = {
  width?: number
  height?: number
  mode?: string
}

type RawPhysicsConfig = {
  /** If physics engine enabled */
  physics?: boolean
  /** Global gravity scaling factor, default 1 */
  globalGravity?: number
  /** Global friction scaling factor, default 1 */
  globalFriction?: number
  /** Global air drag scaling factor, default 1 */
  globalAirDrag?: number
}

export type RawStageConfig = RawPhysicsConfig & {
  backdrops?: RawBackdropConfig[]
  backdropIndex?: number
  widgets?: RawWidgetConfig[]
  builder_widgetOrder?: string[]
  map?: RawMapConfig
  /** whether to auto set collision layer, default true */
  autoSetCollisionLayer?: boolean
  // For compatibility
  scenes?: RawBackdropConfig[]
  sceneIndex?: number
  costumes?: RawBackdropConfig[]
  currentCostumeIndex?: number
  layerSortMode?: LayerSortMode
}

export type MapSize = {
  width: number
  height: number
}

export type Physics = {
  enabled: boolean
  gravity?: number
  friction?: number
  airDrag?: number
}

export enum LayerSortMode {
  Default = '',
  Vertical = 'vertical'
}

export const stageCodeFilePaths = ['main.spx', 'index.spx', 'main.gmx', 'index.gmx']
const defaultStageCodeFilePath = stageCodeFilePaths[0]

export const defaultMapSize: MapSize = { width: 480, height: 360 }

type StageOrigins = {
  codeSource: TextSource | null
  codeFilePath: string
  loadedBackdrops: Backdrop[]
  widgetOrderExplicit: boolean
  mapWidthExplicit: boolean
  mapHeightExplicit: boolean
  mapModeExplicit: boolean
}

export class Stage extends Disposable {
  project: GameProject | null = null
  setProject(project: GameProject | null) {
    this.project = project
  }

  code: string
  setCode(code: string) {
    this.code = code
  }
  codeFilePath: string

  backdrops: Backdrop[]
  private defaultBackdropId: string | null = null
  private pendingBackdropIndex: number

  get defaultBackdrop(): Backdrop | null {
    if (this.defaultBackdropId != null) {
      const found = this.backdrops.find((b) => b.id === this.defaultBackdropId)
      if (found != null) return found
    }
    return this.backdrops[this.pendingBackdropIndex] ?? this.backdrops[0] ?? null
  }

  setDefaultBackdrop(id: string) {
    const found = this.backdrops.find((b) => b.id === id)
    if (found == null) throw new Error(`backdrop ${id} not found`)
    this.defaultBackdropId = found.id
  }

  get backdropIndex(): number {
    if (this.defaultBackdropId != null) {
      const idx = this.backdrops.findIndex((b) => b.id === this.defaultBackdropId)
      if (idx >= 0) return idx
    }
    return this.pendingBackdropIndex
  }

  private prepareAddBackdrop(backdrop: Backdrop, preserve: boolean) {
    if (!preserve) {
      const newBackdropName = ensureValidBackdropName(backdrop.name, this)
      backdrop.setName(newBackdropName)
    }
    backdrop.setStage(this)
  }

  /** Add given backdrop to stage. */
  addBackdrop(
    backdrop: Backdrop,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    this.prepareAddBackdrop(backdrop, preserve)
    this.backdrops.push(backdrop)
    if (this.defaultBackdropId == null && this.backdrops.length - 1 === this.pendingBackdropIndex) {
      this.defaultBackdropId = backdrop.id
    }
  }

  /** Add a backdrop after the specified reference backdrop. */
  addBackdropAfter(
    /** Backdrop to be added */
    backdrop: Backdrop,
    /** ID of the backdrop to insert after */
    referenceId: string,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    const index = this.backdrops.findIndex((s) => s.id === referenceId)
    if (index === -1) throw new Error(`backdrop ${referenceId} not found`)
    this.prepareAddBackdrop(backdrop, preserve)
    this.backdrops.splice(index + 1, 0, backdrop)
  }

  removeBackdrop(id: string): void {
    const idx = this.backdrops.findIndex((s) => s.id === id)
    if (idx === -1) {
      throw new Error(`backdrop ${id} not found`)
    }
    const [removedBackdrop] = this.backdrops.splice(idx, 1)
    removedBackdrop.setStage(null)
    if (this.defaultBackdropId === id) {
      this.defaultBackdropId = this.backdrops[0]?.id ?? null
    }
  }

  /** Move a backdrop within the backdrops array, without changing the default backdrop */
  moveBackdrop(from: number, to: number) {
    if (from < 0 || from >= this.backdrops.length) throw new Error(`invalid from index: ${from}`)
    if (to < 0 || to >= this.backdrops.length) throw new Error(`invalid to index: ${to}`)
    if (from === to) return
    const [backdrop] = this.backdrops.splice(from, 1)
    this.backdrops.splice(to, 0, backdrop)
  }

  /** Ongoing backdrop generations in this stage. */
  backdropGens: BackdropGen[]
  hasBackdropName(name: string) {
    return this.backdrops.some((b) => b.name === name) || this.backdropGens.some((g) => g.name === name)
  }
  private prepareAddBackdropGen(gen: BackdropGen, preserve: boolean) {
    if (!preserve) {
      const newName = ensureValidBackdropName(gen.settings.name, this)
      gen.setSettings({ name: newName })
    }
    gen.setParent(this)
  }
  /** Add given backdrop generation to stage. */
  addBackdropGen(
    gen: BackdropGen,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    this.prepareAddBackdropGen(gen, preserve)
    this.backdropGens.push(gen)
  }
  removeBackdropGen(id: string) {
    const idx = this.backdropGens.findIndex((g) => g.id === id)
    if (idx === -1) throw new Error(`backdrop gen ${id} not found`)
    const [gen] = this.backdropGens.splice(idx, 1)
    gen.dispose()
  }

  widgets: Widget[]
  private detachedWidgetsZorder: string[]
  widgetOrderExplicit: boolean

  /** Drawing order of widgets (derived from project's interleaved zorder when attached). */
  get widgetsZorder(): string[] {
    if (this.project != null) return this.project.getWidgetZorderIds()
    return this.detachedWidgetsZorder
  }
  set widgetsZorder(ids: string[]) {
    if (this.project != null) this.project.setWidgetZorderIds(ids)
    else this.detachedWidgetsZorder = ids
  }

  private prepareAddWidget(widget: Widget, preserve: boolean) {
    if (!preserve) {
      const newName = ensureValidWidgetName(widget.name, this)
      widget.setName(newName)
    }
    widget.setStage(this)
    widget.addDisposer(() => widget.setStage(null))
  }

  /** Add given widget to stage. */
  addWidget(
    widget: Widget,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    this.prepareAddWidget(widget, preserve)
    this.widgets.push(widget)

    if (this.project != null) {
      this.project.ensureWidgetInZorder(widget.id)
    } else if (!this.detachedWidgetsZorder.includes(widget.id)) {
      this.detachedWidgetsZorder = [...this.detachedWidgetsZorder, widget.id]
    }
  }

  /** Add a widget after the specified reference widget. */
  addWidgetAfter(
    /** Widget to be added */
    widget: Widget,
    /** ID of the widget to insert after */
    referenceId: string,
    /**
     * Preserve the name as-is; otherwise correct it to satisfy naming rules and avoid conflicts.
     * Used when loading or cloning existing data.
     */
    preserve = false
  ) {
    const index = this.widgets.findIndex((s) => s.id === referenceId)
    if (index === -1) throw new Error(`widget ${referenceId} not found`)
    this.prepareAddWidget(widget, preserve)
    this.widgets.splice(index + 1, 0, widget)

    if (this.project != null) {
      this.project.ensureWidgetInZorderAfter(widget.id, referenceId)
    } else if (!this.detachedWidgetsZorder.includes(widget.id)) {
      const idx = this.detachedWidgetsZorder.indexOf(referenceId)
      if (idx === -1) this.detachedWidgetsZorder.push(widget.id)
      else this.detachedWidgetsZorder.splice(idx + 1, 0, widget.id)
    }
  }

  removeWidget(id: string): void {
    const idx = this.widgets.findIndex((s) => s.id === id)
    if (idx === -1) {
      throw new Error(`widget ${id} not found`)
    }
    const [widget] = this.widgets.splice(idx, 1)
    widget.dispose()

    if (this.project != null) {
      this.project.removeWidgetFromZorder(id)
    } else {
      this.detachedWidgetsZorder = this.detachedWidgetsZorder.filter((v) => v !== id)
    }
  }

  /** Move a widget within the widgets list, without changing drawing order (`zorder`). */
  moveWidget(from: number, to: number) {
    if (from < 0 || from >= this.widgets.length) throw new Error(`invalid from index: ${from}`)
    if (to < 0 || to >= this.widgets.length) throw new Error(`invalid to index: ${to}`)
    if (from === to) return
    const [widget] = this.widgets.splice(from, 1)
    this.widgets.splice(to, 0, widget)
    this.widgetOrderExplicit = true
  }

  private setWidgetZorderIdx(id: string, newIdx: number | ((idx: number, length: number) => number)) {
    const current = this.widgetsZorder
    const idx = current.findIndex((v) => v === id)
    if (idx < 0) throw new Error(`widget ${id} not found in zorder`)
    const newIdxVal = typeof newIdx === 'function' ? newIdx(idx, current.length) : newIdx
    const next = current.filter((v) => v !== id)
    next.splice(newIdxVal, 0, id)
    this.widgetsZorder = next
  }
  upWidgetZorder(id: string) {
    this.setWidgetZorderIdx(id, (i, len) => Math.min(i + 1, len - 1))
  }
  downWidgetZorder(id: string) {
    this.setWidgetZorderIdx(id, (i) => Math.max(i - 1, 0))
  }
  topWidgetZorder(id: string) {
    this.setWidgetZorderIdx(id, (_, len) => len - 1)
  }
  bottomWidgetZorder(id: string) {
    this.setWidgetZorderIdx(id, 0)
  }

  mapWidth: number
  setMapWidth(mapWidth: number) {
    this.mapWidth = mapWidth
  }

  mapHeight: number
  setMapHeight(mapHeight: number) {
    this.mapHeight = mapHeight
  }

  mapMode: MapMode
  setMapMode(mapMode: MapMode) {
    this.mapMode = mapMode
  }

  getMapSize(): Size {
    return { width: this.mapWidth, height: this.mapHeight }
  }

  physics: Physics
  setPhysics(physics: Physics) {
    this.physics = physics
  }

  layerSortMode: LayerSortMode
  setLayerSortMode(layerSortMode: LayerSortMode) {
    this.layerSortMode = layerSortMode
  }

  extraConfig: object
  setExtraConfig(extraConfig: object) {
    this.extraConfig = extraConfig
  }

  readonly codeSource: TextSource | null
  readonly loadedBackdrops: Backdrop[]

  constructor(code: string = '', inits?: Partial<StageInits>, origins?: StageOrigins) {
    super()
    this.code = code
    this.codeFilePath = origins?.codeFilePath ?? defaultStageCodeFilePath
    this.codeSource = origins?.codeSource ?? null
    this.loadedBackdrops = origins?.loadedBackdrops ?? []
    this.backdrops = []
    this.pendingBackdropIndex = inits?.backdropIndex ?? 0
    this.backdropGens = []
    this.widgets = []
    this.detachedWidgetsZorder = []
    this.widgetOrderExplicit = origins?.widgetOrderExplicit ?? false
    this.addDisposer(() => {
      this.backdropGens.splice(0).forEach((g) => g.dispose())
      this.widgets.splice(0).forEach((w) => w.dispose())
      this.detachedWidgetsZorder = []
    })
    this.mapWidth = inits?.mapWidth ?? defaultMapSize.width
    this.mapHeight = inits?.mapHeight ?? defaultMapSize.height
    this.mapMode = inits?.mapMode ?? MapMode.fillRatio
    this.physics = inits?.physics ?? { enabled: false }
    this.layerSortMode = inits?.layerSortMode ?? LayerSortMode.Default
    this.extraConfig = inits?.extraConfig ?? {}
    return reactive(this) as this
  }

  static async load(
    {
      backdrops: backdropConfigs,
      backdropIndex,
      widgets: widgetConfigs,
      builder_widgetOrder: widgetOrder,
      scenes: sceneConfigs,
      sceneIndex,
      costumes: costumeConfigs,
      currentCostumeIndex,
      map,
      physics: physicsEnabled,
      globalGravity,
      globalFriction,
      globalAirDrag,
      layerSortMode,
      autoSetCollisionLayer: _autoSetCollisionLayer,
      ...extraConfig
    }: RawStageConfig,
    filesOrInput: Files | ProjectInput,
    options?: { configFile?: import('../common/file').File | null }
  ) {
    const input = filesOrInput instanceof ProjectInput ? filesOrInput : new ProjectInput(filesOrInput)
    let foundCodePath: string | null = null
    let codeFile = null
    for (const candidate of stageCodeFilePaths) {
      const f = input.claimFile(candidate)
      if (f != null) {
        foundCodePath = candidate
        codeFile = f
        break
      }
    }
    const codeSource = await TextSource.load(codeFile)
    const rawBackdrops = backdropConfigs ?? sceneConfigs ?? costumeConfigs ?? []
    const backdrops = await Promise.all(
      rawBackdrops.map((c, idx) =>
        Backdrop.load(c, input, { runtimeId: recallRuntimeId(options?.configFile, `backdrop:${idx}`) })
      )
    )

    const resolvedBackdropIndex = backdropIndex ?? sceneIndex ?? currentCostumeIndex ?? 0
    const stage = new Stage(
      codeSource.baseline,
      {
        backdropIndex: resolvedBackdropIndex,
        mapWidth: map?.width,
        mapHeight: map?.height,
        mapMode: getMapMode(map?.mode),
        layerSortMode,
        extraConfig
      },
      {
        codeSource,
        codeFilePath: foundCodePath ?? defaultStageCodeFilePath,
        loadedBackdrops: [...backdrops],
        widgetOrderExplicit: widgetOrder != null,
        mapWidthExplicit: map?.width != null,
        mapHeightExplicit: map?.height != null,
        mapModeExplicit: map?.mode != null
      }
    )

    for (const backdrop of backdrops) {
      stage.addBackdrop(backdrop, true)
    }
    if (backdrops[resolvedBackdropIndex] != null) {
      stage.setDefaultBackdrop(backdrops[resolvedBackdropIndex].id)
    }

    const backdropGenNames = input.listResourceDirs('assets/backdrop-gens', 'index.json')
    if (backdropGenNames.length > 0) {
      const backdropGenFiles = input.claimMatching((p) =>
        backdropGenNames.some((name) => p.startsWith(`assets/backdrop-gens/${name}/`))
      )
      const backdropGens = await BackdropGen.loadAll(backdropGenFiles)
      for (const gen of backdropGens) {
        stage.addBackdropGen(gen, true)
      }
    }

    const loadedWidgets = (widgetConfigs ?? []).map((c, idx) =>
      loadWidget(c, recallRuntimeId(options?.configFile, `widget:${idx}`))
    )
    const orderedWidgets = orderWidgets(loadedWidgets, widgetOrder)
    for (const widget of orderedWidgets) {
      stage.addWidget(widget, true)
    }
    // Preserve original drawing order (from zorder) in detachedWidgetsZorder even when widget list is ordered differently.
    stage.detachedWidgetsZorder = loadedWidgets.map((w) => w.id)

    stage.setPhysics({
      enabled: physicsEnabled === true,
      gravity: globalGravity,
      friction: globalFriction,
      airDrag: globalAirDrag
    })
    return stage
  }

  collectMedia(planner: MediaPlanner) {
    const willEmitCode =
      this.codeSource == null ? true : this.code !== this.codeSource.baseline || this.codeSource.rawFile != null
    if (willEmitCode) planner.reserveRequired(this.codeFilePath)
    for (let i = 0; i < this.backdrops.length; i++) {
      const backdrop = this.backdrops[i]
      backdrop.collectMedia(planner, 'assets', this.backdropMediaUseId(i, backdrop))
    }
  }

  private backdropMediaUseId(index: number, backdrop: Backdrop) {
    return `stage:backdrop:${index}:${backdrop.id}`
  }

  exportConfigAndFiles(
    planner: MediaPlanner,
    { includeGens = false, configFile }: { includeGens?: boolean; configFile?: import('../common/file').File } = {}
  ): {
    backdrops: RawBackdropConfig[]
    backdropsChanged: boolean
    files: Files
    stageFields: RawStageConfig
  } {
    const files: Files = {}
    const codeFile =
      this.codeSource != null
        ? this.codeSource.export(this.codeFilePath, this.code, false)
        : new TextSource('', null).export(this.codeFilePath, this.code, true)
    if (codeFile != null) setFile(files, this.codeFilePath, codeFile)

    const backdropResults = this.backdrops.map((b, idx) => {
      const resolvedPath = planner.getRelativePath(this.backdropMediaUseId(idx, b))
      return b.exportConfig(resolvedPath)
    })
    const backdropsSame =
      this.backdrops.length === this.loadedBackdrops.length &&
      this.backdrops.every((b, i) => b === this.loadedBackdrops[i])
    const backdropsChanged = !backdropsSame || backdropResults.some((r) => r.changed)

    if (configFile != null) {
      for (let i = 0; i < this.backdrops.length; i++) {
        rememberRuntimeId(configFile, `backdrop:${i}`, this.backdrops[i].id)
      }
    }

    if (includeGens) {
      for (const gen of this.backdropGens) {
        for (const [p, f] of fileEntries(gen.export())) setFile(files, p, f)
      }
    }

    const stageFields: RawStageConfig = {
      backdrops: backdropResults.map((r) => r.config),
      backdropIndex: this.backdropIndex,
      map: { width: this.mapWidth, height: this.mapHeight, mode: this.mapMode },
      physics: this.physics.enabled,
      globalGravity: this.physics.gravity,
      globalFriction: this.physics.friction,
      globalAirDrag: this.physics.airDrag,
      layerSortMode: this.layerSortMode,
      autoSetCollisionLayer: !this.physics.enabled
    }

    return {
      backdrops: backdropResults.map((r) => r.config),
      backdropsChanged,
      files,
      stageFields
    }
  }

  /** Standalone export helper kept for isolated unit tests. */
  export({ includeGens = false }: { includeGens?: boolean } = {}): [RawStageConfig, Files] {
    const planner = new MediaPlanner()
    this.collectMedia(planner)
    planner.plan()
    const { stageFields, files } = this.exportConfigAndFiles(planner, { includeGens })
    const widgetsConfig: RawWidgetConfig[] = this.widgetsZorder.map((id) => {
      const widget = this.widgets.find((w) => w.id === id)
      if (widget == null) throw new Error(`widget ${id} not found`)
      return widget.export()
    })
    const config: RawStageConfig = {
      ...stageFields,
      widgets: widgetsConfig,
      ...this.extraConfig
    }
    return [config, planner.buildFiles(files)]
  }
}

function orderWidgets(widgets: Widget[], order: string[] | undefined): Widget[] {
  if (order == null || order.length === 0) return widgets
  const orderMap = new Map(order.map((id, idx) => [id, idx]))
  return widgets.slice().sort((a, b) => {
    const ai = a.persistedId != null ? orderMap.get(a.persistedId) ?? -1 : -1
    const bi = b.persistedId != null ? orderMap.get(b.persistedId) ?? -1 : -1
    return ai - bi
  })
}

// In Builder we support repeat, fillRatio, and actualSize.
export enum MapMode {
  // fill = 'fill',
  repeat = 'repeat',
  fillRatio = 'fillRatio',
  actualSize = 'actualSize'
  // fillCut = 'fillCut'
}

function getMapMode(mode?: string): MapMode {
  if (mode === 'repeat') return MapMode.repeat
  if (mode === 'actualSize') return MapMode.actualSize
  return MapMode.fillRatio
}

export { filename }
