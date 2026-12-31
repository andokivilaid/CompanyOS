/**
 * Pure pieces of the Mermaid renderer: web's configuration and error value,
 * the HTML the two WebViews load, and the size of a rendered diagram.
 *
 * Web renders diagrams in the browser with `mermaid` (apps/web
 * `components/ui/mermaid-renderer.tsx`). The app runs the same Mermaid build
 * (11.15.0, `assets/mermaid/mermaid.min.webjs`) with the same configuration,
 * in its own colours, in one hidden WebView, and shows the resulting SVG string in a static WebView.
 */

import { decidePreviewNavigation } from '@/lib/utils/html-embed';

/** Web's `mermaid.initialize` options, verbatim. The app adds its own colours (`mermaidOptions`). */
export const MERMAID_CONFIG = {
  startOnLoad: false,
  securityLevel: 'strict',
  theme: 'base',
  fontFamily: 'ui-sans-serif, system-ui, sans-serif',
  gitGraph: {
    showBranches: true,
    showCommitLabel: true,
    mainBranchName: 'main',
    rotateCommitLabel: true,
  },
} as const;

/** Told apart in both themes, for the diagrams that need a colour per part: pie, git, timeline, mindmap. */
const SCALE = {
  light: ['#dbeafe', '#dcfce7', '#fef3c7', '#fce7f3', '#ede9fe', '#cffafe', '#ffedd5', '#e4e4e7'],
  dark: ['#1e3a5f', '#1f4a33', '#574315', '#5a2640', '#3f3566', '#164e58', '#5f3a1c', '#3f3f46'],
};

/** Neutral boxes and lines that sit on the code card; colour only where it carries meaning. */
function themeVariables(dark: boolean): Record<string, string | boolean> {
  const [node, edge, ink, line, group, label] = dark
    ? ['#2a2a2c', '#4a4a4f', '#f4f4f5', '#a1a1aa', '#202022', '#2a2a2c']
    : ['#ffffff', '#d4d4d8', '#18181b', '#71717a', '#f4f4f5', '#ffffff'];
  const scale = dark ? SCALE.dark : SCALE.light;
  const variables: Record<string, string | boolean> = {
    darkMode: dark,
    background: dark ? '#1a1a1a' : '#ffffff',
    primaryColor: node,
    primaryBorderColor: edge,
    primaryTextColor: ink,
    secondaryColor: scale[0],
    secondaryTextColor: ink,
    secondaryBorderColor: edge,
    tertiaryColor: group,
    tertiaryTextColor: ink,
    tertiaryBorderColor: edge,
    lineColor: line,
    textColor: ink,
    titleColor: ink,
    edgeLabelBackground: label,
    clusterBkg: group,
    clusterBorder: edge,
    noteBkgColor: scale[2],
    noteBorderColor: edge,
    noteTextColor: ink,
    pieStrokeColor: edge,
    pieOuterStrokeColor: edge,
  };
  for (let i = 0; i < 12; i++) {
    const color = scale[i % scale.length];
    variables[`pie${i + 1}`] = color;
    variables[`cScale${i}`] = color;
    variables[`cScaleLabel${i}`] = ink;
    if (i < 8) {
      variables[`git${i}`] = color;
      variables[`gitBranchLabel${i}`] = ink;
    }
  }
  return variables;
}

/** The options the renderer page starts with, and goes to when the app's theme changes. */
export function mermaidOptions(dark: boolean) {
  return { ...MERMAID_CONFIG, themeVariables: themeVariables(dark) };
}

/** A render that has not answered after this long fails, and the block shows code. */
export const MERMAID_RENDER_TIMEOUT_MS = 10_000;

/** Web's error for a diagram type Mermaid does not know; it shows the source as code. */
export const UNSUPPORTED_DIAGRAM_TYPE = 'unsupported_diagram_type';

/** Maps a Mermaid exception to web's error value. */
export function mermaidErrorMessage(message: string): string {
  return /UnknownDiagramError|No diagram type detected/.test(message) ? UNSUPPORTED_DIAGRAM_TYPE : message;
}

export interface MermaidViewBox {
  width: number;
  height: number;
}

const VIEW_BOX = /viewBox="(-?[\d.eE+-]+)[ ,]+(-?[\d.eE+-]+)[ ,]+([\d.eE+-]+)[ ,]+([\d.eE+-]+)"/;

/** The size of a rendered diagram, from its root `viewBox`; null when it has none. */
export function parseMermaidViewBox(svg: string): MermaidViewBox | null {
  const match = VIEW_BOX.exec(svg);
  if (!match) return null;
  const width = Number(match[3]);
  const height = Number(match[4]);
  if (!(width > 0) || !(height > 0)) return null;
  return { width, height };
}

/**
 * Height of the diagram in a card `containerWidth` wide. Web's stylesheet sets
 * `max-width: 100% !important; height: auto !important` on Mermaid's
 * `width="100%"` SVG, so the diagram always spans the card width and keeps
 * its aspect ratio.
 */
export function mermaidDisplayHeight(viewBox: MermaidViewBox, containerWidth: number): number {
  return Math.ceil((containerWidth * viewBox.height) / viewBox.width);
}

