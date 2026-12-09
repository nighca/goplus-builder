<script setup lang="ts">
import { computed } from 'vue'

import { Cancelled, useMessageHandle } from '@/utils/exception'
import { composeQuery, QueryMode, useQueryV2 } from '@/utils/query'
import { path2PathSegments, useRouteQueryParamStr, useScopedRouterWithPathParam } from '@/utils/route'
import { usePageTitle } from '@/utils/utils'
import { cloudHelpers } from '@/models/common/cloud'
import { PlaygroundLessonProject } from '@/models/playground-lesson/project'
import { useCourse } from '@/stores/tutorial-course'
import { useSignedIn } from '@/stores/user'
import { assertLessonInCourse, getNextLesson, requireTutorialCourse } from '@/components/tutorials/lesson-navigation'
import CoursePlayground from '@/components/tutorials/playground/CoursePlayground.vue'
import CoursePlaygroundCompletionModal from '@/components/tutorials/playground/CoursePlaygroundCompletionModal.vue'
import type { PlaygroundCourseCompletion } from '@/components/tutorials/playground/program'
import { useTutorial } from '@/components/tutorials/tutorial'
import { useModal } from '@/components/ui'

const props = defineProps<{
  ownerInput: string
  nameInput: string
  inPlaygroundPath: string | string[]
}>()

const tutorial = useTutorial()
const courseID = useRouteQueryParamStr('course', '')
const signedIn = useSignedIn()
const seriesQuery = useCourse(() => courseID.value || null, { mode: QueryMode.Snapshot })
const openCompletion = useModal(CoursePlaygroundCompletionModal)
const inPlaygroundRouter = useScopedRouterWithPathParam('inPlaygroundPath', () => props.inPlaygroundPath)
const sessionQuery = useQueryV2({
  queryFn: async (ctx) => {
    const { signal, reporter } = ctx
    if (!signedIn.isSignedIn) {
      await signedIn.signIn()
      throw new Cancelled('redirected to sign in')
    }
    const courseInput = { owner: props.ownerInput, name: props.nameInput }
    const series = requireTutorialCourse(await composeQuery(ctx, seriesQuery))
    reporter.startAutoReport(1000, { signal })
    const serialized = await cloudHelpers.load(courseInput.owner, courseInput.name, true, signal)
    signal.throwIfAborted()

    assertLessonInCourse(series, serialized.metadata)
    const project = new PlaygroundLessonProject()
    project.disposeOnSignal(signal)
    await project.load(serialized, signal)
    signal.throwIfAborted()
    if (inPlaygroundRouter.currentPath.value.length === 0) {
      const path = path2PathSegments(project.config.inEditorPath)
      if (path.length > 0) await inPlaygroundRouter.push(path, { replace: true })
    }

    signal.throwIfAborted()
    const course = serialized.metadata
    const identity = { owner: course.owner, name: course.name, courseID: series.id }
    tutorial.notifyPlaygroundCourseStarted(identity)
    signal.addEventListener('abort', () => tutorial.notifyPlaygroundCourseEnded(identity), { once: true })
    reporter.report(1)
    return { course, identity, project, series }
  },
  failureSummaryMessage: { en: 'Failed to start lesson', zh: '无法开始这节课' }
})

const session = sessionQuery.data
const projectQueryRet = { ...sessionQuery, data: computed(() => session.value?.project ?? null) }
usePageTitle(() => {
  const title = session.value?.course.displayName
  const page = { en: 'Course', zh: '课程' }
  return title == null ? page : [{ en: title, zh: title }, page]
})

function handleProgressed() {
  if (session.value != null) tutorial.notifyPlaygroundCourseProgressed(session.value.identity)
}

const { fn: handleRestart } = useMessageHandle(
  async () => {
    const current = session.value
    if (current != null) await tutorial.startLesson(current.identity)
  },
  { en: 'Failed to restart lesson', zh: '重新开始这节课失败' }
)

const { fn: handleCompleted } = useMessageHandle(
  async ({ feedback }: PlaygroundCourseCompletion) => {
    const completed = session.value
    if (completed == null) return
    tutorial.notifyPlaygroundCourseCompleted(completed.identity)
    const nextCourse = getNextLesson(completed.series, completed.course)
    const action = await openCompletion(
      {
        course: completed.project,
        hasNextCourse: nextCourse != null,
        feedback,
        exitLabel: { en: 'Back to course', zh: '返回课程' }
      },
      { signal: completed.project.getSignal() }
    )
    if (completed.project.isDisposed) return
    if (action === 'retry') await tutorial.startLesson(completed.identity)
    if (action === 'next' && nextCourse != null) await tutorial.startLesson(nextCourse)
    if (action === 'exit') await tutorial.endCurrentLesson()
  },
  { en: 'Failed to handle course completion', zh: '处理课程完成失败' }
)
</script>

<template>
  <CoursePlayground
    :project-query-ret="projectQueryRet"
    :router="inPlaygroundRouter"
    @course-progressed="handleProgressed"
    @course-completed="handleCompleted"
    @course-restart="handleRestart"
  />
</template>
