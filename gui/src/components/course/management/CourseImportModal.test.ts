// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ActionException } from '@/utils/exception'
import { getTutorialCourse, listAllTutorialCourseLessons } from '@/apis/tutorial-course'
import { makeProject } from '@/apis/project-test'
import { ProjectType } from '@/apis/project'
import type { CourseWithLessons } from '@/stores/tutorial-course'
import { importCourseFile, readCourseFile, type CourseArchive } from './course-series-file'
import CourseImportModal from './CourseImportModal.vue'

vi.mock('@/apis/tutorial-course', () => ({ getTutorialCourse: vi.fn(), listAllTutorialCourseLessons: vi.fn() }))
vi.mock('./course-series-file', () => ({ readCourseFile: vi.fn(), importCourseFile: vi.fn() }))
vi.mock('@/utils/i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/i18n')>()),
  useI18n: () => ({ t: (message: { en: string }) => message.en })
}))
vi.mock('@/stores/user', () => ({ useSignedIn: () => ({ username: 'alice' }) }))
vi.mock('@/utils/query', () => ({ useQueryCache: () => ({ invalidate: vi.fn() }) }))

function archive(): CourseArchive {
  return {
    series: { kind: 'guided', title: 'New lessons', description: '', thumbnail: null },
    lessons: [{ project: { metadata: { type: ProjectType.GuidedCourse }, files: {} } }],
    units: [{ title: 'Basics', courseCount: 1 }],
    projects: []
  }
}

function makeTarget(): CourseWithLessons {
  return {
    series: {
      id: '1',
      owner: 'alice',
      kind: 'guided',
      title: 'Old series',
      description: '',
      order: 1,
      thumbnail: '',
      createdAt: '',
      updatedAt: '',
      lessons: ['alice/old-course'],
      units: []
    },
    lessons: [
      {
        ...makeProject('old-course'),
        id: '10',
        owner: 'alice',
        name: 'old-course',
        displayName: 'Old course',
        type: ProjectType.GuidedCourse,
        thumbnail: '',
        createdAt: '',
        updatedAt: ''
      }
    ]
  }
}

async function open(target: CourseWithLessons | null) {
  if (target != null) {
    vi.mocked(getTutorialCourse).mockResolvedValue(target.series)
    vi.mocked(listAllTutorialCourseLessons).mockResolvedValue(target.lessons)
  }
  const wrapper = mount(CourseImportModal, {
    props: {
      visible: true,
      file: new File([], 'test.xbcs.zip'),
      courseSeries: target?.series ?? null,
      newCourseOrder: target?.series.order ?? 3
    },
    global: {
      mocks: { $t: (message: { en: string }) => message.en },
      directives: { radar: {} },
      stubs: {
        UIModal: { name: 'UIModal', emits: ['update:visible'], template: '<div><slot /></div>' },
        UIButton: { template: '<button><slot /></button>' },
        UICheckbox: {
          props: ['checked'],
          emits: ['update:checked'],
          template:
            '<label><input type="checkbox" :checked="checked" @change="$emit(\'update:checked\', $event.target.checked)" /><slot /></label>'
        }
      }
    }
  })
  await flushPromises()
  return wrapper
}

