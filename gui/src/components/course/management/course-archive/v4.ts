import { z } from 'zod'
import { courseDescriptionMaxLength, courseTitleMaxLength, courseUnitTitleMaxLength } from '@/apis/course'
import { archivePath, archiveProjectName, createEntryReader, type CourseArchiveReader } from './common'

export const manifestFileName = 'course.json'
export const format = 'xbuilder-course'
export const version = 4
export const extension = 'xbc.zip'
const projectEntry = z.object({
  path: archivePath,
  owner: z.string().min(1).optional(),
  name: archiveProjectName.optional()
})
const exampleEntry = z.object({ path: archivePath, owner: z.string().min(1), name: archiveProjectName })
const manifestSchema = z.object({
  format: z.literal(format),
  version: z.literal(version),
  course: z.object({
    kind: z.enum(['guided', 'playground']),
    title: z.string().min(1).max(courseTitleMaxLength),
    description: z.string().max(courseDescriptionMaxLength),
    order: z.number().int().optional(),
    thumbnail: z.object({ path: archivePath }).nullable()
  }),
  lessons: z.array(projectEntry),
  units: z
    .array(
      z.object({
        title: z.string().min(1).max(courseUnitTitleMaxLength),
        lessonCount: z.number().int().nonnegative()
      })
    )
    .default([]),
  projects: z.array(exampleEntry).default([])
})
export type Manifest = z.infer<typeof manifestSchema>

export const reader: CourseArchiveReader = {
  manifestFileName,
  extension,
  format,
  version,
  async read(manifest, entries, signal) {
    const { course, lessons, units, projects } = manifestSchema.parse(manifest)
    const reader = createEntryReader(entries, manifestFileName)
    const thumbnail = course.thumbnail == null ? null : reader.file(course.thumbnail.path)
    const serializedLessons = []
    for (const { name, path } of lessons) serializedLessons.push({ name, project: await reader.xbp(path, signal) })
    const serializedExamples = []
    for (const { owner, name, path } of projects) {
      serializedExamples.push({ owner, name, project: await reader.xbp(path, signal) })
    }
    return { course: { ...course, thumbnail }, lessons: serializedLessons, units, projects: serializedExamples }
  }
}
