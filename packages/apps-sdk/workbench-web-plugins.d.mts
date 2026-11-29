import type { PluginOption } from "vite";

export function workbenchBrowserPlugins(
  editionSource: string,
  options?: {
    entryRecovery?: (() => PluginOption) | null;
    additional?: readonly PluginOption[];
  },
): Promise<PluginOption[]>;
