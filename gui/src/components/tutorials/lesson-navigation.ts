import { DefaultException } from '@/utils/exception'
import type { ProjectIdentifier } from '@/utils/project-route'
import type { TutorialCourse } from '@/apis/tutorial-course'
import { parseProjectFullName, stringifyProjectFullName } from '@/apis/project'
import type { LessonIdentifier } from './tutorial'

export function requireTutorialCourse(series: TutorialCourse | null): TutorialCourse {
  if (series == null) {
    throw new DefaultException({
      en: 'open this lesson from its course',
      zh: '请从所属课程打开这节课'
    })
  }
  return series
}

export function assertLessonInCourse(series: TutorialCourse, project: ProjectIdentifier) {
  if (!series.lessons.includes(stringifyProjectFullName(project.owner, project.name))) {
    throw new DefaultException({
      en: 'This lesson does not belong to the selected course.',
      zh: '这节课不属于所选的课程。'
    })
  }
}

export function getNextLesson(series: TutorialCourse | null, project: ProjectIdentifier): LessonIdentifier | null {
  if (series == null) return null
  const index = series.lessons.indexOf(stringifyProjectFullName(project.owner, project.name))
  if (index < 0 || index + 1 >= series.lessons.length) return null
  const { owner, project: name } = parseProjectFullName(series.lessons[index + 1])
  return { owner, name, courseID: series.id }
}
