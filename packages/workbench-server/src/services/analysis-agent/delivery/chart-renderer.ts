import { echartDir } from "../../../content/layout";
import { readFile } from "node:fs/promises";
import path from "node:path";
import * as echarts from "echarts";
import { getBrowser } from "./browser";
import { chartMapGeojson } from "@ontomato/contracts/chart-maps";
import { themedChartHtml } from "@ontomato/contracts/chart-presentation";
import { exportChartTheme } from "../../chart-theme";
import { chartMapNames } from "./chart-export";




const CHART_VIEWPORT_WIDTH = 1000;
const CHART_VIEWPORT_HEIGHT = 500;
/** Draw the platform chart option to SVG with the workbench server's own ECharts dependency. */
export async function renderChartOptionToDataUrl(option: Record<string, any>, theme: Record<string, unknown>): Promise<string> {
  for (const resource of chartMapNames(option)) echarts.registerMap(resource, await chartMapGeojson(resource) as any);
  const chart = echarts.init(null, theme, { renderer: "svg", ssr: true, width: CHART_VIEWPORT_WIDTH, height: CHART_VIEWPORT_HEIGHT } as any);
  chart.setOption({ ...option, animation: false });
  const svg = chart.renderToSVGString();
  chart.dispose();
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

/** Rasterize the generated chart for Markdown renderers that only accept raster data images. */
export async function renderChartOptionToPngDataUrl(option: Record<string, any>, theme: Record<string, unknown>): Promise<string> {
  const svg = await renderChartOptionToDataUrl(option, theme);
  const page = await (await getBrowser()).newPage({ deviceScaleFactor: 2 });
  try {
    await page.route("**/*", route => route.abort());
    await page.setContent(`<img src="${svg}" width="${CHART_VIEWPORT_WIDTH}" height="${CHART_VIEWPORT_HEIGHT}">`);
    const image = page.locator("img");
    if (!await image.evaluate((element: HTMLImageElement) => element.naturalWidth)) {
      throw new Error("Could not render the chart image");
    }
    const png = await image.screenshot({ type: "png" });
    return `data:image/png;base64,${png.toString("base64")}`;
  } finally {
    await page.close();
  }
}

let chartRuntimeScriptPromise: Promise<string> | null = null;

async function getChartRuntimeScript() {
  if (!chartRuntimeScriptPromise) {
    chartRuntimeScriptPromise = readFile(path.join(echartDir(), "echarts.min.js"), "utf-8");
  }
  return chartRuntimeScriptPromise;
}

function escapeInlineScript(value: string) {
  return String(value || "").replace(/<\/script/gi, "<\\/script");
}

function inlineChartRuntime(html: string, echartsScript: string) {
  let normalizedHtml = String(html || "").trim();
  const inlineScriptTag = `<script>${escapeInlineScript(echartsScript)}</script>`;

  if (
    /<script\b[^>]*src=["'][^"']*echarts(?:\.min)?\.js["'][^>]*>\s*<\/script>/i.test(normalizedHtml)
  ) {
    normalizedHtml = normalizedHtml.replace(
      /<script\b[^>]*src=["'][^"']*echarts(?:\.min)?\.js["'][^>]*>\s*<\/script>/i,
      inlineScriptTag
    );
  } else if (normalizedHtml.includes("echarts.init(")) {
    if (/<\/head>/i.test(normalizedHtml)) {
      normalizedHtml = normalizedHtml.replace(/<\/head>/i, `${inlineScriptTag}\n</head>`);
    } else {
      normalizedHtml = `${inlineScriptTag}\n${normalizedHtml}`;
    }
  }

  return normalizedHtml;
}

function ensureChartDocument(html: string) {
  const normalizedHtml = String(html || "").trim();
  if (/<html[\s>]/i.test(normalizedHtml)) {
    return normalizedHtml;
  }

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <style>
      html, body {
        margin: 0;
        padding: 0;
        background: #ffffff;
      }
    </style>
  </head>
  <body>
${normalizedHtml}
  </body>
</html>`;
}

export async function renderChartHtmlToDataUrl(
  html: string,
  timeoutMs: number = 30_000,
  options: { offline?: boolean; signal?: AbortSignal } = {}
): Promise<string> {
  options.signal?.throwIfAborted();
  const browser = await getBrowser();
  const echartsScript = await getChartRuntimeScript();

  const chartPage = await browser.newPage({
    viewport: { width: CHART_VIEWPORT_WIDTH, height: CHART_VIEWPORT_HEIGHT },
    deviceScaleFactor: 2,
  });

  const cancel = () => { void chartPage.close().catch(() => {}); };
  options.signal?.addEventListener("abort", cancel, {once: true});
  try {
    options.signal?.throwIfAborted();
    if (options.offline) {
      await chartPage.context().route("**/*", route => route.abort());
      await chartPage.routeWebSocket("**/*", socket => socket.close());
    }
    let content = themedChartHtml(ensureChartDocument(inlineChartRuntime(html, echartsScript)), exportChartTheme());
    if (options.offline) {
      const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none';">`;
      content = content.replace(/<head[^>]*>/i, match => match + policy);
    }
    await chartPage.setContent(content, {
      waitUntil: "load",
      timeout: timeoutMs,
    });

    await chartPage.waitForFunction(
      () => {
        const graphic = document.querySelector("#chart canvas, #chart svg, canvas, svg");
        if (!graphic) return false;
        const rect = graphic.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      },
      undefined,
      { timeout: Math.min(timeoutMs, 15_000) }
    );

    await chartPage.evaluate(async () => {
      if (document.fonts?.ready) {
        await document.fonts.ready;
      }

      const chartRoot = document.getElementById("chart");
      const echartsRef = (window as any).echarts;
      const chartInstance =
        chartRoot && echartsRef?.getInstanceByDom ? echartsRef.getInstanceByDom(chartRoot) : null;

      if (chartInstance?.resize) {
        chartInstance.resize();
      }

      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    await chartPage.waitForTimeout(500);

    const screenshot = await chartPage.screenshot({
      type: "png",
      animations: "disabled",
    });

    options.signal?.throwIfAborted();
    return `data:image/png;base64,${screenshot.toString("base64")}`;
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    await chartPage.close();
  }
}
