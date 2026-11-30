import { z } from "zod";
import { runtimeJsonObjectSchema } from "./agent-runtime-values";
import { panelChildObjectIdentitySchema, panelMemberPathSchema, panelOperationCallSchema, panelOperationIdSchema } from "./panel-manifest";
import { platformHasChildCollection } from "./platform-object-types";

/*
 * What a message sent from beside a page carries (overall design 3.4): the page the reader is on and what is selected
 * in it. It is one line at the end of the message, part of the text the agent reads; the send protocol does not change.
 *
 * This is the one public shape: the page beside the conversation, the panel host and the platform's own pages hand over
 * this, so what a message says about "this one" is decided once. An app frame reports less than this — its own name for
 * the page and the object the reader selected — because the registration key and the address belong to the platform
 * that opened it; `pageContextOf` completes that report into this shape.
 *
 * The name and the address are the shell's own facts: it opened the page and wrote its address, so a message sent
 * before the page reported anything still names it, without the reader waiting. The selection is the page's own report,
 * and only a reported one rides.
 *
 * The page rides on the conversation's first message or when the address moved to another one: repeating the address
 * would spend the agent's context on something that changed once. A draft parameter, a scroll or an enlarged page is the
 * same page.
 *
 * `pageContextLine` writes that line and `pageLineAddress` reads it back, so the shell's own recognition of a page a
 * reopened conversation already named cannot drift from the way it was written. A file open beside the conversation
 * (an artifact under `outputs/`) takes the page's place with its own line, `fileContextLine`, read back by
 * `fileLinePath`; `carriedTargetIn` reads a reopened conversation's history for whichever of them it told last, or that
 * it said the target was closed. Every way the line is written and read back is here.
 */
const pageSelection = z
  .object({
    /** What kind of thing was selected (an ontology object, a file, a row) and what the message names it by. */
    kind: z.string().min(1).max(200),
    id: z.string().min(1).max(1000),
    label: z.string().min(1).max(500),
    url: z.string().max(2000).optional(),
    /** The child panel whose public state supplied this selection. */
    memberPath: z.lazy(() => panelMemberPathSchema.nonempty()).optional(),
  })
  .strict();

/** The exact identity is parent plus id. The label names the parent type, parent record and child for the reader. */
const pageChildSelection = pageSelection.extend({
  kind: z.literal("child-object"),
  id: panelChildObjectIdentitySchema.shape.primaryKey,
  parent: panelChildObjectIdentitySchema.shape.parent,
  collection: z.string().min(1).max(200),
}).refine(({ parent, collection }) => !parent.objectType.startsWith("platform:") || platformHasChildCollection(parent.objectType, collection), {
  path: ["collection"], message: "Undeclared child collection for this parent type",
});

export const pageSelectionSchema = z.union([
  pageChildSelection,
  pageSelection.refine(({ kind }) => kind !== "child-object", { path: ["kind"], message: "Child selection requires its parent and collection" }),
]);
export type PageSelection = z.infer<typeof pageSelectionSchema>;

const pageHighlightedObjectSchema = z
  .object({
    kind: z.string().min(1).max(200),
    id: z.string().min(1).max(1000),
    label: z.string().min(1).max(500),
  })
  .strict();

const pageSearchHighlightSchema = z
  .object({
    kind: z.literal("search"),
    summary: z.string().min(1).max(500),
    items: z.array(pageHighlightedObjectSchema).max(200).readonly(),
    partialEdges: z.boolean().optional(),
    partialNotice: z.string().min(1).max(500).optional(),
    memberPath: z.lazy(() => panelMemberPathSchema.nonempty()).optional(),
  })
  .strict();

const pagePathHighlightSchema = z
  .object({
    kind: z.literal("path"),
    summary: z.string().min(1).max(500),
    from: pageHighlightedObjectSchema,
    to: pageHighlightedObjectSchema,
    found: z.boolean(),
    hops: z.number().int().min(0).optional(),
    nodes: z.array(pageHighlightedObjectSchema).max(200).readonly(),
    edges: z.array(pageHighlightedObjectSchema).max(200).readonly(),
    partialEdges: z.boolean().optional(),
    partialNotice: z.string().min(1).max(500).optional(),
    memberPath: z.lazy(() => panelMemberPathSchema.nonempty()).optional(),
  })
  .strict();

/** What a component currently highlights on the page (search matches or a directed path result), distinct from selection. */
export const pageHighlightSchema = z.discriminatedUnion("kind", [
  pageSearchHighlightSchema,
  pagePathHighlightSchema,
]);
export type PageHighlight = z.infer<typeof pageHighlightSchema>;

const pageFormTargetSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("object"),
      objectType: z.string().min(1).max(200),
      primaryKey: z.string().min(1).max(1000),
    })
    .strict(),
  z
    .object({
      kind: z.literal("draft"),
      objectType: z.string().min(1).max(200),
    })
    .strict(),
]);

/** Live snapshot of a mounted form on the page, including any unsaved edits from the user or an active draft. */
export const pageFormSnapshotSchema = z
  .object({
    /** Member slot key of the form in its panel. */
    member: z.string().min(1).max(200),
    /** Placed child panel path when the form belongs to a nested panel. */
    memberPath: z.lazy(() => panelMemberPathSchema.nonempty()).optional(),
    /** Unique mounted instance ID for this form; rotates when target, parent inputs, fixed fields, or panel definition change. */
    formInstanceId: z.string().min(1).max(200).optional(),
    /** The object or create-draft this form is currently editing. */
    target: pageFormTargetSchema.optional(),
    /** Whether the form holds unsaved edits relative to its opened baseline. */
    dirty: z.boolean(),
    /** Field paths currently modified relative to the opened baseline. */
    dirtyFields: z.array(z.string().min(1).max(500)).max(200).readonly().optional(),
    /** Current live field values in the form, including unsaved user edits, with secret values removed. */
    values: runtimeJsonObjectSchema,
    /** Whether each active secret field is filled, keyed by JSON Pointer. */
    secretFields: z.record(z.string().min(1).max(500), z.boolean()).optional(),
    /** The current customer Action save call, prepared by the form's own field wiring. */
    save: z.object({
      operationId: panelOperationIdSchema,
      call: panelOperationCallSchema,
    }).strict().optional(),
  })
  .strict();
export type PageFormSnapshot = z.infer<typeof pageFormSnapshotSchema>;

export const pageContextSchema = z
  .object({
    /**
     * The page's registration key, where a page has one: the platform's own pages and a panel are named by their
     * application use. It is internal — an agent read names, not keys — and the message line names the address instead.
     */
    pageKey: z.string().min(1).max(200).optional(),
    /**
     * The page's address, as the page shows it: the same address an answer links to and the platform's `?page=` carries.
     * The line names it, so an agent that hears of two pages with one title can tell which one is beside it.
     */
    url: z.string().min(1).max(4000),
    /**
     * What the reader calls the page. A panel application's page is named in the platform's catalog, and its frame reports
     * that name once it runs; a shell that has none yet names the address alone rather than a made-up name.
     */
    label: z.string().max(500),
    /** What the page reports is selected in it; a page that reports nothing yet has none. */
    selection: z.array(pageSelectionSchema).max(100).readonly(),
    /** What components on the page highlight (such as search hits or a directed path), separate from selection. */
    highlights: z.array(pageHighlightSchema).max(20).readonly().optional(),
    /** Current values of the panel's declared public state (tabs, filters, view modes, selections, etc.). */
    state: runtimeJsonObjectSchema.optional(),
    /** Current live values and unsaved state of mounted forms on the page (including unsaved user edits). */
    forms: z.array(pageFormSnapshotSchema).max(20).readonly().optional(),
  })
  .strict();
export type PageContext = z.infer<typeof pageContextSchema>;

/**
 * Completes what an app frame reports into a message's page context. The frame knows its page's name and what is
 * selected; the shell knows the frame's address, and a page's registration key belongs to the application that declared
 * the frame, not to the frame. This is the one place the app's own report is translated.
 */
export function pageContextOf(report: {page: string; selection: {className: string; primaryKey: string; name: string} | null}, url: string): PageContext {
  return {
    url,
    label: report.page,
    selection: report.selection
      ? [{ kind: report.selection.className, id: report.selection.primaryKey, label: report.selection.name }]
      : [],
  };
}

