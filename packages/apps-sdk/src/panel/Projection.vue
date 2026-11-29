<script setup lang="ts">
import { computed, effectScope, getCurrentInstance, inject, onBeforeUnmount, onErrorCaptured, provide, ref, shallowRef, useAttrs, watch, type Component, type EffectScope, type StyleValue } from "vue";
import type { RuntimeJsonValue } from "@ontomato/contracts/agent-runtime-values";
import type { ProductProjection } from "@ontomato/contracts/product-panels";
import { type MemberInputs } from "./direct";
import { memberComponentId, memberProjectionId } from "./projection-element";
import { declaredComponentProps, placementListeners } from "./projection-attrs";
import { frameMemberData } from "./frame-member";
import { panelMemberHostVisibilityKey, panelMemberKey, type PanelMemberContext } from "./member";
import { portsOf } from "./ports-of";
import { admittedOperations, watchMemberOperations } from "./member-operations";
import { slotInputValues } from "./ports";
import { useListRowSlot } from "./slot-context";
import { panelContextKey, projectionKey, type ProjectionSlot } from "./context";
import { componentFor } from "../catalogue-components";

/**
 * The SDK's projection component: `<Projection slot="taskForm"/>`. A panel author places it and names the member;
 * everything else is the SDK's. It reads the member's projection by ID through this frame's request path under the
 * reader's own credential, finds the component of the record's `componentId` in this release's own catalogue and draws it.
 *
 * What the component reads has one owner each: its fixed presentation is the projection's `config`, and a value that
 * follows the page is passed as `:values` where the member is placed (the member's declared inputs are the same values,
 * wired to the panel's state or outputs). Nothing else written on `<Projection>` configures it: `class` and `style` size
 * the member's container and `@event` listeners are the panel's. It derives its ports from the data it reads
 * and that catalogue entry, registers them with the instance, and gives the drawn component the member's data, read here
 * through this release's resource modules.
 *
 * The record is read every time the projection appears, and again by the same ID when the platform says its definition
 * changed: that is what makes a change to a shared projection reach every instance of every panel that uses it.
 */
defineOptions({ inheritAttrs: false });

const props = defineProps<{
  /** The slot of the panel's declaration this projection fills. */
  slot: string;
  /** Input values a slot supplies to an isolated instance of this member (a row's `{ target: ref }`). */
  inputs?: Readonly<Record<string, unknown>>;
  /** Values that follow the page, given where the member is placed; a fixed value belongs in the member's `config`. */
  values?: Readonly<Record<string, unknown>>;
}>();

const panel = inject(panelContextKey, null);
if (!panel) throw new Error("<Projection> runs inside a panel, which provides its context");
const listRowSlot = useListRowSlot();
const isScoped = computed(() => props.inputs !== undefined || listRowSlot !== null);

const attrs = useAttrs();
const placementClass = computed(() => attrs.class);
const placementStyle = computed(() => attrs.style as StyleValue);
const loading = ref(true);
const failure = shallowRef<Error | null>(null);
const loaded = shallowRef<{ projection: ProductProjection; component: Component; member: PanelMemberContext } | null>(null);
const resolvedInputs = computed(() => ({
  ...slotInputValues(panel.instance, props.slot),
  ...props.inputs,
}));
/** A member's inputs as supplied by its placement. */
const memberInputs = computed(() => resolvedInputs.value as MemberInputs);
let registered: (() => void) | undefined;
/** What the member's operations are read in, for the projection drawn now. */
let operationsScope: EffectScope | undefined;
let readGeneration = 0;
let requestedRevision = 0;

// Keep a projection component's render or lifecycle error in its own place instead of failing the whole panel.
onErrorCaptured((reason: unknown) => {
  failure.value ??= reason instanceof Error ? reason : new Error(String(reason));
  return false;
});

