import { z } from "zod";

const name = z.string().min(1);
export const componentPortSchema = z.object({
  name,
  type: z.string(),
  description: z.string(),
}).strict();
const componentPropSchema = componentPortSchema.extend({
  required: z.boolean(),
  default: z.string().optional(),
});
export const componentConfigSchema = z.array(componentPropSchema);
export const componentStylePartSchema = z.object({
  selector: name,
  description: z.string(),
}).strict();
export type ComponentStylePart = z.infer<typeof componentStylePartSchema>;
/** Use named entries, or a single optional "*" entry for all datum names declared by a projection. */
export const componentDataSchema = <Result extends z.ZodTypeAny>(result: Result) => z.record(name, z.object({
  results: result,
  required: z.boolean(),
  /** Read parameters this component can supply for this datum at runtime. */
  runtimeParams: z.array(name).optional(),
  /** How this component consumes the datum: the current value as a whole, or ordered append batches. */
  delivery: z.enum(["value", "append"]).optional(),
}).strict()).superRefine((data, ctx) => {
  if (!Object.hasOwn(data, "*")) return;
  if (Object.keys(data).length !== 1) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["*"], message: "Wildcard data cannot be combined with named entries" });
  }
  if (data["*"].required) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["*", "required"], message: "Wildcard data cannot be required" });
  }
});

export const componentDeclarationBase = <Data extends z.ZodTypeAny, Input extends z.ZodTypeAny, Output extends z.ZodTypeAny>(
  data: Data, input: Input, output: Output,
) => z.object({
  componentId: name,
  role: z.enum(["presentation", "control"]),
  meaning: name,
  effects: z.string().optional(),
  /** Applicable object types (bind through a projection's declared reads or operations), as `Kind:id` or `Kind:*`. */
  bindsElement: z.array(name).optional(),
  /** Omit this declaration for components that do not consume platform-supplied data. */
  data: data.optional(),
  config: componentConfigSchema.optional(),
  inputs: z.record(name, input).optional(),
  /** State bindings use typed outputs. Event-only signals are listed in ports.events. */
  outputs: z.record(name, output).optional(),
  /** Read-only outputs exposed to the panel without requiring writable public state (read via usePanelOutput / outputs). */
  readOnlyOutputs: z.record(name, output).optional(),
  /** CSS style part selectors published in this release for panel appearance overrides. */
  parts: z.array(componentStylePartSchema).optional(),
  ports: z.object({
    props: componentConfigSchema,
    events: z.array(componentPortSchema),
    slots: z.array(componentPortSchema),
  }).strict(),
}).strict();

export const appsSdkComponentGroupSchema = z.enum([
  "list",
  "detail",
  "form",
  "action",
  "chart",
  "graph",
  "content",
  "conversation",
  "layout",
]);
export const APPS_SDK_COMPONENT_GROUPS = appsSdkComponentGroupSchema.options;
export type AppsSdkComponentGroup = z.infer<typeof appsSdkComponentGroupSchema>;

export type { ComponentDeclaration } from "./apps-sdk";
