import type { Plugin } from "vite";

export function officePreviewCopyTargets(): Array<{ src: string; dest: string }>;
export function officePreviewStaticCopyPlugin(): Plugin;
