import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { viteStaticCopy } from "vite-plugin-static-copy";

const packageRoot = (name) => fileURLToPath(new URL(`../node_modules/${name}/`, import.meta.url));
const packageFile = (name, file) => join(packageRoot(name), file);
const frameBridge = fileURLToPath(new URL("../src/renderers/office-preview-frame.js", import.meta.url));
const slash = (path) => path.replaceAll("\\", "/");
const target = (src, dest) => ({ src: slash(src), dest });

/** The one Office/PDF asset copy manifest used by both browser product builds. */
export function officePreviewCopyTargets() {
  return [
    target(packageFile("dompurify", "dist/purify.min.js"), "office-preview/isolation"),
    target(packageFile("dompurify", "LICENSE"), "office-preview/isolation"),
    target(frameBridge, "office-preview/isolation"),
    target(packageFile("@meshesha/pptxjs", "dist/pptxjs.umd.js"), "office-preview/pptx"),
    target(packageFile("@meshesha/pptxjs", "LICENSE"), "office-preview/pptx"),
    target(packageFile("jszip", "dist/jszip.min.js"), "office-preview/docx"),
    target(packageFile("jszip", "LICENSE.markdown"), "office-preview/docx"),
    target(packageFile("docx-preview", "dist/docx-preview.min.js"), "office-preview/docx"),
    target(packageFile("docx-preview", "LICENSE"), "office-preview/docx"),
    target(packageFile("pdfjs-dist", "build/pdf.min.mjs"), "office-preview/pdf"),
    target(packageFile("pdfjs-dist", "build/pdf.worker.min.mjs"), "office-preview/pdf"),
    target(packageFile("pdfjs-dist", "LICENSE"), "office-preview/pdf"),
    target(packageFile("pdfjs-dist", "cmaps/*"), "office-preview/pdf/cmaps"),
    target(packageFile("pdfjs-dist", "standard_fonts/*"), "office-preview/pdf/standard_fonts"),
    target(packageFile("pdfjs-dist", "wasm/*"), "office-preview/pdf/wasm"),
    target(packageFile("pdfjs-dist", "iccs/*"), "office-preview/pdf/iccs"),
  ];
}

export function officePreviewStaticCopyPlugin() {
  return viteStaticCopy({ targets: officePreviewCopyTargets() });
}
