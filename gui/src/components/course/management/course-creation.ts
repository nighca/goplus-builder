/**
 * When creating a course from series management, the project is created first and then added to the series or unit. These are two requests that can fail separately.
 */

import { capture, DefaultException } from '@/utils/exception'
import {
  addProject,
  deleteProject,
  stringifyProjectFullName,
  type AddProjectParams,
  type ProjectData
} from '@/apis/project'
import { getTutorialCourse, type TutorialCourse } from '@/apis/tutorial-course'
import type { UpdateCourse } from '@/stores/tutorial-course'
import { toUnitsParams } from './units'

/**
 * One attempt at creating a course in a series, kept across retries. Once the course exists, running again only retries
 * adding it, so a failed add followed by another "Create" does not leave a second course behind. Giving up deletes a
 * course that was not added, which would otherwise be in no series.
 */
export class CourseCreation {
  private created: ProjectData | null = null
  private added = false

  constructor(
    private courseID: string,
    private updateTutorialCourse: UpdateCourse,
    /** The unit to add the course to, in a series divided into units. */
    private unitID: string | null = null
  ) {}

  get createdCourse() {
    return this.created
  }

  /** Create the course from what `getParams` gives, unless an earlier run already did, then add it to the series. */
  async run(
    getParams: () => Promise<AddProjectParams>
  ): Promise<{ course: ProjectData; courseSeries: TutorialCourse }> {
    if (this.created == null) this.created = await addProject(await getParams())
    const course = this.created
    try {
      const courseSeries = await appendCourseToSeries(
        this.courseID,
        stringifyProjectFullName(course.owner, course.name),
        this.updateTutorialCourse,
        this.unitID
      )
      this.added = true
      return { course, courseSeries }
    } catch (cause) {
      capture(cause, 'failed to add a new course to its series')
      throw new DefaultException({
        en: `"${course.displayName}" was created, but adding it to the course failed. Click "Create" again to retry adding it; no second lesson will be created.`,
        zh: `"${course.displayName}"已经创建，但加入课程失败。再点一次"创建"只会重试加入，不会再建一节课。`
      })
    }
  }

  /**
   * Delete the course if it was created but not added to the series. Not to be called while `run` is under way: a
   * course still being created or added would be missed, or deleted while it is being added.
   */
  async abandon() {
    const course = this.created
    if (course == null || this.added) return
    this.created = null
    try {
      await deleteProject(course.owner, course.name)
    } catch (e) {
      capture(e, 'failed to delete a new course that was not added to its series')
    }
  }
}

/**
 * Put a course at the end of a series, unless it is already there (e.g. a retry after a lost response). In a series
 * divided into units it goes at the end of the unit `unitID`, or of the last unit if that one is gone or not given.
 * The series is read right before the write and only its course list, with its units if it is divided, is sent, so
 * lessons added and fields edited meanwhile are not overwritten. A gap between the read and the write remains; closing it needs a
 * server-side append.
 */
export async function appendCourseToSeries(
  courseID: string,
  courseFullName: string,
  updateTutorialCourse: UpdateCourse,
  unitID: string | null = null
): Promise<TutorialCourse> {
  const current = await getTutorialCourse(courseID)
  if (current.lessons.includes(courseFullName)) return current
  if (current.units.length === 0) {
    return updateTutorialCourse(courseID, { lessons: [...current.lessons, courseFullName] })
  }
  const unit = current.units.find((u) => u.id === unitID) ?? current.units[current.units.length - 1]
  const units = current.units.map((u) => (u === unit ? { ...u, lessons: [...u.lessons, courseFullName] } : u))
  return updateTutorialCourse(courseID, toUnitsParams(units, current.units))
}
