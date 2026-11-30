import { z } from "zod";
import { PUBLISHED_MCP_SERVICE } from "@ontomato/contracts/platform-object-types";
import type { McpToolDesc } from "@ontomato/contracts/mcp";
import type { PanelRecord } from "@ontomato/contracts/panel-projection";
import { workbenchManagement } from "@ontomato/contracts/workbench-management";
import { tForLocale } from "../../i18n";
import { workbenchProduct } from "../../product/installed";
import { HttpError } from "../../utils/errors";
import { ownerReadRegistration, type RegisteredDataReadRegistration } from "../product-panels/registered-data-read";
import { publishedMcpCatalogue } from "./catalog";

/** Converts one MCP tool descriptor into a panel record row for `tools` reads. */
export function mcpToolToPanelRecord(tool: McpToolDesc, locale?: string): PanelRecord {
  const text = (key: string) => tForLocale(locale, `panels.mcpTools.${key}`);
  const inputSchema = tool.inputSchema !== undefined && tool.inputSchema !== null
    ? JSON.stringify(tool.inputSchema, null, 2)
    : "";
  return {
    primaryKey: tool.name,
    label: tool.title || tool.name,
    ...(tool.title && tool.title !== tool.name ? { subtitle: tool.name } : {}),
    fields: {
      name: tool.name,
      description: tool.description ?? "",
      inputSchema,
    },
    fieldLabels: {
      name: text("name"),
      description: text("description"),
      inputSchema: text("inputSchema"),
    },
  };
}

export const publishedMcpDataReadRegistrations: RegisteredDataReadRegistration[] =
  (["list", "record", "tools"] as const).map(method =>
    ownerReadRegistration(PUBLISHED_MCP_SERVICE, method, ({ selection: { primaryKey }, credentials: { locale }, location }) => ({
      call: { type: PUBLISHED_MCP_SERVICE, name: method, parameters: {} },
      async present(payload: unknown) {
        z.literal(workbenchManagement.publishedMcpRead.id).parse(payload);
        const { services } = await publishedMcpCatalogue(location, locale);
        if (method === "tools") {
          const service = services.find(item => item.name === primaryKey);
          if (!service) throw new HttpError(404, "Published MCP service not found", "NOT_FOUND");
          return service.tools.map(tool => mcpToolToPanelRecord(tool, locale));
        }

        const text = (key: string) => tForLocale(locale, `panels.simplePages.${key}`);
        const product = workbenchProduct();
        const records: PanelRecord[] = services.map(({ name, title, mcpUrl, tools }) => {
          const known = name === product.analysisMcpServerName
            ? { label: text("analysisMcpTitle"), authHint: text("analysisMcpAuth") }
            : name === product.opsMcpServerName
              ? { label: text("opsMcpTitle"), authHint: text("opsMcpAuth") }
              : null;
          return {
            primaryKey: name,
            label: known ? known.label : (title || name),
            ...(known && { subtitle: known.authHint }),
            fields: {
              mcpUrl,
              status: text("published"),
              toolCount: String(tools.length),
              ...(known && { authHint: known.authHint }),
            },
            fieldLabels: {
              mcpUrl: text("mcpUrl"),
              status: text("status"),
              toolCount: text("availableTools"),
              ...(known && { authHint: text("authHint") }),
            },
            tones: { status: "success" },
          };
        });

        if (method === "list") return records;
        const record = records.find(row => row.primaryKey === primaryKey);
        if (!record) throw new HttpError(404, "Published MCP service not found", "NOT_FOUND");
        return record;
      },
    })),
  );