function start(revision = 0) {
  const generation = ++readGeneration;
  requestedRevision = revision;
  const projectionId = memberProjectionId(panel!.manifest, props.slot);
  loading.value = true;
  failure.value = null;
  void (async () => {
    const projection = await panel!.projection(projectionId);
    if (generation !== readGeneration) return;
    // The component the record names and the resource clients it binds are fetched together, each the first time a
    // panel names it; every later projection of the same one draws at once.
    const [component] = await Promise.all([componentFor(memberComponentId(projection)), panel!.resources(projection)]);
    if (generation !== readGeneration) return;
    // The ports are the record's and its catalogue entry's, registered before the component draws, so a form finds its
    // own save among them and the header and an agent can list them. Row-scoped projections keep an isolated scope and
    // never overwrite the panel's top-level slot registration.
    registered?.();
    registered = undefined;
    operationsScope?.stop();
    operationsScope = effectScope();
    const scoped = isScoped.value;
    const rowItemKey = listRowSlot?.itemKey.value;
    const memberContext = operationsScope.run(() => {
      const ownParamsRef = scoped ? shallowRef<Record<string, RuntimeJsonValue>>({}) : null;
      const { state: operations } = watchMemberOperations(
        panel!.readPanelData,
        projection,
        () => [{ member: props.slot }],
        () => memberInputs.value,
      );
      const data = frameMemberData(
        projection,
        props.slot,
        panel!.instance,
        () => memberInputs.value,
        panel!.readPanelData,
        panel!.observePanelData,
        ownParamsRef ? () => ownParamsRef.value : undefined,
      );
      if (!scoped) {
        registered = panel!.instance.register({
          slot: props.slot,
          projectionId: projection.id,
          ports: portsOf(projection),
          get operations() { return admittedOperations(operations.value); },
          ...(projection.operations ? { operationBindings: projection.operations } : {}),
        });
      }
      const param = ownParamsRef
        ? (name: string) => ({
            value: computed(() => ownParamsRef.value[name] ?? null),
            set(value: RuntimeJsonValue | null) {
              const next = { ...ownParamsRef.value };
              if (value === null) delete next[name];
              else next[name] = value;
              ownParamsRef.value = next;
              return true as const;
            },
          })
        : undefined;
      return {
        key: props.slot,
        projection,
        inputs: memberInputs,
        operations,
        data,
        ...(param ? { param } : {}),
        ...(scoped ? { scoped: true } : {}),
        ...(rowItemKey !== undefined ? { rowItemKey } : {}),
      } satisfies PanelMemberContext;
    })!;
    requestedRevision = 0;
    loaded.value = {
      projection, component,
      member: memberContext,
    };
    loading.value = false;
  })().catch((reason: unknown) => {
    if (generation !== readGeneration) return;
    requestedRevision = 0;
    failure.value = reason instanceof Error ? reason : new Error(String(reason));
    loading.value = false;
  });
}

watch(
  () => props.slot,
  () => start(),
  { immediate: true },
);
// A changed definition is read again by the same ID here, so every instance that uses it redraws.
const stop = panel.projectionsChanged((id, revision) => {
  if (memberProjectionId(panel.manifest, props.slot) !== id) return;
  const currentRevision = loaded.value?.projection.id === id ? loaded.value.projection.revision : 0;
  if (revision === undefined || revision > Math.max(currentRevision, requestedRevision)) start(revision);
});
onBeforeUnmount(() => {
  operationsScope?.stop();
  readGeneration++;
  stop();
  registered?.();
});
provide(projectionKey, {
  slot: props.slot,
  get projection() {
    return loaded.value!.projection;
  },
  get inputs() {
    return resolvedInputs.value;
  },
} as ProjectionSlot);
provide(panelMemberKey, () => loaded.value!.member);
const hostHidden = ref(false);
provide(panelMemberHostVisibilityKey, {
  owner: getCurrentInstance()!,
  setHidden(hidden: boolean) {
    hostHidden.value = hidden;
  },
});
/** What the component takes as its own props; a value the page gives for a prop it does not declare is dropped. */
const bound = computed(() => {
  const { component, projection } = loaded.value!;
  const declared = declaredComponentProps(component);
  const values = Object.fromEntries(Object.entries(props.values ?? {}).filter(([name]) => declared.has(name)));
  return { ...projection.config, ...resolvedInputs.value, ...values, ...placementListeners(attrs) };
});
const innerRef = ref<{ refresh?: () => void } | null>(null);
function refresh() {
  if (typeof innerRef.value?.refresh === "function") {
    innerRef.value.refresh();
    return;
  }
  loaded.value?.member.data.refresh?.();
}
defineExpose({
  refresh,
  /** The mounted component's own exposed API (for example AgentChat.requestArtifactAction). */
  get component() {
    return innerRef.value;
  },
});
</script>

<template>
  <div class="sdk-panel-member" :data-member="slot" :class="placementClass" :style="placementStyle" :hidden="hostHidden || undefined">
    <p v-if="failure" role="alert">{{ failure.message }}</p>
    <div v-else-if="loading || !loaded" class="sdk-projection-loading"></div>
    <component :is="loaded.component" v-else ref="innerRef" v-bind="bound">
      <template v-for="(_, name) in $slots" :key="name" #[name]="slotProps">
        <slot :name="name" v-bind="slotProps ?? {}"></slot>
      </template>
    </component>
  </div>
</template>

<style src="./panel-member.css"></style>
