import { z } from "zod";

/** The seven cross-business result protocols owned by the SDK generic layer. */
export const sdkGenericPanelReadResultIds = [
  "panelRecord",
  "panelRecordList",
  "panelRecordQuery",
  "panelGroupCounts",
  "panelFormDescription",
  "panelOptionList",
  "panelOperationDescriptor",
] as const;
export type SdkGenericPanelReadResultId = typeof sdkGenericPanelReadResultIds[number];

const genericIds = new Set<string>(sdkGenericPanelReadResultIds);
const qualifiedReference = /^[A-Za-z][A-Za-z0-9_.-]*(?::[A-Za-z][A-Za-z0-9_.-]*)?\/[A-Za-z][A-Za-z0-9_-]*$/u;

/** A result reference is nominal: either one of the SDK's seven generic protocols or an owner-qualified shape. */
export const panelReadResultReferenceSchema = z.string().min(1).max(300).superRefine((value, ctx) => {
  if (genericIds.has(value) || qualifiedReference.test(value)) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: `Expected one of the SDK generic result protocols (${sdkGenericPanelReadResultIds.join(", ")}) or an owner-qualified reference such as 'platform:Action/AnnotatedCode'`,
  });
});
export type PanelReadResultReference = z.infer<typeof panelReadResultReferenceSchema>;

/** Transparent data ports adopt the shape of the projection's actual binding instead of naming one themselves. */
export const PANEL_RESULT_FROM_BINDING = "fromBinding";
export const panelComponentResultReferenceSchema = z.union([
  panelReadResultReferenceSchema,
  z.literal(PANEL_RESULT_FROM_BINDING),
]);
export type PanelComponentResultReference = z.infer<typeof panelComponentResultReferenceSchema>;

export function isSdkGenericPanelReadResult(value: string): value is SdkGenericPanelReadResultId {
  return genericIds.has(value);
}

/** Internal owner declaration of one transportable result shape. It is never a registry entry by itself. */
export interface PanelReadResultShape<Schema extends z.ZodTypeAny = z.ZodTypeAny> {
  readonly id: string;
  readonly schema: Schema;
  /** Reader-facing meaning of the whole value, including positions, units, and missing-value semantics. */
  readonly meaning: string;
  /** Retired short names this owner replaced; diagnostics only, never parsed as aliases. */
  readonly replaces?: readonly string[];
  /** Whether an otherwise valid value represents the read's legitimate empty state. */
  readonly empty?: (value: z.infer<Schema>) => boolean;
}

/** Nominal pairing: a port accepts the read's exact reference, or a transparent port adopts the actual binding. */
export function panelComponentAcceptsResult(results: readonly string[], result: string): boolean {
  return results.includes(result) || results.includes(PANEL_RESULT_FROM_BINDING);
}
