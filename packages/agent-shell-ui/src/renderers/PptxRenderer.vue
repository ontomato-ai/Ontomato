<script setup lang="ts">
import type { ArtifactRendererProps } from "../types";
import OfficeArtifactRenderer from "./OfficeArtifactRenderer.vue";

const props = defineProps<ArtifactRendererProps>();
</script>

<template>
  <OfficeArtifactRenderer v-bind="props" format="pptx" />
</template>
