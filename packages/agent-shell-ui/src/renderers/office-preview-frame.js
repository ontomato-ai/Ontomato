/* eslint-disable no-undef */
/* Trusted frame bridge. It runs only inside the nonce-bound opaque srcdoc iframe copied as a local asset. */
(() => {
  const output = document.querySelector("#output");
  const csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? "";
  const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1] ?? "";
  const report = (kind, detail) => parent.postMessage({ kind, detail, nonce }, "*");

  function stopLink(event) {
    const anchor = event.target instanceof Element ? event.target.closest("a") : null;
    if (!anchor) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  for (const type of ["click", "auxclick"]) document.addEventListener(type, stopLink, true);

  function sanitize(node) {
    DOMPurify.sanitize(node, {
      IN_PLACE: true,
      ADD_DATA_URI_TAGS: ["image"],
      FORBID_TAGS: ["script", "iframe", "object", "embed", "link", "meta", "base", "form"],
    });
    for (const anchor of node.querySelectorAll("a")) {
      anchor.removeAttribute("href");
      anchor.removeAttribute("xlink:href");
      anchor.removeAttributeNS("http://www.w3.org/1999/xlink", "href");
      anchor.removeAttribute("target");
      anchor.setAttribute("aria-disabled", "true");
    }
  }

  function replaceParagraphText(paragraph, text) {
    const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    if (!nodes.length) return;
    nodes[0].nodeValue = text;
    for (const node of nodes.slice(1)) node.nodeValue = "";
  }

  function removeUnrenderedPageFields(root) {
    const patterns = [
      /第\s*页\s*[/／]\s*共\s*页/g,
      /Page\s+of\s+Pages/gi,
    ];
    for (const paragraph of root.querySelectorAll("header p, footer p")) {
      const walker = document.createTreeWalker(paragraph, NodeFilter.SHOW_TEXT);
      let full = "";
      while (walker.nextNode()) full += walker.currentNode.nodeValue;
      let updated = full;
      for (const pattern of patterns) updated = updated.replace(pattern, "");
      if (updated === full) continue;
      updated = updated.replace(/[\t ]+$/u, "");
      if (!updated.trim()) paragraph.remove();
      else replaceParagraphText(paragraph, updated);
    }
  }

  async function checkZipBudget(bytes, limits) {
    const zip = await JSZip.loadAsync(bytes);
    const files = Object.values(zip.files);
    let uncompressed = 0;
    for (const file of files) uncompressed += file._data?.uncompressedSize ?? 0;
    if (files.length > limits.maxEntries || uncompressed > limits.maxUncompressedSize) {
      throw new Error("The Office archive exceeds the preview ZIP budget.");
    }
  }

  async function renderPptx(bytes, limits) {
    const viewer = new PPTXjs.PptxViewer(output, {
      mode: "slideshow",
      scale: "fit",
      keyboard: "global",
      externalMedia: false,
      slideshow: { transition: "none" },
      limits,
    });
    const deck = await viewer.load(bytes);
    sanitize(output);
    await Promise.all([...output.querySelectorAll("img")].map((image) => image.decode().catch(() => undefined)));
    return { count: viewer.slideCount, slides: deck.slides.length };
  }

  async function renderDocx(bytes, limits) {
    await checkZipBudget(bytes, limits);
    const rendered = document.createElement("div");
    await docx.renderAsync(bytes, rendered, null, { renderAltChunks: false, useBase64URL: true });
    sanitize(rendered);
    removeUnrenderedPageFields(rendered);
    output.append(...rendered.childNodes);
    await Promise.all([...output.querySelectorAll("img")].map((image) => image.decode().catch(() => undefined)));
    return { count: output.querySelectorAll("section.docx").length, sections: output.querySelectorAll("section.docx").length };
  }

  window.addEventListener("message", async (event) => {
    if (event.source !== parent || event.data?.type !== "document") return;
    const { format, bytes, zipLimits } = event.data;
    output.className = format;
    try {
      const detail = format === "pptx" ? await renderPptx(bytes, zipLimits) : await renderDocx(bytes, zipLimits);
      report("rendered", detail);
    } catch (error) {
      report("error", { message: error instanceof Error ? error.message : String(error) });
    }
  });

  report("ready", { origin: self.origin, url: location.href });
})();
