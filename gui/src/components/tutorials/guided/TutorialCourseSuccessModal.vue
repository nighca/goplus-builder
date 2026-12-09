<script lang="ts" setup>
import { computed } from 'vue'
import { useRouter } from 'vue-router'

import { useQuery } from '@/utils/query'
import { useI18n } from '@/utils/i18n'
import { useMessageHandle } from '@/utils/exception'
import { getProject } from '@/apis/project'
import { useCourse } from '@/stores/tutorial-course'

import { UIButton, UIError, UIImg, UILoading, UIModal, UIModalClose } from '@/components/ui'
import { getNextLesson } from '../lesson-navigation'

import { useTutorial, type LessonIdentifier } from '../tutorial'
import successImg from '../success.png'

const props = defineProps<{
  visible: boolean
  course: LessonIdentifier
}>()

const emit = defineEmits<{
  cancelled: []
  resolved: []
}>()

const i18n = useI18n()
const router = useRouter()
const tutorial = useTutorial()
const seriesQueryRet = useCourse(() => props.course.courseID)

const courseQuery = useQuery({
  queryFn: async ({ signal }) => {
    const course = props.course
    return (await getProject(course.owner, course.name, signal)).displayName
  },
  failureSummaryMessage: { en: 'Failed to load lesson', zh: '加载这节课失败' }
})
const courseCompleteMessage = computed(() => {
  const title = courseQuery.data.value
  return i18n.t({
    en: `${title} lesson completed`,
    zh: `${title}已完成`
  })
})

function handleCancel() {
  emit('cancelled')
}

function handleBrowseTutorials() {
  emit('cancelled')
  router.push('/tutorials')
}

const nextCourse = computed(() => getNextLesson(seriesQueryRet.data.value, props.course))
const { fn: handleStartNextCourse } = useMessageHandle(
  async () => {
    const next = nextCourse.value
    if (next == null) return
    emit('cancelled')
    await tutorial.startLesson(next)
  },
  {
    en: 'Failed to learn next lesson',
    zh: '开始下一课失败'
  }
)
</script>

<template>
  <UIModal
    v-radar="{
      name: 'tutorial-course-success-modal',
      desc: 'Modal shown when a lesson is completed'
    }"
    :visible="visible"
    size="small"
    mask-closable
    @update:visible="handleCancel"
  >
    <div class="px-5 pt-4 pb-6">
      <div class="flex justify-end">
        <UIModalClose class="close" @click="handleCancel" />
      </div>

      <UILoading v-if="courseQuery.isLoading.value || seriesQueryRet.isLoading.value" class="h-40" />
      <UIError v-else-if="courseQuery.error.value != null" :retry="courseQuery.refetch">
        {{ $t(courseQuery.error.value.userMessage) }}
      </UIError>
      <UIError v-else-if="seriesQueryRet.error.value != null" :retry="seriesQueryRet.refetch">
        {{ $t(seriesQueryRet.error.value.userMessage) }}
      </UIError>
      <div v-else class="flex flex-col items-center text-center">
        <UIImg :src="successImg" class="h-47.5 w-67.5" />

        <div class="mt-5 text-2xl">{{ $t({ en: 'Great!', zh: '太棒了!' }) }}</div>
        <div class="mt-2 text-base">{{ courseCompleteMessage }}</div>

        <div class="mt-10 w-full flex flex-col gap-5">
          <UIButton
            v-if="nextCourse != null"
            v-radar="{ name: 'course-next', desc: 'Start the next lesson' }"
            size="large"
            @click="handleStartNextCourse"
          >
            {{ $t({ en: 'Start next lesson', zh: '开始下一课' }) }}
          </UIButton>
          <UIButton
            v-radar="{ name: 'browse-lessons', desc: 'Browse all lessons' }"
            type="white"
            size="large"
            @click="handleBrowseTutorials"
          >
            {{ $t({ en: 'Browse all lessons', zh: '浏览课程' }) }}
          </UIButton>
        </div>
      </div>
    </div>
  </UIModal>
</template>
