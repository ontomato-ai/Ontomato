import type { z } from "zod";
import type { PanelReadResultShape } from "./panel-read-results";
import { platformOntologyLayers } from "./platform-object-identifiers";
import { sdkGenericPanelReadResultShapes as sdkResults } from "./panel-operations";

export type PanelReadParameterId = keyof typeof import("./panel-projection").panelReadParameterSchemas;
export type PanelReadResultId = import("./panel-read-results").PanelReadResultReference;

type PanelReadSignature =
  | { parameterMode: "fixed"; params: Readonly<Record<string, PanelReadParameterId>>; requiredParams?: readonly string[] }
  | { parameterMode: "owner"; parameter: PanelReadParameterId };

export type PanelReadOutputType = {
  readonly kind: "scalar";
  readonly type: "boolean" | "string" | "number";
};

export type PlatformReadDeclaration<Result = PanelReadResultId> = PanelReadSignature & {
  source: "type" | "object";
  /** What this read returns about its target, apart from its result format. */
  meaning?: string;
  /** The delivery this read supports. Omitting it keeps the existing whole-value read. */
  delivery?: "value" | "append";
  result: Result;
  /**
   * Object type of each row returned by a collection read when rows belong to a different ontology type than the
   * read's owner (for example `platform:Application.usedPanels` returns `platform:ProductPanel` rows).
   */
  rowType?: string;
  /**
   * Named, typed scalar read-only outputs explicitly published by the owner of this read (for example permission
   * conclusions or navigation targets). Panels may consume only these owner-declared outputs, never arbitrary fields.
   */
  outputs?: Readonly<Record<string, PanelReadOutputType>>;
};

export interface PlatformObjectTypeDeclaration<Result = PanelReadResultId> {
  labelKey?: string;
  /** Set for types that have a declared place in the four-layer ontology. */
  layer?: typeof platformOntologyLayers[number];
  /**
   * When this object type's primary key is composite `<encodeURIComponent(parentPrimaryKey)>/<encodeURIComponent(localKey)>`,
   * declares the owning parent object type so deep-link URLs can omit the redundant parent prefix whenever the manifest
   * carries a unique matching parent deep-link state field.
   */
  parentKeyType?: string;
  reads?: Readonly<Record<string, PlatformReadDeclaration<Result>>>;
  operations?: readonly string[];
  /** Named child collections owned by each instance of this type. */
  childCollections?: readonly string[];
}

/** Local delivery policy of the bound read; it is not part of the author or HTTP declaration. */
export type OwnerReadDeclaration<Schema extends z.ZodTypeAny = z.ZodTypeAny> = PlatformReadDeclaration<PanelReadResultShape<Schema>> & {
  independent?: true;
  /** This owner returns the value's source object types in the read envelope; an absent list means any type can affect it. */
  rereadOnObjectTypes?: true;
};
export type OwnerObjectDeclaration = Omit<PlatformObjectTypeDeclaration, "reads"> & {
  reads?: Readonly<Record<string, OwnerReadDeclaration>>;
};

/** Expose the read signature, retaining its executable value and delivery contract in the owner binding. */
export function publicReadSignature({ result, independent: _independent, rereadOnObjectTypes: _dependencies, ...signature }: OwnerReadDeclaration): PlatformReadDeclaration {
  return { ...signature, result: result.id };
}

export const describeType = (name: string, layer?: PlatformObjectTypeDeclaration["layer"]) => ({
  labelKey: `platformOntology.types.${name}`,
  ...(layer && { layer }),
});

export const referenceReads = {
  options: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelOptionList },
  resolve: { source: "type", parameterMode: "fixed", params: { values: "optionValues" }, requiredParams: ["values"], result: sdkResults.panelOptionList },
} as const satisfies NonNullable<OwnerObjectDeclaration["reads"]>;

export const metadataList = { list: { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList } } as const;

export const objectListRead = { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordList } as const;

export const countRead = { source: "type", parameterMode: "fixed", params: {}, result: sdkResults.panelRecordQuery } as const;

export const definitionFormParams = { values: "panelFormValues", changedField: "changedField" } as const;

export const modelReads = {
  record: { source: "object", parameterMode: "fixed", params: {}, result: sdkResults.panelRecord },
  form: { source: "object", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
  createForm: { source: "type", parameterMode: "fixed", params: definitionFormParams, result: sdkResults.panelFormDescription },
} as const;

export const catalogueRecord = { source: "object", parameterMode: "fixed", params: {} } as const;
