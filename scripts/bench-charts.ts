#!/usr/bin/env node
// Genera las gráficas SVG de docs/benchmarks/charts/ a partir de los informes JSON de benchmarks.
// Uso: pnpm bench:charts (node scripts/bench-charts.ts)
// Cada gráfica se escribe en versión clara y oscura; el README las sirve con <picture>.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const bench = join(root, 'docs/benchmarks');
const out = join(bench, 'charts');
type Report = {
  results: Record<'baseline' | 'candidato', Record<string, number>>;
  latency: Record<'baseline' | 'candidato', Record<string, number>>;
};
type Theme = 'light' | 'dark';
type Row = { label: string; values: number[] };
type Spec = { title: string; subtitle: string; unit: string; rows: Row[]; series: string[] };

const read = (file: string): Report => JSON.parse(readFileSync(join(bench, file), 'utf8')) as Report;

const current = read('tokens-0.1.5.json'); // baseline 0.1.3 (80979ea), candidato 0.1.5
const previous = read('tokens.json'); // baseline 0.1.2 (bfca7de)

// Paleta validada con el validador de dataviz (azul y aqua, ambos modos).
const THEMES: Record<Theme, Record<'text' | 'muted' | 'grid' | 's1' | 's2', string>> = {
  light: { text: '#1f2328', muted: '#59636e', grid: '#d1d9e0', s1: '#257de0', s2: '#00b894' },
  dark: { text: '#e6edf3', muted: '#9198a1', grid: '#3d444d', s1: '#338ced', s2: '#00a888' },
};

const W = 720;
const LABEL_W = 190;
const BAR_H = 14;
const GAP = 2;
const ROW_GAP = 14;
const FONT = 'font-family="-apple-system,BlinkMacSystemFont,\'Segoe UI\',Helvetica,Arial,sans-serif"';

const esc = (s: string): string =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
const fmt = (n: number): string =>
  Math.round(n).toLocaleString('es-ES', { useGrouping: 'always' }).replace(/\./g, '\u202f');

/** Barra horizontal con el extremo de datos redondeado (4 px) y anclada a la línea base. */
function bar(x: number, y: number, w: number, h: number, fill: string): string {
  const r = Math.min(4, w / 2, h / 2);
  return `<path d="M${x} ${y}h${w - r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 -${r} ${r}h-${w - r}z" fill="${fill}"/>`;
}

function niceMax(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v));
  return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((m) => m * p).find((m) => m >= v) ?? v;
}

/**
 * Gráfica de barras horizontales agrupadas.
 * rows: [{ label, values: [n, n?] }]; series: nombres de la leyenda (1 o 2).
 */
