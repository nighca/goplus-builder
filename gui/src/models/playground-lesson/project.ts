import { computed, markRaw, reactive } from 'vue'
import { z } from 'zod'
import { ProjectType } from '@/apis/project'
import { prefixFiles, type Files } from '../common/file'
import { fromPortableLayout, toPortableLayout } from '../common/portable-layout'
import { MediaPlanner, ProjectInput } from '../common/project-io'
import {
  PathConflictError,
  fileEntries,
  findPathConflict,
  indexOccupiedPaths,
  isValidProjectPath,
  setFile
} from '../common/project-path'
import { JsonSource, TextSource, emitJsonConfig, parseJsonFile } from '../common/source'
import { Project } from '../project'
import { GameProject } from '../game/project'
import { ensureValidImageName, ensureValidVideoName } from './asset-name'
import { Image, getImageConfigPath } from './image'
import { Video, getVideoConfigPath } from './video'

export const configFilePath = 'index.json'
export const mainLessonFilePath = 'main_lesson.gox'

const playgroundLessonProjectConfigSchema = z.object({
  /** The embedded learner project. */
  project: z.object({
    /** Selects the editor the learner gets; `spx` is the only one so far. */
    type: z.literal('spx'),
    /** Directory holding the embedded project's files, without trailing slash. */
    root: z.string()
  }),
  /** The route initially displayed in the editor. */
  inEditorPath: z.string(),
  /** Copilot instructions supplied by the lesson author. */
  copilotContext: z.string()
})
export type PlaygroundLessonProjectConfig = z.infer<typeof playgroundLessonProjectConfigSchema>

function isValidEmbeddedRoot(root: string): boolean {
  if (!isValidProjectPath(root)) return false
  if (root === 'assets' || root === configFilePath || root === mainLessonFilePath) return false
  if (root.startsWith('assets/images/') || root === 'assets/images') return false
  if (root.startsWith('assets/videos/') || root === 'assets/videos') return false
  return true
}

/** A lesson that runs an author-written tutorial program alongside the learner’s embedded game. */
export class PlaygroundLessonProject extends Project {
  readonly type = ProjectType.PlaygroundLesson
  /** XGo source for the author-written program that drives the lesson. */
  lessonCode = ''
  setLessonCode(code: string) {
    this.lessonCode = code
  }

  /** The embedded SPX game that the learner edits and runs. */
  readonly project = new GameProject(this.key == null ? null : `${this.key}/game`)

  /** Lesson settings, including the learner’s starting view and Copilot context. */
  config: PlaygroundLessonProjectConfig = {
    project: { type: 'spx', root: 'project' },
    inEditorPath: '',
    copilotContext: ''
  }
  setConfig(config: Partial<PlaygroundLessonProjectConfig>) {
    const next: PlaygroundLessonProjectConfig = {
      ...this.config,
      ...config,
      project: config.project != null ? { ...this.config.project, ...config.project } : this.config.project
    }
    if (next.project.root !== this.config.project.root) {
      this.assertEmbeddedRootAvailable(next.project.root)
    }
    this.config = next
  }

  private configSource: JsonSource<PlaygroundLessonProjectConfig> | null = null
  private lessonCodeSource: TextSource | null = null
  private unclaimedFiles: Files = markRaw({})

  /** Check that required outer lesson paths do not collide with unclaimed files or the embedded root. */
  assertRequiredPathsAvailable(paths: string[]) {
    const { occupiedFiles, occupiedDirs } = indexOccupiedPaths(this.unclaimedFiles)
    const embeddedPrefix = this.config.project.root + '/'
    for (const target of paths) {
      if (target === this.config.project.root || target.startsWith(embeddedPrefix)) {
        throw new PathConflictError(target, this.config.project.root)
      }
      const conflict = findPathConflict(occupiedFiles, occupiedDirs, target)
      if (conflict != null) throw new PathConflictError(target, conflict)
    }
  }

  private assertEmbeddedRootAvailable(root: string) {
    if (!isValidEmbeddedRoot(root)) {
      throw new PathConflictError(root, root, `Invalid or overlapping embedded project root "${root}"`)
    }
    const { occupiedFiles, occupiedDirs } = indexOccupiedPaths(this.unclaimedFiles)
    const rootPrefix = root + '/'
    for (const file of occupiedFiles) {
      if (file === root || file.startsWith(rootPrefix) || root.startsWith(file + '/')) {
        throw new PathConflictError(root, file)
      }
    }
    if (occupiedDirs.has(root)) {
      throw new PathConflictError(root, root)
    }
    for (const video of this.videos) {
      const p = getVideoConfigPath(video.name)
      if (p.startsWith(rootPrefix)) throw new PathConflictError(root, p)
    }
    for (const image of this.images) {
      const p = getImageConfigPath(image.name)
      if (p.startsWith(rootPrefix)) throw new PathConflictError(root, p)
    }
  }

  /** Lesson-local videos the tutorial program can play by name. */
  readonly videos: Video[] = []
  /** Attaches the video to this lesson, choosing an available video name if needed. */
  addVideo(video: Video) {
    const name = ensureValidVideoName(video.name, this.videos)
    this.assertRequiredPathsAvailable([getVideoConfigPath(name)])
    video.setName(name)
    video.setProject(this)
    this.videos.push(video)
  }

