import { beforeEach, expect, it, vi } from "vitest";
import type { QueryableClient } from "../../helpers";
import { migrateDomainComponentResultShapes } from "../migration";

const query = vi.fn();
vi.mock("../../../postgres", () => ({ qualifiedTable: (name: string) => `"${name}"` }));

const client = () => ({ query }) as unknown as QueryableClient;

const component = (
  id: string,
  data: Record<string, { results: string[]; required?: boolean }>,
) => ({
  domain_id: "domain-1",
  id,
  definition: {
    name: id,
    declaration: {
      componentId: id,
      data,
    },
    source: { template: "<div />" },
  },
});

beforeEach(() => query.mockReset());

it("rewrites retired owner result references and advances each changed component revision", async () => {
  query.mockResolvedValueOnce({ rows: [
    component("domain-component:metric", {
      result: { results: ["metricOutput"], required: true },
    }),
    component("domain-component:chart", {
      result: { results: ["chartTemplate"], required: true },
    }),
    component("domain-component:current", {
      result: { results: ["panelRecord"], required: true },
    }),
    component("domain-component:binding", {
      result: { results: ["fromBinding"], required: false },
    }),
  ] }).mockResolvedValue({ rowCount: 1 });

  await expect(migrateDomainComponentResultShapes(client())).resolves.toEqual({
    componentsUpdated: 2,
    referencesUpdated: 2,
  });

  expect(query).toHaveBeenCalledTimes(3);
  const updates = new Map(
    query.mock.calls.slice(1).map(call => {
      const params = call[1] as unknown[];
      return [params[1], JSON.parse(params[2] as string)];
    }),
  );
  expect(updates.get("domain-component:metric")).toMatchObject({
    declaration: { data: { result: { results: ["platform:MetricView/Output"] } } },
  });
  expect(updates.get("domain-component:chart")).toMatchObject({
    declaration: { data: { result: { results: ["platform:DashboardCard/ChartTemplate"] } } },
  });
});

it("is a no-op when persisted components already use owner-qualified results", async () => {
  query.mockResolvedValueOnce({ rows: [
    component("domain-component:current", {
      result: { results: ["platform:MetricView/Output"], required: true },
    }),
    component("domain-component:binding", {
      result: { results: ["fromBinding"], required: false },
    }),
  ] });

  await expect(migrateDomainComponentResultShapes(client())).resolves.toEqual({
    componentsUpdated: 0,
    referencesUpdated: 0,
  });
  expect(query).toHaveBeenCalledTimes(1);
});
