import { computed, onScopeDispose, shallowRef, watch } from "vue";
import { documentVisible, onDocumentVisibility } from "@ontomato/foundation-ui/visibility";
import { directReadDeclaration, type DirectProjectionData } from "@ontomato/contracts/panel-projection";
import type { DirectProjection } from "@ontomato/contracts/product-panels";
import { awaitsInputs, memberReadKey, paramValues, readMemberDatum, runValues, type MemberData, type PanelReadPort, type MemberDataState, type MemberInputs, type MemberReadyData } from "./direct";
import type { PanelInstance } from "./instance";
import { stateObject, type PanelFieldValue } from "./state";

/*
 * A direct projection placed in a panel's frame (an older code panel using a declared projection): its components get
 * the same member data as in the platform's document, read here through this release's resource modules for the
 * projection's type — rows by its list, a record by its single read, a form by its form (a create form for the type),
 * choices by its options, the ontology graph by its graph reads, a registered chart's drawing and output by its source
 * card's metric reads — until every caller reads through the platform (design 4.2, step 4). A datum waits, unread, for its object or a parameter its owner requires. A module that
 * cannot answer rejects; a shown datum says why.
 */


/** The object a datum is read from, given the member's inputs. */
function objectOf(data: DirectProjectionData, inputs: MemberInputs) {
  if (!("object" in data.source)) return null;
  const object = data.source.object;
  return stateObject(("literal" in object ? object.literal : inputs[object.input]) as PanelFieldValue | undefined);
}

