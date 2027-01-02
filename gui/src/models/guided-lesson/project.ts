import { isEqual } from 'lodash'
import { markRaw, reactive } from 'vue'
import { z } from 'zod'
import { ProjectType } from '@/apis/project'
import type { Files } from '../common/file'
import { MediaPlanner, ProjectInput } from '../common/project-io'
import { JsonSource, TextSource, emitJsonConfig, parseJsonFile, readStrictUtf8 } from '../common/source'
import { Project } from '../project'

const configFilePath = 'index.json'
const promptFilePath = 'prompt.md'

const rawGuidedLessonConfigSchema = z.object({
  /** XBuilder route opened when the learner starts the lesson. */
  entrypoint: z.string()
})
type RawGuidedLessonConfig = z.infer<typeof rawGuidedLessonConfigSchema>

/** A lesson in which Copilot guides the learner from an author-selected starting page. */
export class GuidedLessonProject extends Project {
  readonly type = ProjectType.GuidedLesson
  /** XBuilder route opened when the learner starts the lesson. */
  entrypoint = ''
  setEntrypoint(entrypoint: string) {
    this.entrypoint = entrypoint
  }

  /** Author-written Markdown instructions for the Copilot guiding this lesson. */
  prompt = ''
  setPrompt(prompt: string) {
    this.prompt = prompt
  }

  private configSource: JsonSource<RawGuidedLessonConfig> | null = null
  private promptSource: TextSource | null = null
  private unclaimedFiles: Files = markRaw({})

  constructor(key: string | null = null) {
    super(key)
    return reactive(this) as this
  }

  protected async loadFiles(files: Files, signal?: AbortSignal) {
    const input = new ProjectInput(files)
    const index = input.claimFile(configFilePath)
    const promptFile = input.claimFile(promptFilePath)
    if (index == null || promptFile == null) {
      throw new Error(`Guided lesson requires ${configFilePath} and ${promptFilePath}`)
    }
    const [parsedConfig, promptSource, newConfigText] = await Promise.all([
      parseJsonFile(index, signal),
      TextSource.load(promptFile, signal),
      readStrictUtf8(index, signal)
    ])
    const { entrypoint } = rawGuidedLessonConfigSchema.parse(parsedConfig.raw)
    signal?.throwIfAborted()
    const unclaimed = input.unclaimed()
    const sameContent =
      entrypoint === this.entrypoint &&
      promptSource.baseline === this.prompt &&
      Object.keys(unclaimed).length === 0 &&
      Object.keys(this.unclaimedFiles).length === 0 &&
      isEqual(parsedConfig.raw, { entrypoint }) &&
      (this.configSource == null ||
        (await readStrictUtf8(this.exportFiles()[configFilePath]!, signal)) === newConfigText)
    if (sameContent) return
    this.configSource = new JsonSource(parsedConfig.raw, { entrypoint }, parsedConfig.rawFile, parsedConfig.format)
    this.promptSource = promptSource
    this.unclaimedFiles = unclaimed
    this.setEntrypoint(entrypoint)
    this.setPrompt(promptSource.baseline)
  }

  protected exportFiles(): Files {
    const planner = new MediaPlanner()
    planner.protectFiles(this.unclaimedFiles)
    planner.reserveRequired(configFilePath)
    planner.reserveRequired(promptFilePath)
    const emitted: Files = {
      [configFilePath]: emitJsonConfig(configFilePath, this.configSource, { entrypoint: this.entrypoint }),
      [promptFilePath]: (this.promptSource ?? new TextSource('', null)).export(promptFilePath, this.prompt, true)!
    }
    return planner.buildFiles(emitted)
  }
}
