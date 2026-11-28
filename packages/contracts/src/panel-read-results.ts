import { z } from "zod";

const simpleReference = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const qualifiedReference = /^[A-Za-z][A-Za-z0-9_.-]*(?::[A-Za-z][A-Za-z0-9_.-]*)?\/[A-Za-z][A-Za-z0-9_-]*$/u;

/**
 * The syntactic form of a result reference. Whether a simple name is one of the SDK generic protocols, and whether a
 * qualified name exists, is checked against the read declarations so a retired or unknown value can receive its owner's
 * correction instead of an early syntax error.
 */
export const panelReadResultReferenceSchema = z.string().min(1).max(300).superRefine((value, ctx) => {
  if (value === PANEL_RESULT_FROM_BINDING) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Use results: "fromBinding" alone for a transparent data port' });
    return;
  }
  if (simpleReference.test(value) || qualifiedReference.test(value)) return;
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    message: "Expected an SDK generic result protocol or an owner-qualified reference in the form 'owner/Shape'",
  });
});
export type PanelReadResultReference = z.infer<typeof panelReadResultReferenceSchema>;

/** Transparent data ports adopt the shape of the projection's actual binding instead of naming one themselves. */
export const PANEL_RESULT_FROM_BINDING = "fromBinding";
/**
 * Ordinary data ports list every accepted result reference. A transparent port is the string `fromBinding` alone;
 * it is never one entry in that list and cannot be mixed with explicit references.
 */
export const panelComponentResultsSchema = z.union([
  z.array(panelReadResultReferenceSchema).min(1),
  z.literal(PANEL_RESULT_FROM_BINDING),
]);
export type PanelComponentResults = z.infer<typeof panelComponentResultsSchema>;

/** Internal owner declaration of one transportable result shape. It is published by the read that promises this result. */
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

/** Nominal pairing: explicit ports accept the read's exact reference; a transparent port adopts the actual binding. */
export function panelComponentAcceptsResult(results: PanelComponentResults | readonly string[], result: string): boolean {
  return results === PANEL_RESULT_FROM_BINDING || results.includes(result);
}
