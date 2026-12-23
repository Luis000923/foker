/** Synthetic images for tests and the benchmark: built in memory, no binary fixtures. */
import { crc32, deflateSync } from 'node:zlib';

export type Color = [number, number, number];
export type Rect = [x: number, y: number, width: number, height: number, color: Color];

/** An RGB PNG of the given size: `background` with `rects` painted in order. */
export function png(width: number, height: number, rects: Rect[] = [], background: Color = [255, 255, 255]): Buffer {
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  const paint = ([x, y, w, h, color]: Rect) => {
    const line = Buffer.from(Array.from({ length: w }, () => color).flat());
    for (let py = y; py < y + h; py++) line.copy(raw, py * row + 1 + x * 3);
  };
  paint([0, 0, width, height, background]);
  rects.forEach(paint);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export const BLUE: Color = [16, 64, 192];
export const GREY: Color = [224, 224, 224];
export const RED: Color = [200, 16, 32];

/** A page with a header, a card and a button inside it. */
export const page = (buttonX = 96): Buffer =>
  png(640, 480, [
    [0, 0, 640, 64, BLUE],
    [64, 128, 320, 256, GREY],
    [buttonX, 320, 128, 32, RED],
  ]);