/** The address without what does not change which page it is: the fragment and a trailing slash. */
export function samePageAddress(url: string): string {
  const parsed = new URL(url.replace(/^#/, ""), "http://page.invalid");
  return (parsed.pathname + parsed.search).replace(/\/+$/, "") || "/";
}

/** Whether a message carries the page: the conversation has none yet, or the page it was sent from moved elsewhere. */
export function pageMoved(lastSent: string | null, page: PageContext): boolean {
  return lastSent === null || lastSent !== samePageAddress(page.url);
}

/** A message ends with one line and the separators between its parts. */
const PART_SEPARATOR = "；";

/**
 * A line's parts: the page, with a name the reader reads and the address that tells it from its namesakes, and a
 * selection. A page that has no name here is named by its address alone (`label` is empty).
 */
export interface PageLinePrompts {
  page: (page: { label: string; url: string }) => string;
  /** The same line for a page the shell cannot name yet: the address alone. */
  pageAddress: (url: string) => string;
  selection: (label: string) => string;
  /** Optional wrapper for highlighted graph/component results (search hits or a directed path). */
  highlight?: (label: string) => string;
  /** Optional wrapper for the panel's declared public state snapshot. */
  state?: (state: string) => string;
  /** Optional wrapper for the panel's mounted form contents snapshot. */
  forms?: (forms: string) => string;
}

/** A run of escaped bytes beyond ASCII: the UTF-8 of characters a reader reads, such as a board's Chinese name. */
const ESCAPED_TEXT = /(?:%[89A-F][0-9A-F])+/gi;

/**
 * An address as the line shows it: the characters a reader reads are decoded, and everything that structures the
 * address (`/`, `?`, `&`, `=`, `%`, a space) stays as written, so the address in the line still opens the page and reads
 * back as the same page. A run that is no UTF-8 text is an address's own bytes and stays escaped.
 */
function readableAddress(url: string): string {
  return url.replace(ESCAPED_TEXT, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/**
 * The page part of the line: its name and its address, or the address alone for a page the shell cannot name yet (a
 * panel's, before its frame reports the name its application declares).
 */
function pagePart(page: { label: string; url: string }, prompts: PageLinePrompts): string {
  const url = readableAddress(page.url);
  return page.label ? prompts.page({ label: page.label, url }) : prompts.pageAddress(url);
}

/**
 * The one line a message ends with: the page (when it rides) and what is selected in it. The page is one part, holding
 * both its name and its address, so a reader of the line cannot take the name alone for the page's whole identity.
 */
export function pageContextLine(page: PageContext, prompts: PageLinePrompts, carriesPage: boolean): string {
  return [
    ...(carriesPage ? [pagePart(page, prompts)] : []),
    ...page.selection.map((item) => prompts.selection(selectionPart(item))),
    ...(page.highlights ?? []).flatMap((item) => highlightParts(item, prompts.highlight)),
    ...(page.state && Object.keys(page.state).length > 0 ? [statePart(page.state, prompts.state)] : []),
    ...(page.forms && page.forms.length > 0 ? [formsPart(page.forms, prompts.forms)] : []),
  ].join(PART_SEPARATOR);
}

/** The panel's current declared public state as the trailing context line reports it. */
function statePart(state: Record<string, unknown>, format: PageLinePrompts["state"]): string {
  const serialized = JSON.stringify(state);
  return format ? format(serialized) : `State: ${serialized}`;
}

/** The panel's currently open form contents (including unsaved user edits) as the trailing context line reports them. */
function formsPart(forms: readonly PageFormSnapshot[], format: PageLinePrompts["forms"]): string {
  const serialized = JSON.stringify(forms);
  return format ? format(serialized) : `Form: ${serialized}`;
}

/**
 * A highlight entry as the line names it. When a path query ran on a graph with hidden edges, the permission notice
 * rides as a separate clause so "no path in visible range" and "relations are incomplete" stay distinct.
 */
function highlightParts(item: PageHighlight, format: PageLinePrompts["highlight"]): string[] {
  const wrap = (text: string) => (format ? format(text) : text);
  const summary = item.memberPath ? `${item.summary} memberPath=${JSON.stringify(item.memberPath)}` : item.summary;
  const parts = [wrap(summary)];
  if (item.partialNotice) parts.push(item.partialNotice);
  return parts;
}

/**
 * A selection as the line names it. One made in a panel placed inside the page also gives that placement's path, with
 * the selection that chose it, exactly as the panel's reads and operations take it: the agent can reach the placed
 * panel only by it, so it is written as given, not described.
 */
function selectionPart(item: PageSelection): string {
  return item.memberPath ? `${item.label} memberPath=${JSON.stringify(item.memberPath)}` : item.label;
}

/** What the address stands between in the page prompt, once its other two parts are found. */
const ADDRESS_START = "\u0000address-start";
const ADDRESS_END = "\u0000address-end";

/** An address as a page shows it: the platform's own path, which a name does not start with. */
const ADDRESS = /^\/\S*/;

/**
 * The address a message's page line names, for a conversation reopened after it was sent; null for a message that names
 * no page. The prompts are the reader's own, so the line is read back exactly as `pageContextLine` wrote it in the same
 * language: where the name begins and ends is found from the page prompt itself. A page's name may hold brackets of its
 * own ("Scheduled tasks (trial)"), so the address is the first path the line reaches after it, not the last bracket.
 */
export function pageLineAddress(text: string, prompts: PageLinePrompts): string | null {
  for (const template of [prompts.page({ label: ADDRESS_START, url: ADDRESS_END }), prompts.pageAddress(ADDRESS_END)]) {
    const address = addressInLine(text, template);
    if (address !== null) return address;
  }
  return null;
}

/**
 * The address a line written with this page prompt names, if the message has such a line. The prompt's text before the
 * name begins is what the line opens with; a prompt without a name there opens with its own text up to the address.
 */
function addressInLine(text: string, template: string): string | null {
  const named = template.indexOf(ADDRESS_START);
  const start = named < 0 ? template.indexOf(ADDRESS_END) : named;
  const end = template.indexOf(ADDRESS_END);
  if (start < 0 || end < start) return null;
  const before = template.slice(0, start);
  const afterName = template.slice(start + ADDRESS_START.length, end);
  const after = template.slice(end + ADDRESS_END.length);
  const line = text.split("\n").find((entry: string) => entry.startsWith(before));
  if (!line) return null;
  const rest = line.slice(before.length);
  for (let at = rest.indexOf(afterName); at >= 0; at = rest.indexOf(afterName, at + afterName.length)) {
    const atAddress = at + afterName.length;
    const found = ADDRESS.exec(rest.slice(atAddress, after ? rest.indexOf(after, atAddress) : undefined));
    if (found) return found[0];
  }
  return null;
}

/**
 * What a conversation told its agent last about the target beside it: nothing yet (`null`), that it was closed (`""`), a
 * page by its address (`/...`) or a file by its workspace path (`outputs/...`). A page and a file never share a key.
 */
export type CarriedTarget = string | null;
export const CLOSED_TARGET = "";

/** The file open beside the conversation, as its line names it: the title the reader sees and its workspace path. */
export interface FileContext {
  label: string;
  path: string;
}
/** The file line's prompt, in the reader's language. */
export type FileLinePrompt = (file: FileContext) => string;

/** The line a message ends with while a file is open beside the conversation: its title and its path. */
export function fileContextLine(file: FileContext, prompt: FileLinePrompt): string {
  return prompt(file);
}

const NAME = "\u0000file-name";
const PATH = "\u0000file-path";

/**
 * The path a message's file line names, for a conversation reopened after it was sent; null for a message that names no
 * file. The prompt is the reader's own, so the line is read back as `fileContextLine` wrote it in the same language. A
 * title may hold brackets of its own, so the path is the last one the line holds.
 */
export function fileLinePath(text: string, prompt: FileLinePrompt): string | null {
  const template = prompt({ label: NAME, path: PATH });
  const before = template.slice(0, template.indexOf(NAME));
  const between = template.slice(template.indexOf(NAME) + NAME.length, template.indexOf(PATH));
  const after = template.slice(template.indexOf(PATH) + PATH.length);
  const line = text.split("\n").reverse().find((entry) => entry.startsWith(before) && entry.endsWith(after));
  if (!line) return null;
  const rest = line.slice(before.length, line.length - after.length);
  const at = rest.lastIndexOf(`${between}outputs/`);
  return at < 0 ? null : rest.slice(at + between.length);
}

/**
 * What a reopened conversation already carries, read from its messages' last lines: the last page or file they named, or
 * `""` when the last such line said it was closed. A conversation whose messages say none of these carries nothing.
 */
/**
 * What the reader wrote in a message sent from beside a page or a file: the message without the line the shell ended it
 * with — the page and what is selected in it, the file, or that the target was closed. The agent reads that line; the
 * reader's own message is shown without it. A message whose last paragraph is no such line is the reader's as it is.
 */
export function writtenText(text: string, prompts: PageLinePrompts & { file: FileLinePrompt; closed: string }): string {
  const at = text.lastIndexOf("\n\n");
  if (at < 0) return text;
  const line = text.slice(at + 2);
  const told = line === prompts.closed || fileLinePath(line, prompts.file) !== null || pageLineAddress(line, prompts) !== null
    || selectionLine(line, prompts.selection)
    || (prompts.highlight !== undefined && selectionLine(line, prompts.highlight))
    || (prompts.state !== undefined ? selectionLine(line, prompts.state) : line.startsWith("State: "))
    || (prompts.forms !== undefined ? selectionLine(line, prompts.forms) : line.startsWith("Form: "));
  return told ? text.slice(0, at) : text;
}

/** A line holding only what is selected, for a page the conversation was already told about. */
function selectionLine(line: string, selection: PageLinePrompts["selection"]): boolean {
  const template = selection(NAME);
  const before = template.slice(0, template.indexOf(NAME));
  return before !== "" && line.startsWith(before);
}

export function carriedTargetIn(
  texts: readonly string[],
  prompts: PageLinePrompts & { file: FileLinePrompt; closed: string },
): CarriedTarget {
  for (const text of [...texts].reverse()) {
    if (text.endsWith(`\n\n${prompts.closed}`)) return CLOSED_TARGET;
    const file = fileLinePath(text, prompts.file);
    if (file !== null) return file;
    const address = pageLineAddress(text, prompts);
    if (address !== null) return samePageAddress(address);
  }
  return null;
}

/* --- Run-level page placement and discovery --- */

const entranceApplicationIdSchema = z.string().min(1);
const entranceKeySchema = z.string().min(1);
const entrancePageKeySchema = z.string().min(1);
const localizedTextSchema = z.record(z.string(), z.string());

export const pageEntranceSchema = z.object({
  applicationId: entranceApplicationIdSchema,
  entryKey: entranceKeySchema,
  pageKey: entrancePageKeySchema,
}).strict();
export type PageEntrance = z.infer<typeof pageEntranceSchema>;

/** Server-verified placement of the page that initiated one user turn. It deliberately carries no skill identity. */
export const currentPageContextSchema = pageEntranceSchema.extend({
  useId: z.string().min(1),
  panelId: z.string().min(1),
  path: z.string().min(1).startsWith("/"),
  memberPath: panelMemberPathSchema,
}).strict();
export type CurrentPageContext = z.infer<typeof currentPageContextSchema>;

/** The existing wire field keeps its name at host boundaries; its content is now the current page placement. */
export const pageSkillContextSchema = currentPageContextSchema;
export type PageSkillContext = CurrentPageContext;

export const assistantAgentsQuerySchema = z.union([
  z.object({}).strict(),
  z.object({ applicationId: entranceApplicationIdSchema }).strict(),
  pageEntranceSchema,
]);
export type AssistantAgentsQuery = z.infer<typeof assistantAgentsQuerySchema>;

export const pageCatalogApplicationSchema = z.object({
  applicationId: entranceApplicationIdSchema,
  name: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
}).strict();
export type PageCatalogApplication = z.infer<typeof pageCatalogApplicationSchema>;

export const pageCatalogEntrySchema = pageEntranceSchema.extend({
  useId: entranceKeySchema,
  panelId: z.string().min(1).nullable(),
  kind: z.enum(["panel", "native", "frame-conversation"]),
  path: z.string().min(1).startsWith("/"),
  name: z.string().min(1),
  description: z.string().min(1).optional(),
  groupKey: z.string().min(1).optional(),
}).strict();
export type PageCatalogEntry = z.infer<typeof pageCatalogEntrySchema>;

export const pageCatalogGroupSchema = z.object({
  key: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().min(1).optional(),
  entries: z.array(pageCatalogEntrySchema),
}).strict();
export type PageCatalogGroup = z.infer<typeof pageCatalogGroupSchema>;

export const pageCatalogRequestSchema = z.object({
  applicationId: entranceApplicationIdSchema.optional(),
}).strict();
export type PageCatalogRequest = z.infer<typeof pageCatalogRequestSchema>;

export const pageCatalogResponseSchema = z.object({
  applications: z.array(pageCatalogApplicationSchema),
  groups: z.array(pageCatalogGroupSchema).optional(),
  entries: z.array(pageCatalogEntrySchema).optional(),
}).strict();
export type PageCatalogResponse = z.infer<typeof pageCatalogResponseSchema>;

export const pageSearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(200),
}).strict();
export type PageSearchRequest = z.infer<typeof pageSearchRequestSchema>;

export const pageSearchResultSchema = z.object({
  application: pageCatalogApplicationSchema,
  entry: pageCatalogEntrySchema,
  breadcrumb: z.array(z.string().min(1)).min(1),
}).strict();
export type PageSearchResult = z.infer<typeof pageSearchResultSchema>;

export const pageSearchResponseSchema = z.object({
  results: z.array(pageSearchResultSchema),
}).strict();
export type PageSearchResponse = z.infer<typeof pageSearchResponseSchema>;

export const pageDescriptionRequestSchema = pageEntranceSchema;
export type PageDescriptionRequest = z.infer<typeof pageDescriptionRequestSchema>;

export const pageDescriptionResponseSchema = z.object({
  markdown: z.string().min(1),
}).strict();
export type PageDescriptionResponse = z.infer<typeof pageDescriptionResponseSchema>;