function chart({ title, subtitle, unit, rows, series }: Spec, theme: Theme): string {
  const t = THEMES[theme];
  const colors = [t.s1, t.s2];
  const plotX = LABEL_W;
  const plotW = W - LABEL_W - 70;
  const max = niceMax(Math.max(...rows.flatMap((r) => r.values)));
  const scale = (v: number): number => (v / max) * plotW;
  const groupH = series.length * BAR_H + (series.length - 1) * GAP;
  const legendH = series.length > 1 ? 26 : 0;
  const top = 58 + legendH;
  const plotH = rows.length * groupH + (rows.length - 1) * ROW_GAP;
  const H = top + plotH + 34;
  const parts: string[] = [];

  parts.push(`<text x="0" y="20" font-size="16" font-weight="600" fill="${t.text}">${esc(title)}</text>`);
  parts.push(`<text x="0" y="40" font-size="12" fill="${t.muted}">${esc(subtitle)}</text>`);

  if (series.length > 1) {
    let lx = 2;
    series.forEach((name, i) => {
      parts.push(`<rect x="${lx}" y="${52}" width="12" height="12" rx="2" fill="${colors[i]}"/>`);
      parts.push(`<text x="${lx + 18}" y="${62}" font-size="12" fill="${t.text}">${esc(name)}</text>`);
      lx += 18 + name.length * 7 + 24;
    });
  }

  // Rejilla recesiva y eje.
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i;
    const x = plotX + scale(v);
    parts.push(
      `<line x1="${x}" y1="${top - 6}" x2="${x}" y2="${top + plotH + 4}" stroke="${t.grid}" stroke-width="1"/>`,
    );
    parts.push(
      `<text x="${x}" y="${top + plotH + 20}" font-size="11" text-anchor="middle" fill="${t.muted}">${fmt(v)}${i === 4 ? ` ${esc(unit)}` : ''}</text>`,
    );
  }

  rows.forEach((row, r) => {
    const y0 = top + r * (groupH + ROW_GAP);
    parts.push(
      `<text x="${plotX - 10}" y="${y0 + groupH / 2 + 4}" font-size="12" text-anchor="end" fill="${t.text}">${esc(row.label)}</text>`,
    );
    row.values.forEach((v, s) => {
      const y = y0 + s * (BAR_H + GAP);
      const w = Math.max(scale(v), 2);
      parts.push(bar(plotX, y, w, BAR_H, colors[s] ?? t.s1));
      parts.push(`<text x="${plotX + w + 6}" y="${y + BAR_H - 3}" font-size="11" fill="${t.text}">${fmt(v)}</text>`);
    });
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(title)}" ${FONT}>
<title>${esc(title)}</title>
${parts.join('\n')}
</svg>
`;
}

/** Valor de un informe; falla si el benchmark no lo midió. */
function get(record: Record<string, number>, key: string): number {
  const value = record[key];
  if (value === undefined) throw new Error(`bench-charts: falta ${key} en el informe`);
  return value;
}

const c = current.results.candidato;
const lb = current.latency.baseline;
const lc = current.latency.candidato;

const charts: Record<string, Spec> = {
  'tokens-context': {
    title: 'Context Pack: primera petición y repetida con task_id',
    subtitle: 'Foker 0.1.5 sobre el repo Foker · tokens estimados (bytes-lf/3.2) · menos es mejor',
    unit: 'tokens',
    series: ['Primer pack', 'Repetido con task_id'],
    rows: [
      { label: 'Exploración inicial', values: [get(c, 'mcp_exploracion_content'), get(c, 'mcp_exploracion_repeat')] },
      { label: 'Edición de 1 archivo', values: [get(c, 'mcp_focal_content'), get(c, 'mcp_focal_repeat')] },
      { label: 'Cambio cross-módulo', values: [get(c, 'mcp_cross_content'), get(c, 'mcp_cross_repeat')] },
    ],
  },
  'tokens-tools-list': {
    title: 'Catálogo MCP (tools/list) por versión',
    subtitle: 'Tokens estimados que recibe el anfitrión en cada turno · menos es mejor',
    unit: 'tokens',
    series: ['tools/list'],
    rows: [
      { label: '0.1.2', values: [get(previous.results.baseline, 'tools_list')] },
      { label: '0.1.3', values: [get(current.results.baseline, 'tools_list')] },
      { label: '0.1.5', values: [get(c, 'tools_list')] },
    ],
  },
  latency: {
    title: 'Latencia p50: 0.1.3 frente a 0.1.5',
    subtitle: 'Procesos reales, 7 repeticiones, Linux x64 · menos es mejor',
    unit: 'ms',
    series: ['0.1.3', '0.1.5'],
    rows: [
      { label: 'foker --version', values: [get(lb, 'cli_version_p50'), get(lc, 'cli_version_p50')] },
      { label: 'foker map', values: [get(lb, 'cli_map_warm_p50'), get(lc, 'cli_map_warm_p50')] },
      {
        label: 'foker context (exploración)',
        values: [get(lb, 'cli_context_exploracion_p50'), get(lc, 'cli_context_exploracion_p50')],
      },
      { label: 'foker context (focal)', values: [get(lb, 'cli_context_focal_p50'), get(lc, 'cli_context_focal_p50')] },
      { label: 'MCP context en frío', values: [get(lb, 'mcp_context_cold_p50'), get(lc, 'mcp_context_cold_p50')] },
      { label: 'MCP context en caliente', values: [get(lb, 'mcp_context_warm_p50'), get(lc, 'mcp_context_warm_p50')] },
    ],
  },
};

mkdirSync(out, { recursive: true });
for (const [name, spec] of Object.entries(charts)) {
  for (const theme of ['light', 'dark'] as const) {
    writeFileSync(join(out, `${name}-${theme}.svg`), chart(spec, theme));
  }
}
console.log(`bench-charts: ${Object.keys(charts).length * 2} SVG en docs/benchmarks/charts/`);