  removeVideo(id: string) {
    const index = this.videos.findIndex((video) => video.id === id)
    if (index < 0) throw new Error(`video ${id} not found`)
    const [video] = this.videos.splice(index, 1)
    video.setProject(null)
  }

  /** Lesson-local images packaged with the lesson, separate from the game’s assets. */
  readonly images: Image[] = []
  /** Attaches the image to this lesson, choosing an available image name if needed. */
  addImage(image: Image) {
    const name = ensureValidImageName(image.name, this.images)
    this.assertRequiredPathsAvailable([getImageConfigPath(name)])
    image.setName(name)
    image.setProject(this)
    this.images.push(image)
  }

  removeImage(id: string) {
    const index = this.images.findIndex((image) => image.id === id)
    if (index < 0) throw new Error(`image ${id} not found`)
    const [image] = this.images.splice(index, 1)
    image.setProject(null)
  }

  private clearMedia() {
    this.videos.splice(0).forEach((video) => video.setProject(null))
    this.images.splice(0).forEach((image) => image.setProject(null))
  }

  constructor(key: string | null = null) {
    super(key)
    const lesson = reactive(this) as this
    const lessonFiles = computed(() => lesson.exportLessonFiles())
    const gameFiles = computed(() => toPortableLayout(lesson.project.export()))
    this.exportFiles = () => {
      const merged: Files = {}
      const { occupiedFiles, occupiedDirs } = indexOccupiedPaths(lessonFiles.value)
      for (const [path, file] of fileEntries(lessonFiles.value)) setFile(merged, path, file)
      for (const [path, file] of fileEntries(prefixFiles(gameFiles.value, lesson.config.project.root))) {
        const conflict = findPathConflict(occupiedFiles, occupiedDirs, path)
        if (conflict != null) throw new PathConflictError(path, conflict)
        setFile(merged, path, file)
      }
      return merged
    }
    this.addDisposer(() => {
      lesson.project.dispose()
      lesson.clearMedia()
    })
    return lesson
  }

  protected readonly exportFiles: () => Files

  protected async loadFiles(files: Files, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const input = new ProjectInput(files)
    const index = input.claimFile(configFilePath)
    if (index == null) throw new Error(`file ${configFilePath} not found`)
    const lessonFile = input.claimFile(mainLessonFilePath)
    if (lessonFile == null) throw new Error(`file ${mainLessonFilePath} not found`)

    const [parsedConfig, lessonCodeSource, loadedVideos, loadedImages] = await Promise.all([
      parseJsonFile(index, signal),
      TextSource.load(lessonFile, signal),
      Video.loadAll(input, signal),
      Image.loadAll(input, signal)
    ])
    const config = playgroundLessonProjectConfigSchema.parse(parsedConfig.raw)
    if (!isValidEmbeddedRoot(config.project.root)) {
      throw new Error(`Invalid embedded project root "${config.project.root}"`)
    }
    const videos: Video[] = []
    for (const video of loadedVideos) {
      video.setName(ensureValidVideoName(video.name, videos))
      videos.push(video)
    }
    const images: Image[] = []
    for (const image of loadedImages) {
      image.setName(ensureValidImageName(image.name, images))
      images.push(image)
    }

    const gameFiles = input.extractSubtree(config.project.root)
    const game = await fromPortableLayout(gameFiles, ProjectType.Game, signal)
    const unclaimed = input.unclaimed()

    await this.project.load(game, signal)
    signal?.throwIfAborted()
    this.getSignal().throwIfAborted()
    this.configSource = new JsonSource(parsedConfig.raw, config, parsedConfig.rawFile, parsedConfig.format)
    this.lessonCodeSource = lessonCodeSource
    this.unclaimedFiles = unclaimed
    this.config = config
    this.setLessonCode(lessonCodeSource.baseline)
    this.clearMedia()
    for (const video of videos) {
      video.setProject(this)
      this.videos.push(video)
    }
    for (const image of images) {
      image.setProject(this)
      this.images.push(image)
    }
  }

  private exportLessonFiles(): Files {
    const planner = new MediaPlanner()
    planner.protectFiles(this.unclaimedFiles)
    planner.reserveRequired(configFilePath)
    planner.reserveRequired(mainLessonFilePath)
    for (const video of this.videos) video.collectMedia(planner)
    for (const image of this.images) image.collectMedia(planner)
    planner.plan()

    const emitted: Files = {
      [configFilePath]: emitJsonConfig(configFilePath, this.configSource, this.config),
      [mainLessonFilePath]: (this.lessonCodeSource ?? new TextSource('', null)).export(
        mainLessonFilePath,
        this.lessonCode,
        true
      )!
    }
    for (const video of this.videos) {
      for (const [p, f] of fileEntries(video.exportConfigFiles(planner))) setFile(emitted, p, f)
    }
    for (const image of this.images) {
      for (const [p, f] of fileEntries(image.exportConfigFiles(planner))) setFile(emitted, p, f)
    }
    return planner.buildFiles(emitted)
  }
}
