import { computed, toRef, toValue, type WatchSource } from 'vue'

import { useAction } from '@/utils/exception'
import { composeQuery, useQuery, useQueryCache, useQueryWithCache, QueryMode, type QueryRet } from '@/utils/query'
import type { ProjectData } from '@/apis/project'
import * as apis from '@/apis/tutorial-course'

import { useSignedIn } from './user'

const courseQueryKeyPrefix = 'tutorial-course'
const courseLessonsQueryKeyPrefix = 'tutorial-course-lessons'

type CourseQueryFilter = { courseID?: string | null; username?: string | null }

function getCourseQueryKey(filter: CourseQueryFilter) {
  return [courseQueryKeyPrefix, filter]
}

function getCourseLessonsQueryKey(filter: CourseQueryFilter) {
  return [courseLessonsQueryKeyPrefix, filter]
}

const staleTime = 5 * 60 * 1000

export function useCourse(courseID: WatchSource<string>, options?: { mode?: QueryMode }): QueryRet<apis.TutorialCourse>
export function useCourse(
  courseID: WatchSource<string | null>,
  options?: { mode?: QueryMode }
): QueryRet<apis.TutorialCourse | null>
export function useCourse(courseID: WatchSource<string | null>, options: { mode?: QueryMode } = {}) {
  const signedIn = useSignedIn()
  const courseIDRef = toRef(courseID)
  return useQueryWithCache({
    mode: options.mode,
    queryKey: computed(() => getCourseQueryKey({ courseID: courseIDRef.value, username: signedIn.username })),
    queryFn: (signal) =>
      courseIDRef.value == null ? Promise.resolve(null) : apis.getTutorialCourse(courseIDRef.value, signal),
    staleTime,
    failureSummaryMessage: { en: 'Failed to load course', zh: '加载课程失败' }
  })
}

export function useCourseLessons(courseID: WatchSource<string | null>, options: { mode?: QueryMode } = {}) {
  const signedIn = useSignedIn()
  const courseIDRef = toRef(courseID)
  return useQueryWithCache({
    queryKey: computed(() => getCourseLessonsQueryKey({ courseID: courseIDRef.value, username: signedIn.username })),
    mode: options.mode,
    async queryFn(signal) {
      const id = courseIDRef.value
      if (id == null) return []
      return apis.listAllTutorialCourseLessons(id, signal)
    },
    staleTime,
    failureSummaryMessage: { en: 'Failed to load lessons', zh: '加载课列表失败' }
  })
}

export type CourseWithLessons = {
  series: apis.TutorialCourse
  /** Accessible course projects in lesson order. */
  lessons: ProjectData[]
}

/** Publish a series and its complete course list together, retaining the previous pair during background refresh. */
export function useCourseWithLessons(
  courseID: WatchSource<string>,
  options?: { mode?: QueryMode }
): QueryRet<CourseWithLessons>
export function useCourseWithLessons(
  courseID: WatchSource<string | null>,
  options?: { mode?: QueryMode }
): QueryRet<{ series: apis.TutorialCourse | null; lessons: ProjectData[] }>
export function useCourseWithLessons(courseID: WatchSource<string | null>, options: { mode?: QueryMode } = {}) {
  const signedIn = useSignedIn()
  // Wait for invalidated children before replacing the pair, even when the parent refreshes in the background.
  const series = useCourse(courseID, { mode: QueryMode.BlockingRefresh })
  const lessons = useCourseLessons(courseID, { mode: QueryMode.BlockingRefresh })
  return useQuery({
    queryFn: async (ctx) => {
      const [seriesValue, coursesValue] = await Promise.all([composeQuery(ctx, series), composeQuery(ctx, lessons)])
      return { series: seriesValue, lessons: coursesValue }
    },
    failureSummaryMessage: { en: 'Failed to load course', zh: '加载课程失败' },
    queryKey: () => [toValue(courseID), signedIn.username],
    mode: options.mode ?? QueryMode.BackgroundRefresh
  })
}

export function useUpdateCourse() {
  const queryCache = useQueryCache()
  return useAction(
    async function updateTutorialCourse(
      courseID: string,
      params: apis.UpdateTutorialCourseParams,
      signal?: AbortSignal
    ) {
      let series: apis.TutorialCourse
      try {
        series = await apis.updateTutorialCourse(courseID, params, signal)
      } catch (e) {
        // A failed update may still have taken effect, its answer lost, so what is cached is no longer known.
        queryCache.invalidate(getCourseQueryKey({ courseID: courseID }))
        if (params.lessons != null) queryCache.invalidate(getCourseLessonsQueryKey({ courseID: courseID }))
        throw e
      }
      // The owner's response can include lessons other viewers cannot see.
      queryCache.invalidate(getCourseQueryKey({ courseID: series.id }))
      queryCache.invalidateWithOptimisticValue(
        getCourseQueryKey({ courseID: series.id, username: series.owner }),
        series
      )
      // Which lessons the series holds, and in what order, may have changed; the new list is not known here.
      if (params.lessons != null) queryCache.invalidate(getCourseLessonsQueryKey({ courseID: series.id }))
      return series
    },
    { en: 'Failed to update course', zh: '更新课程失败' }
  )
}

export type UpdateCourse = ReturnType<typeof useUpdateCourse>

export function useDeleteCourse() {
  const queryCache = useQueryCache()
  return useAction(
    async function deleteTutorialCourse(courseID: string) {
      await apis.deleteTutorialCourse(courseID)
      queryCache.invalidate(getCourseQueryKey({ courseID: courseID }))
      queryCache.invalidate(getCourseLessonsQueryKey({ courseID: courseID }))
    },
    { en: 'Failed to delete course', zh: '删除课程失败' }
  )
}

export type DeleteCourse = ReturnType<typeof useDeleteCourse>

/** Keeps cached series and their course lists in step with writes to lessons. */
export function useLessonChangesInCourse() {
  const queryCache = useQueryCache()
  return {
    invalidateLessons(courseID?: string) {
      const filter = courseID == null ? {} : { courseID }
      queryCache.invalidate(getCourseLessonsQueryKey(filter))
      queryCache.invalidate(getCourseQueryKey(filter))
    }
  }
}
