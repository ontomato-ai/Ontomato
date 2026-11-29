<script setup lang="ts">
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";

/*
 * Authoring-time placeholder for `<Projection>`: the panel host substitutes the component bound to the module's own
 * direct run before evaluating the module. This component exists so the public SDK entry has real props for reference
 * and catalogue generation; it is never the implementation a hosted panel runs.
 */
defineOptions({ inheritAttrs: false });

defineProps<{
  /** The slot of the panel's declaration this projection fills. */
  slot: string;
  /** Input values a slot supplies to an isolated instance of this member (a row's `{ target: ref }`). */
  inputs?: Readonly<Record<string, RuntimeJsonValue>>;
  /** Values that follow the page, given where the member is placed; a fixed value belongs in the member's `config`. */
  values?: Readonly<Record<string, RuntimeJsonValue>>;
}>();

throw new Error("A panel's Projection runs through its host");
</script>

<template>
  <div />
</template>
