#!/usr/bin/env node
// Vision Engine benchmark (issue #25, ADR-060). No model is called: image token counts come from the published
// formula and are ESTIMATED, text token counts from Foker's estimator, times and accuracy are measured on
// synthetic images with known ground truth. Usage: pnpm build && pnpm bench:vision [--write]
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BLUE, type Color, GREY, png, RED, type Rect } from '../packages/engine/test/vision-images.ts';

// Loaded at run time: the type check runs before the packages are built.
const built = (name: string) => import(new URL(`../packages/${name}/dist/index.js`, import.meta.url).href);
const { estimateTokens }: typeof import('../packages/core/src/index.ts') = await built('core');
const { renderImage, scanImages, showImage }: typeof import('../packages/engine/src/index.ts') = await built('engine');

const USES = 10;
// https://platform.claude.com/docs/en/build-with-claude/vision#resolution-and-token-cost (read 2026-12-23):
// ceil(width/28) × ceil(height/28) visual tokens, after downscaling to the tier's long edge and token limits.
const TIERS = {
  standard: { edge: 1568, tokens: 1568, usdPerMillion: 1, model: 'Claude Haiku 4.5 input' },
  high: { edge: 2576, tokens: 4784, usdPerMillion: 4, model: 'Claude Opus 5.6 input' },
};

function imageTokens(width: number, height: number, tier: { edge: number; tokens: number }): number {
  const long = Math.max(width, height);
  for (let edge = Math.min(long, tier.edge); edge > 0; edge--) {
    const tokens = Math.ceil((width * edge) / long / 28 - 1e-9) * Math.ceil((height * edge) / long / 28 - 1e-9);
    if (tokens <= tier.tokens) return tokens;
  }
  return 0;
}

const DARK: Color = [32, 32, 40];
const scenes: { id: string; width: number; height: number; background: Color; blocks: Rect[] }[] = [
  {
    id: 'design/landing.png',
    width: 1280,
    height: 720,
    background: [255, 255, 255],
    blocks: [
      [0, 0, 1280, 64, BLUE],
      [64, 128, 640, 384, GREY],
      [96, 416, 160, 48, RED],
      [768, 128, 448, 512, DARK],
    ],
  },
  {
    id: 'shots/dashboard.png',
    width: 1920,
    height: 1080,
    background: GREY,
    blocks: [
      [0, 0, 240, 1080, DARK],
      [288, 48, 480, 240, [255, 255, 255]],
      [816, 48, 480, 240, [255, 255, 255]],
      [1344, 48, 480, 240, [255, 255, 255]],
      [288, 336, 1536, 696, BLUE],
    ],
  },
  {
    id: 'shots/mobile.png',
    width: 390,
    height: 844,
    background: [255, 255, 255],
    blocks: [
      [0, 0, 390, 96, BLUE],
      [24, 144, 342, 200, GREY],
      [24, 760, 342, 56, RED],
    ],
  },
];

const hex = (c: Color) => `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
const overlap = (a: number[], b: number[]) => {
  const [ax, ay, aw, ah] = a as [number, number, number, number];
  const [bx, by, bw, bh] = b as [number, number, number, number];
  const w = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const h = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  return (w * h) / (aw * ah + bw * bh - w * h);
};
const timed = async <T>(run: () => Promise<T>): Promise<[T, number]> => {
  const start = performance.now();
  const value = await run();
  return [value, Math.round((performance.now() - start) * 10) / 10];
};

const root = mkdtempSync(join(tmpdir(), 'foker-bench-vision-'));
try {
  for (const s of scenes) {
    mkdirSync(dirname(join(root, s.id)), { recursive: true });
    writeFileSync(join(root, s.id), png(s.width, s.height, s.blocks, s.background));
  }
  const [, coldMs] = await timed(() => scanImages(root, [], { ocr: false }));
  const [, warmMs] = await timed(() => scanImages(root, [], { ocr: false }));
  const images = [];
  for (const s of scenes) {
    const [view, showMs] = await timed(() => showImage(root, s.id, { ocr: false }));
    const text = estimateTokens(renderImage(view, { detail: 'standard' }));
    const analysis = view.record.analysis as NonNullable<typeof view.record.analysis>;
    const colors = new Set([s.background, ...s.blocks.map((b) => b[4])].map(hex));
    const found = analysis.palette.map((p) => p.hex);
    const boxes = analysis.blocks.map((b) => [b.x, b.y, b.width, b.height]);
    const tiers = Object.fromEntries(
      Object.entries(TIERS).map(([name, tier]) => {
        const image = imageTokens(s.width, s.height, tier);
        const without = USES * image;
        const withText = USES * text;
        return [
          name,
          {
            model: tier.model,
            image_tokens_per_use: image,
            without_tokens: without,
            with_text_only_tokens: withText,
            with_one_look_and_text_tokens: image + withText,
            without_usd: Number(((without * tier.usdPerMillion) / 1e6).toFixed(5)),
            with_text_only_usd: Number(((withText * tier.usdPerMillion) / 1e6).toFixed(5)),
          },
        ];
      }),
    );
    images.push({
      id: s.id,
      size: `${s.width}x${s.height}`,
      text_tokens_per_use: text,
      tiers,
      show_cached_ms: showMs,
      accuracy: {
        dimensions_exact: analysis.width === s.width && analysis.height === s.height,
        palette_colors_found: `${[...colors].filter((c) => found.includes(c)).length}/${colors.size}`,
        blocks_found: `${s.blocks.filter(([x, y, w, h]) => boxes.some((b) => overlap(b, [x, y, w, h]) >= 0.9)).length}/${s.blocks.length}`,
        extra_blocks: Math.max(0, analysis.blockCount - s.blocks.length),
      },
    });
  }
  const report = {
    issue: 25,
    uses_per_image: USES,
    token_counts: 'ESTIMATED (published image formula; Foker text estimator)',
    cost: 'ESTIMATED (input tokens × list price quoted on the vision page)',
    semantic_accuracy_with_models: 'NOT MEASURED',
    scan_ms: { cold: coldMs, warm: warmMs },
    images,
  };
  const output = `${JSON.stringify(report, null, 2)}\n`;
  process.stdout.write(output);
  if (process.argv.includes('--write'))
    writeFileSync(join(dirname(fileURLToPath(import.meta.url)), '../docs/benchmarks/vision.json'), output);
} finally {
  rmSync(root, { recursive: true, force: true });
}
