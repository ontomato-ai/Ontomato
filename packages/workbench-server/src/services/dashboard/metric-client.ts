import { z } from "zod";
import {
  dashboardMetricDescriptionSchema, dashboardMetricOutputSchema,
  dashboardParameterFormSchema, dashboardParameterResultSchema,
  type DashboardMetricReference,
} from "@ontomato/contracts/dashboard";
import { runtimeJsonObjectSchema } from "@ontomato/contracts/agent-runtime-values";
import { config } from "../../config/application";
import { environment } from "../../config/environment";
import { backendPost, buildBackendHeaders, BackendResponseError, AuthFailedError } from "../../utils/backend-client";
import { tForLocale } from "../../i18n";
import { HttpError } from "../../utils/errors";
import type { AssistantCredentials } from "../../platform/agent-runtime/runtime";

const settledSchema = z.object({
  metricId: z.string(), parameters: runtimeJsonObjectSchema,
  status: z.string(), revision: z.string(), name: z.string(),
  settlementPath: z.string().optional(),
});

function parseMetricResponse<T>(text: string, schema: z.ZodType<T>): T {
  try {
    return schema.parse(JSON.parse(text));
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError)
      throw new HttpError(502, "Invalid response from the metric service", "INVALID_METRIC_RESPONSE");
    throw error;
  }
}

/** Dashboard calls carry the original user and domain; Java owns all metric rules. */
export class DashboardMetricClient {
  constructor(readonly domainId: string, readonly credentials: AssistantCredentials) {}

  private async post<T>(path: string, body: unknown, schema: z.ZodType<T>, adoption = false): Promise<T> {
    try {
      const response = await backendPost(path, config.dataQuery.baseUrl.replace(/\/$/, "") + path, body, {
        headers: {
          ...buildBackendHeaders(this.credentials.token, undefined, this.credentials.locale, this.credentials.apiKey, this.credentials.headers),
          "X-Domain-Id": this.domainId,
          ...(adoption ? { "X-Ontomato-Query-Service-Token": environment.agentRuntime().queryServiceToken } : {}),
        },
        retries: 1, errorDetailLimit: 16000,
      });
      return parseMetricResponse(response.text, schema);
    } catch (error) {
      if (error instanceof BackendResponseError || error instanceof AuthFailedError) {
        const code = error.status === 409 ? "METRIC_SPEC_CHANGED"
          : error.status === 404 ? "METRIC_UNAVAILABLE" : error.code;
        throw new HttpError(error.status, code === "CREATE_FORBIDDEN" ? tForLocale(this.credentials.locale, "dashboard.createDataForbidden") : error.message, code);
      }
      throw error;
    }
  }

  settle(input: { question: string; recipe: unknown; calculation?: string; outputShape: unknown }) {
    return this.post("/ontology/ai/metrics/settle-from-dataset", input, settledSchema, true);
  }
  settleDirect(input: { title?: string; question: string; recipe: unknown; receiptId?: string }) {
    return this.post("/ontology/ai/metrics/settle-from-dataset", {
      mode: "direct",
      question: input.question,
      recipe: input.recipe,
      ...(input.title ? { title: input.title } : {}),
      ...(input.receiptId ? { receiptId: input.receiptId } : {}),
    }, settledSchema, true);
  }
  describe(id: string) {
    return this.post("/ontology/query/metrics/describe", { id }, dashboardMetricDescriptionSchema);
  }
  execute(query: DashboardMetricReference, revision: string) {
    return this.post("/ontology/query/metrics/execute", {
      id: query.metricId, revision, parameters: query.parameters,
    }, dashboardMetricOutputSchema);
  }
  form(query: DashboardMetricReference) {
    return this.post("/ontology/query/metrics/parameter-form", {
      id: query.metricId, parameters: query.parameters,
    }, dashboardParameterFormSchema);
  }
  parameters(query: DashboardMetricReference, revision: string, values: Record<string, string>) {
    return this.post("/ontology/query/metrics/parse-parameters", {
      id: query.metricId, revision, parameters: query.parameters, values,
    }, dashboardParameterResultSchema);
  }
}
