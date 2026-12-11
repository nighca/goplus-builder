import { ActionException, Cancelled, DefaultException } from '@/utils/exception'
import { unzip } from '@/utils/zip'
import { ProjectType } from '@/apis/project'
import { GuidedCourseProject } from '@/models/guided-course/project'
import { PlaygroundCourseProject } from '@/models/playground-course/project'
import type { CourseFileTaskOptions } from '../course-file'
import { courseProjectTypes } from '../kind'
import { addExample, checkType, exampleKey, readEntry, type CourseArchive, type ProjectAddress } from './common'
import { reader as v3 } from './v3'
import { reader as v4 } from './v4'

const readers = [v3, v4]
const manifestFileNames = [...new Set(readers.map((reader) => reader.manifestFileName))]
export const courseArchiveExtensions = [...new Set(readers.map((reader) => reader.extension))]

/** Reads and checks the archive before anything is written to the destination. */
export async function readCourseFile(
  file: globalThis.File,
  { signal, onProgress }: CourseFileTaskOptions = {}
): Promise<CourseArchive> {
  try {
    signal?.throwIfAborted()
    const bytes = new Uint8Array(await file.arrayBuffer())
    signal?.throwIfAborted()
    const entries = await unzip(bytes, { signal })
    onProgress?.({ step: 'check', done: 0, total: 0, files: null })

    const manifests = manifestFileNames.filter((name) => Object.hasOwn(entries, name))
    if (manifests.length > 1) {
      throw new DefaultException({ en: 'Multiple course manifests', zh: '课程文件包含多份清单' })
    }
    const [fileName] = manifests
    const manifest = fileName == null ? null : JSON.parse(new TextDecoder().decode(readEntry(entries, fileName)))
    const reader = readers.find(
      ({ manifestFileName, format, version }) =>
        manifestFileName === fileName && format === manifest?.format && version === manifest?.version
    )
    if (reader == null) {
      throw new DefaultException({ en: 'Unsupported course file format', zh: '不支持的课程文件格式' })
    }
    const archive = await reader.read(manifest, entries, signal)
    await checkArchive(archive, signal)
    return archive
  } catch (cause) {
    signal?.throwIfAborted()
    if (cause instanceof DefaultException || cause instanceof Cancelled) throw cause
    throw new ActionException(cause, { en: 'Invalid course file', zh: '无效的课程文件' })
  }
}

async function checkArchive({ course, lessons, units, projects }: CourseArchive, signal?: AbortSignal) {
  if (units.length > 0 && units.reduce((sum, unit) => sum + unit.lessonCount, 0) !== lessons.length) {
    throw new DefaultException({
      en: 'The number of lessons in the units does not match the lesson list',
      zh: '单元中的课数与课列表不符'
    })
  }
  const expectedExamples = new Map<string, ProjectAddress>()
  for (const [index, { project }] of lessons.entries()) {
    signal?.throwIfAborted()
    checkType(project, courseProjectTypes[course.kind], project.metadata.displayName || `#${index + 1}`)
    const model = course.kind === 'guided' ? new GuidedCourseProject() : new PlaygroundCourseProject()
    try {
      // Validate through the editor model while keeping all original project files.
      await model.load(project, signal)
      if (model instanceof GuidedCourseProject) addExample(expectedExamples, model.entrypoint)
    } finally {
      model.dispose()
    }
  }
  for (const { owner, name, project } of projects) {
    if (!expectedExamples.delete(exampleKey({ owner, name }))) {
      throw new DefaultException({
        en: `Unexpected sample project ${owner}/${name}`,
        zh: `课程未引用此示例项目，或清单中重复列出了它：${owner}/${name}`
      })
    }
    checkType(project, ProjectType.Game, `${owner}/${name}`)
  }
  if (expectedExamples.size > 0) {
    const missing = [...expectedExamples.values()].map(({ owner, name }) => owner + '/' + name).join(', ')
    throw new DefaultException({ en: `Missing sample projects: ${missing}`, zh: `缺少示例项目：${missing}` })
  }
  signal?.throwIfAborted()
}