/**
 * The hidden renderer page. Mermaid itself is injected after load (it is 3.3 MB
 * of minified JavaScript that contains `<!--`, which is unsafe inside an HTML
 * `<script>` element), then `__kortixMermaidBoot()` initializes it.
 *
 * Protocol: the app calls `__kortixMermaidRender({ id, chart })`; the page
 * posts `{ ready, version }` once, then `{ id, svg }` or `{ id, error }` per
 * request.
 */
export function rendererHtml(): string {
  return `<!doctype html>
<html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body><div id="scratch" style="position:absolute;left:-10000px;top:0;width:800px"></div>
<script>
(function () {
  var seq = 0;
  var dark = false;
  var tail = Promise.resolve();
  function post(message) { window.ReactNativeWebView.postMessage(JSON.stringify(message)); }
  window.__kortixMermaidBoot = function () {
    try {
      window.mermaid.initialize(${JSON.stringify(mermaidOptions(false))});
      post({ ready: true, version: window.mermaid.version ? window.mermaid.version() : null });
    } catch (e) {
      post({ fatal: String((e && e.message) || e) });
    }
  };
  window.__kortixMermaidRender = function (request) {
    var scratch = document.getElementById('scratch');
    // One at a time: a theme change re-initializes Mermaid for every render after it.
    tail = tail
      .then(function () {
        if (Boolean(request.dark) === dark) return;
        dark = Boolean(request.dark);
        window.mermaid.initialize(dark ? ${JSON.stringify(mermaidOptions(true))} : ${JSON.stringify(mermaidOptions(false))});
      })
      .then(function () { return window.mermaid.render('kortix-mermaid-' + (++seq), request.chart.trim(), scratch); })
      .then(function (result) { post({ id: request.id, svg: result.svg }); })
      .catch(function (e) { post({ id: request.id, error: String((e && e.message) || e) }); })
      .then(function () {
        var leftovers = document.querySelectorAll('[id^="dkortix-mermaid-"]');
        for (var i = 0; i < leftovers.length; i++) leftovers[i].remove();
        scratch.innerHTML = '';
      });
  };
})();
</script></body></html>`;
}

/**
 * `onShouldStartLoadWithRequest` for the Mermaid WebViews: only the inline
 * document loads. A link in a diagram never navigates or leaves the app.
 */
export function allowInlineDocumentLoad(request: { url: string }): boolean {
  return decidePreviewNavigation(request.url) === 'allow';
}

/** The script injected into the renderer page after it loads. */
export function rendererBootScript(mermaidSource: string): string {
  return `${mermaidSource}\n;window.__kortixMermaidBoot();true;`;
}

/** The call that asks the renderer page for one diagram. */
export function rendererRenderScript(id: number, chart: string, dark = false): string {
  return `window.__kortixMermaidRender(${JSON.stringify(dark ? { id, chart, dark } : { id, chart })});true;`;
}

/**
 * Web's `.mermaid-container` overrides. Web writes `hsl(var(--card))` and
 * friends, but its tokens are `oklch(...)`, so every one of those values is
 * invalid at computed-value time and the property falls back to `unset`
 * (inherit). The same holds for `var(--font-geist-sans)`, which web never
 * defines. `unset` reproduces what web actually paints.
 */
const WEB_OVERRIDES = `
.mermaid-container .node { fill: unset !important; stroke: unset !important; }
.mermaid-container .cluster { fill: unset !important; stroke: unset !important; }
.mermaid-container text { fill: unset !important; font-family: unset !important; }
.mermaid-container .edgePath { stroke: unset !important; }
.mermaid-container .marker { fill: unset !important; }`;

/**
 * A label's box is measured in the renderer page, then drawn scaled in the
 * display page. On Android the scaled text comes out a few pixels wider, and
 * the box cut its last letters off. The text now shows past its box, centred.
 */
const WHOLE_LABELS = `
.mermaid-container foreignObject { overflow: visible; }
.mermaid-container svg.flowchart foreignObject > div { display: flex !important; justify-content: center; width: 100%; }`;

interface DisplayHtmlOptions {
  /** Fullscreen: the diagram fits the screen and pinch zoom is on. */
  zoomable?: boolean;
  /** In a message: the diagram is fitted inside this height. */
  maxHeight?: number;
}

/**
 * A static page that shows one rendered SVG. It runs no script: Mermaid's SVG
 * is already sanitized (`securityLevel: 'strict'`), and the page only parses it.
 */
export function displayHtml(svg: string, { zoomable = false, maxHeight }: DisplayHtmlOptions = {}): string {
  const viewport = zoomable
    ? 'width=device-width,initial-scale=1,minimum-scale=1,maximum-scale=5,user-scalable=yes'
    : 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no';
  const layout = zoomable
    ? `html,body{height:100%}body{display:flex;align-items:center;justify-content:center}
.mermaid-container{width:100%}
.mermaid-container svg{max-width:100%!important;max-height:100vh!important;height:auto!important;display:block!important;margin:0 auto!important}`
    : `.mermaid-container svg{max-width:100%!important;${maxHeight ? `max-height:${maxHeight}px!important;` : ''}height:auto!important;display:block!important;margin:0 auto!important}`;
  return `<!doctype html>
<html><head><meta name="viewport" content="${viewport}">
<style>html,body{margin:0;padding:0;background:transparent;-webkit-user-select:none;user-select:none}
${layout}${WEB_OVERRIDES}${WHOLE_LABELS}</style></head>
<body><div class="mermaid-container">${svg}</div></body></html>`;
}
