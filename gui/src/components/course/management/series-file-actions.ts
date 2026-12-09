import { selectFile } from '@/utils/file'
import type { TutorialCourse } from '@/apis/tutorial-course'
import { useModal } from '@/components/ui'
import CourseExportModal from './CourseExportModal.vue'
import CourseImportModal from './CourseImportModal.vue'

/**
 * Export a series to a course series file, and import files into a series or as a new one, each in a dialog that shows
 * how it goes.
 */
export function useCourseFileActions() {
  const invokeExportModal = useModal(CourseExportModal)
  const invokeImportModal = useModal(CourseImportModal)

  function exportSeries(courseSeries: TutorialCourse) {
    return invokeExportModal({ courseSeries })
  }

  /** Replace the lessons of `courseSeries` with those of a file the author picks. */
  async function importIntoSeries(courseSeries: TutorialCourse) {
    const file = await selectFile({ accept: ['xbcs.zip'] })
    return invokeImportModal({ file, courseSeries, newCourseOrder: courseSeries.order })
  }

  /** Create a series, of the kind the file holds, from a file the author picks. */
  async function importAsNewSeries(
    /** The `order` of the new series. */
    order: number
  ) {
    const file = await selectFile({ accept: ['xbcs.zip'] })
    return invokeImportModal({ file, courseSeries: null, newCourseOrder: order })
  }

  return { exportSeries, importIntoSeries, importAsNewSeries }
}
