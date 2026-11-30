<script setup lang="ts">
import { computed } from "vue";
import { useRouter } from "vue-router";

/** A registered native application entry mounted inside the standard conversation display. */
const props = defineProps<{
  address: string;
  navigate: (address: string) => void;
}>();
void props.navigate;

const router = useRouter();
const resolved = computed(() => router.resolve(props.address));
const leaf = computed(() => resolved.value.matched.at(-1));
const component = computed(() => leaf.value?.components?.default ?? null);
const componentProps = computed(() => {
  const declared = leaf.value?.props?.default;
  if (!declared) return {};
  if (declared === true) return resolved.value.params;
  if (typeof declared === "function") return (declared as (to: unknown) => Record<string, unknown>)(resolved.value);
  return declared;
});
</script>

<template>
  <component :is="component" v-if="component" v-bind="componentProps" />
</template>
