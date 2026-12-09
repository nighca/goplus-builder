import { beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiException, ApiExceptionCode } from '@/apis/common/exception'
import { deleteProject } from '@/apis/project'
import type { TutorialCourse } from '@/apis/tutorial-course'
import { deleteCourseWithLessons } from './series-deletion'

const { getTutorialCourse } = vi.hoisted(() => ({ getTutorialCourse: vi.fn() }))

vi.mock('@/apis/tutorial-course', () => ({ getTutorialCourse }))

vi.mock('@/apis/project', { spy: true })

const deleteCourse = vi.mocked(deleteProject)
const deleteTutorialCourse = vi.fn()

beforeEach(() => {
  getTutorialCourse
    .mockReset()
    .mockResolvedValue({ id: '39', lessons: ['alice/one', 'alice/two', 'alice/three'] } as TutorialCourse)
  deleteCourse.mockReset().mockResolvedValue(undefined)
  deleteTutorialCourse.mockReset().mockResolvedValue(undefined)
})

describe('deleteCourseWithLessons', () => {
  it('deletes the lessons the series holds now, then the series', async () => {
    await deleteCourseWithLessons('39', deleteTutorialCourse)

    expect(deleteCourse.mock.calls).toEqual([
      ['alice', 'one'],
      ['alice', 'two'],
      ['alice', 'three']
    ])
    expect(deleteTutorialCourse).toHaveBeenCalledWith('39')
    expect(deleteTutorialCourse.mock.invocationCallOrder[0]).toBeGreaterThan(
      Math.max(...deleteCourse.mock.invocationCallOrder)
    )
  })

  it('keeps the series when a course could not be deleted, so that no course is left in no series', async () => {
    deleteCourse.mockImplementation(async (_owner, name) => {
      if (name === 'two') throw new Error('network')
    })

    await expect(deleteCourseWithLessons('39', deleteTutorialCourse)).rejects.toMatchObject({
      userMessage: { en: expect.stringContaining('2 of 3 lessons were deleted') }
    })
    expect(deleteTutorialCourse).not.toHaveBeenCalled()
  })

  it('ignores lessons that were already deleted and still deletes the series', async () => {
    deleteCourse.mockImplementation(async (_owner, name) => {
      if (name === 'two') {
        throw new ApiException(ApiExceptionCode.errorNotFound, 'not found', {
          req: new Request('https://example.test/projects/alice/two')
        })
      }
    })

    await deleteCourseWithLessons('39', deleteTutorialCourse)

    expect(deleteTutorialCourse).toHaveBeenCalledWith('39')
  })

  it('deletes an empty series', async () => {
    getTutorialCourse.mockResolvedValue({ id: '39', lessons: [] as string[] } as TutorialCourse)

    await deleteCourseWithLessons('39', deleteTutorialCourse)

    expect(deleteCourse).not.toHaveBeenCalled()
    expect(deleteTutorialCourse).toHaveBeenCalledWith('39')
  })
})
