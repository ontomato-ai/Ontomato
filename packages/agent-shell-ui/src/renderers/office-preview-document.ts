export type OfficePreviewFormat = "pptx" | "docx";

export const OFFICE_IFRAME_SANDBOX = "allow-scripts";

export function officePreviewScriptPaths(format: OfficePreviewFormat): string[] {
  return [
    "isolation/purify.min.js",
    ...(format === "pptx"
      ? ["pptx/pptxjs.umd.js"]
      : ["docx/jszip.min.js", "docx/docx-preview.min.js"]),
    "isolation/office-preview-frame.js",
  ];
}

export function officePreviewCsp(nonce: string): string {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    "style-src 'unsafe-inline'",
    "connect-src 'none'",
    "img-src data: blob:",
    "font-src data: blob:",
    "media-src data: blob:",
    "object-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

export function randomOfficePreviewNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

function scriptTag(source: string, nonce: string): string {
  return `<script nonce="${nonce}">${source.replace(/<\/script/gi, "<\\/script")}<\u002fscript>`;
}

/** Builds the one-document trusted frame. The CSP meta is in the head, before every trusted script. */
export function buildOfficePreviewSrcdoc(format: OfficePreviewFormat, nonce: string, scripts: readonly string[]): string {
  const csp = officePreviewCsp(nonce);
  const tags = scripts.map((source) => scriptTag(source, nonce)).join("\n");
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  body { margin: 0; background: #e5e9ef; font: 15px system-ui, sans-serif; }
  #output.pptx { width: min(calc(100% - 20px), 1280px); margin: 8px auto; }
  /* PPTXjs lets normal runs inherit the empty paragraph run's 100 weight; the missing-font fallback must be regular. */
  #output .pptxjs .slide-prgrph { font-weight: 400; }
  #output.docx { background: #fff; min-height: 100vh; }
  #output.docx section.docx { box-shadow: none; }
</style></head><body><main id="output" class="${format}"></main>
${tags}</body></html>`;
}