describe('course import confirmation', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(readCourseFile).mockResolvedValue(archive())
    vi.mocked(importCourseFile).mockResolvedValue({ series: makeTarget().series, retainedProjects: [] })
  })

  it('previews the import as private drafts and allows cancellation before writing', async () => {
    const wrapper = await open(null)
    expect(wrapper.get('h2').text()).toBe('Import as a new course')
    expect(wrapper.text()).toContain('New lessons')
    expect(wrapper.text()).toContain('1 course')
    expect(wrapper.text()).toContain('private drafts')
    expect(wrapper.get<HTMLInputElement>('input').element.checked).toBe(false)
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('cancelled')).toHaveLength(1)
    expect(importCourseFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('names the projects to be deleted and publishes all lessons only when selected', async () => {
    const target = makeTarget()
    const wrapper = await open(target)
    expect(wrapper.get('h2').text()).toBe('Import into "Old series"')
    expect(wrapper.text()).toContain('alice/old-course')
    const signal = vi.mocked(readCourseFile).mock.calls[0][1]?.signal
    expect(getTutorialCourse).toHaveBeenCalledExactlyOnceWith(target.series.id, signal)
    expect(listAllTutorialCourseLessons).toHaveBeenCalledExactlyOnceWith(target.series.id, signal)
    await wrapper.get('input').setValue(true)
    expect(wrapper.text()).toContain('will be public')
    const submit = wrapper.findAll('button').find((button) => button.text() === 'Import')!
    await Promise.all([submit.trigger('click'), submit.trigger('click')])
    expect(importCourseFile).toHaveBeenCalledTimes(1)
    expect(importCourseFile).toHaveBeenCalledWith(
      archive(),
      expect.objectContaining({
        owner: 'alice',
        target,
        newCourseOrder: target.series.order,
        createReleases: true,
        signal: expect.any(AbortSignal)
      })
    )
    wrapper.unmount()
  })

  it('cancels the target reads before the author confirms the import', async () => {
    const target = makeTarget()
    vi.mocked(getTutorialCourse).mockImplementationOnce(
      (_id, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
    )
    const wrapper = await open(target)
    const signal = vi.mocked(getTutorialCourse).mock.calls[0][1]!
    expect(listAllTutorialCourseLessons).toHaveBeenCalledExactlyOnceWith(target.series.id, signal)
    expect(wrapper.get('ol').text()).toContain('Check the lessons')
    await wrapper.get('button').trigger('click')
    expect(signal.aborted).toBe(true)
    expect(wrapper.emitted('cancelled')).toHaveLength(1)
    expect(importCourseFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it.each(['clean rollback', 'retained project'] as const)(
    'waits for cancellation to finish and reports the outcome of %s',
    async (outcome) => {
      let failImport!: (error: unknown) => void
      vi.mocked(importCourseFile).mockImplementation(async (_archive, options) => {
        options.onProgress?.({ step: 'upload', done: 1, total: 2, files: null })
        return new Promise((_resolve, reject) => {
          failImport = reject
        })
      })
      const wrapper = await open(null)
      const submit = wrapper.findAll('button').find((button) => button.text() === 'Import')!
      await submit.trigger('click')
      expect(wrapper.get('ol').text()).toContain('1 / 2')
      const signal = vi.mocked(importCourseFile).mock.calls[0][1].signal!
      await wrapper.get('button').trigger('click')
      expect(signal.aborted).toBe(true)
      expect(wrapper.text()).toContain('undoing what was written')
      expect(wrapper.get('button').element.disabled).toBe(true)
      expect(wrapper.emitted('cancelled')).toBeUndefined()
      if (outcome === 'clean rollback') {
        failImport(signal.reason)
        await flushPromises()
        expect(wrapper.text()).toContain('what it wrote was undone')
        expect(wrapper.emitted('cancelled')).toBeUndefined()
        await wrapper.get('button').trigger('click')
        expect(wrapper.emitted('cancelled')).toHaveLength(1)
      } else {
        failImport(new ActionException(signal.reason, { en: 'Check alice/retained.', zh: '检查 alice/retained。' }))
        await flushPromises()
        expect(wrapper.text()).toContain('alice/retained')
        expect(wrapper.emitted('cancelled')).toBeUndefined()
        await wrapper.get('button').trigger('click')
        expect(wrapper.emitted('cancelled')).toHaveLength(1)
      }
      wrapper.unmount()
    }
  )

  it('prevents cancellation once the series write starts', async () => {
    let finish!: (value: Awaited<ReturnType<typeof importCourseFile>>) => void
    vi.mocked(importCourseFile).mockImplementation(async (_archive, options) => {
      options.onProgress?.({ step: 'commit', done: 0, total: 0, files: null })
      return new Promise((resolve) => {
        finish = resolve
      })
    })
    const wrapper = await open(null)
    const submit = wrapper.findAll('button').find((button) => button.text() === 'Import')!
    await submit.trigger('click')
    expect(wrapper.text()).toContain('the import can no longer be cancelled')
    expect(wrapper.get('button').element.disabled).toBe(true)
    wrapper.getComponent({ name: 'UIModal' }).vm.$emit('update:visible', false)
    expect(vi.mocked(importCourseFile).mock.calls[0][1].signal!.aborted).toBe(false)
    expect(wrapper.emitted('cancelled')).toBeUndefined()
    finish({ series: makeTarget().series, retainedProjects: [] })
    await flushPromises()
    await wrapper.get('button').trigger('click')
    expect(wrapper.emitted('resolved')).toEqual([[makeTarget().series]])
    wrapper.unmount()
  })

  it('lists the retained projects and returns the successfully replaced series on Done', async () => {
    const target = makeTarget()
    const imported = { ...target.series, title: 'New lessons' }
    vi.mocked(importCourseFile).mockResolvedValue({ series: imported, retainedProjects: ['alice/old-course'] })
    const wrapper = await open(target)
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Import')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('New lessons')
    expect(wrapper.text()).toContain('alice/old-course')
    const done = wrapper.get('button')
    expect(done.text()).toBe('Done')
    await done.trigger('click')
    expect(wrapper.emitted('resolved')).toEqual([[imported]])
    wrapper.unmount()
  })

  it('rejects replacing a series with an archive of a different kind before writing', async () => {
    const target = makeTarget()
    target.series.kind = 'playground'
    const wrapper = await open(target)
    expect(wrapper.text()).toContain('cannot replace')
    expect(wrapper.find('input').exists()).toBe(false)
    expect(importCourseFile).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})