export function frameMemberData(
  projection: DirectProjection,
  slot: string,
  instance: PanelInstance,
  inputs: () => MemberInputs,
  read: PanelReadPort,
  ownParams?: () => MemberInputs,
): MemberData {
  /** What the member's component set itself; a frame's resource module takes it with the author's parameters. */
  const own = ownParams ?? (() => instance.ownParams(slot));
  const placement = instance.manifest.members[slot]!;
  async function answer(name: string, values: MemberInputs, ownRun: MemberInputs = own()): Promise<MemberDataState> {
    const data = projection.data[name];
    if (!data) throw new Error(`Projection ${projection.id} declares no datum '${name}'`);
    const declaration = directReadDeclaration(projection, data);
    if (!declaration) throw new Error(`No owner registers the read '${data.read}' that datum '${name}' names`);
    if (awaitsInputs(projection, data, placement, values, ownRun)) return { status: "awaiting" };
    return readMemberDatum(read, projection, [{ member: slot }], placement, name, values, ownRun);
  }

  return {
    use(name, useOptions) {
      const fixedParams = useOptions?.fixedParams;
      const ownForDatum = (): MemberInputs => (fixedParams ? { ...fixedParams, ...own() } : own());
      const state = shallowRef<MemberDataState>({ status: "loading" });
      const loadedTargetKey = shallowRef<string | null>(null);
      let sequence = 0;
      const data = projection.data[name]!;
      const declaration = directReadDeclaration(projection, data);
      const isObjectDatum = "object" in data.source;
      const requiredParams = declaration?.parameterMode === "fixed" ? declaration.requiredParams ?? [] : [];
      const hasTarget = isObjectDatum || requiredParams.length > 0;
      const datumTargetKeyOf = (): string | null => {
        if (!hasTarget) return null;
        const object = isObjectDatum ? (objectOf(data, inputs()) ?? null) : null;
        if (requiredParams.length === 0) return JSON.stringify(object);
        const values = paramValues(projection, data, placement, inputs(), ownForDatum());
        return JSON.stringify([object, requiredParams.map((param) => values[param] ?? null)]);
      };
      let lastTargetKey: string | null = null;
      let lastReady: MemberReadyData | undefined;
      const snapshotReady = (ready: Extract<MemberDataState, { status: "ready" }>): MemberReadyData =>
        ready.rowOperations !== undefined
          ? { status: "ready", value: ready.value, rowOperations: ready.rowOperations }
          : { status: "ready", value: ready.value };
      let rereadTimer: ReturnType<typeof setTimeout> | null = null;
      let pendingRereadAfterMs: number | undefined;
      let datumDisposed = false;
      const isDocumentVisible = () => (typeof document === "undefined" ? true : documentVisible());
      const clearRereadTimer = () => {
        if (rereadTimer !== null) {
          clearTimeout(rereadTimer);
          rereadTimer = null;
        }
      };
      const scheduleReread = (delayMs: number) => {
        clearRereadTimer();
        if (datumDisposed || !isDocumentVisible()) return;
        rereadTimer = setTimeout(() => {
          rereadTimer = null;
          if (datumDisposed || !isDocumentVisible()) return;
          void reread();
        }, delayMs);
      };
      const reread = (): Promise<void> => {
        clearRereadTimer();
        if (datumDisposed) return Promise.resolve();
        const reading = ++sequence;
        const nextTargetKey = datumTargetKeyOf();
        const targetChanged = hasTarget && nextTargetKey !== lastTargetKey;
        lastTargetKey = nextTargetKey;
        // Re-reading the same target keeps the shown record on screen until the new answer arrives. Switching targets
        // clears the previous target's ready state immediately.
        if (targetChanged) {
          lastReady = undefined;
          state.value = awaitsInputs(projection, data, placement, inputs(), ownForDatum())
            ? { status: "awaiting" }
            : { status: "loading" };
        } else if (state.value.status === "ready") {
          if (!state.value.refreshing) {
            state.value = { ...state.value, refreshing: true };
          }
        } else {
          state.value = lastReady ? { status: "loading", previous: lastReady } : { status: "loading" };
        }
        return answer(name, inputs(), ownForDatum()).then(
          (result) => {
            if (datumDisposed || reading !== sequence) return;
            loadedTargetKey.value = nextTargetKey;
            if (result.status === "ready") {
              lastReady = snapshotReady(result);
              state.value = result;
              if (result.rereadAfterMs !== undefined) {
                pendingRereadAfterMs = result.rereadAfterMs;
                scheduleReread(result.rereadAfterMs);
              } else {
                pendingRereadAfterMs = undefined;
                clearRereadTimer();
              }
            } else if (result.status === "error") {
              pendingRereadAfterMs = undefined;
              clearRereadTimer();
              state.value = {
                ...result,
                ...(lastReady ? { previous: lastReady } : {}),
                retry: () => { void reread(); },
              };
            } else {
              pendingRereadAfterMs = undefined;
              clearRereadTimer();
              lastReady = undefined;
              state.value = result;
            }
          },
          (reason: unknown) => {
            if (datumDisposed || reading !== sequence) return;
            pendingRereadAfterMs = undefined;
            clearRereadTimer();
            loadedTargetKey.value = nextTargetKey;
            const code = reason && typeof reason === "object" && typeof (reason as { code?: unknown }).code === "string"
              ? (reason as { code: string }).code
              : undefined;
            state.value = {
              status: "error",
              message: reason instanceof Error ? reason.message : String(reason),
              ...(code ? { code } : {}),
              ...(lastReady ? { previous: lastReady } : {}),
              retry: () => { void reread(); },
            };
          },
        );
      };
      const stopVisibility = typeof document !== "undefined"
        ? onDocumentVisibility((visible) => {
            if (!visible) clearRereadTimer();
            else if (pendingRereadAfterMs !== undefined && !datumDisposed) reread();
          })
        : undefined;
      // An object an operation changed is read again where it is shown: its own datum, or a list of its type.
      watch(() => memberReadKey(projection, data, placement, inputs(), ownForDatum()), reread, { immediate: true });
      const stopObjectChanged = instance.onObjectChanged((changed) => {
        const object = objectOf(data, inputs());
        if (!changed || (object && object.className === changed.objectType && object.primaryKey === changed.primaryKey)
          || ("type" in data.source && data.source.type.id === changed.objectType)) return reread();
      });
      onScopeDispose(() => {
        datumDisposed = true;
        pendingRereadAfterMs = undefined;
        clearRereadTimer();
        stopVisibility?.();
        stopObjectChanged();
      });
      return computed<MemberDataState>(() => {
        const hasTargetData = state.value.status === "ready"
          || ((state.value.status === "error" || state.value.status === "loading") && state.value.previous !== undefined);
        if (hasTarget && hasTargetData && datumTargetKeyOf() !== loadedTargetKey.value) {
          return awaitsInputs(projection, data, placement, inputs(), ownForDatum())
            ? { status: "awaiting" }
            : { status: "loading" };
        }
        return state.value;
      });
    },
    // A refusal the module raises (a draft the owner refuses, by field) reaches the form as it was raised.
    read: (name, params, overrides = {}) => {
      const { inputs: run, own: ownRun } = runValues(projection, name, params);
      return answer(name, { ...inputs(), ...overrides, ...run }, { ...own(), ...ownRun });
    },
  };
}
