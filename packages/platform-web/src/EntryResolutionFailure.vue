<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useI18n } from "vue-i18n";
import { DataState } from "@ontomato/foundation-ui/data-state";
import { PlatformPageHeader } from "@ontomato/platform-shell";
import { entryResolutionFailureFor } from "./entry-resolution-failure";
import { usePlatformDataStateLabels } from "./data-state-labels";

const props = defineProps<{ failure?: { message: string; retry: () => void } }>();
const route = useRoute();
const router = useRouter();
const { t } = useI18n();
const labels = usePlatformDataStateLabels();
const message = computed(() => props.failure?.message ?? entryResolutionFailureFor(route.path));

function retry() {
  if (props.failure) {
    props.failure.retry();
  } else {
    void router.replace({ path: route.path, query: route.query, hash: route.hash, force: true });
  }
}
</script>

<template>
  <section v-if="message !== null" class="entry-resolution-failure">
    <PlatformPageHeader :title="t('platform.entryReadFailed')" />
    <div class="entry-resolution-failure-body platform-page-gutter">
      <DataState :result="{ status: 'error', message, retry }" :labels="labels" fill />
    </div>
  </section>
</template>

<style scoped>
.entry-resolution-failure,
.entry-resolution-failure-body {
  display: flex;
  flex: 1 1 auto;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
}
.entry-resolution-failure {
  height: 100%;
}
</style>
