import type { PanelRecord } from "@ontomato/contracts/panel-projection";

export const SCHEDULE_LIST_REREAD_MS = 30_000;
export const SCHEDULE_RECORD_REREAD_MS = 5_000;

export function searchTriggerRows(rows: PanelRecord[], search: string | undefined) {
  const query = search?.trim().toLowerCase();
  return query ? rows.filter(row => [row.label, row.fields.targetName, row.fields.settings, row.fields.frequency]
    .some(value => String(value).toLowerCase().includes(query))) : rows;
}
