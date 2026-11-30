import { readFileSync } from "node:fs";
import { join } from "node:path";
import { productPanelResponseSchema } from "@ontomato/contracts/product-panels";

export function registeredContent(name: string) {
  const directory = join(__dirname, "../../../workbench-ui/resources/builtin-panels", name);
  const read = (name: string) => readFileSync(join(directory, name), "utf8");
  const date = "2026-11-30T00:00:00.000Z";
  const metadata = { domainId: null, ownerId: null, editable: false, revision: 1, createdAt: date, updatedAt: date };
  const { id, input } = JSON.parse(read("registration.json")).panels[0];
  const panel = { ...input, ...JSON.parse(read("panel.json")), ...metadata,
    id, visibility: "platform", content: { html: read("panel.html"), module: read("panel.mjs") } };
  const projections = Object.fromEntries((JSON.parse(read("projections.json")) as { id: string; input: object }[])
    .map(({ id, input }) => [id, { status: "ready", projection: { ...input, ...metadata, id } }]));
  return productPanelResponseSchema.parse({ panel, projections });
}
