<script setup lang="ts">
import type { Metadata, ProjectSerialized } from '@/models/project'
import CourseProjectDetails from '../common/CourseProjectDetails.vue'

defineProps<{ projectData: ProjectSerialized<Metadata> }>()
</script>

<template>
  <CourseProjectDetails :project-data="projectData" />
</template>
