#!/usr/bin/env node
// Documentation gate: relative links and heading anchors of every tracked Markdown file resolve, and no tracked
// document or benchmark result names the home directory of a person. No network: external links are not checked.
//
//   node scripts/check-docs.mjs
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Home directories that stand for anyone: documentation examples, CI runners, and a hidden folder (`/github/home/.x`). */
const ANYONE =
  /^(?:runner|runneradmin|user|users|usuario|you|me|name|dev|foker-[a-z]+|x|u|\..*|<.*|\$.*|%.*|\{.*|\*.*)$/i;
const HOME = /(?:\/(?:home|Users)\/|[A-Za-z]:\\+[Uu]sers\\+)([^\s/\\"'`)\]]+)/g;

/** Name of a person's home directory in `line`, if there is one. @param {string} line */
export function personalPath(line) {
  for (const match of line.matchAll(HOME)) if (!ANYONE.test(match[1] ?? '')) return true;
  return false;
}

/** GitHub anchor of a heading (HTML inside headings is not supported). @param {string} heading */
export const slug = (heading) =>
  heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');

/** Lines outside fenced code, with inline code removed. @param {string} text @returns {[string, number][]} */
function prose(text) {
  let fence = '';
  /** @type {[string, number][]} */
  const out = [];
  text.split('\n').forEach((line, i) => {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) fence = fence ? '' : mark;
    else if (!fence) out.push([line, i + 1]);
  });
  return out;
}

/** @param {string} text */
export function anchors(text) {
  const found = new Set();
  const seen = new Map();
  for (const [line] of prose(text)) {
    const heading = /^#{1,6}\s+(.*?)\s*#*$/.exec(line)?.[1];
    if (heading !== undefined) {
      const base = slug(heading);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      found.add(n ? `${base}-${n}` : base);
    }
    for (const match of line.matchAll(/(?:id|name)="([^"]+)"/g)) found.add(match[1]);
  }
  return found;
}

/**
 * Broken relative links of one document.
 * @param {string} file @param {string} text
 * @param {(path: string) => string | null | undefined} read text of a Markdown file, null for another existing path,
 *   undefined when it does not exist
 */
export function brokenLinks(file, text, read) {
  /** @type {{ line: number, link: string, why: string }[]} */
  const out = [];
  for (const [raw, line] of prose(text)) {
    const plain = raw.replace(/`[^`]*`/g, '');
    // Destinations may hold one level of parentheses; `[^1]:` is a footnote, not a link definition.
    const markdown = plain.matchAll(
      /\]\(\s*<?((?:[^()\s>]|\([^()\s]*\))+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)|^\s*\[(?!\^)[^\]]+\]:\s*<?([^\s>]+)/g,
    );
    const html = plain.matchAll(/<(?:a|img)\s[^>]*?(?:href|src)="([^"]+)"/g);
    for (const m of [...markdown, ...html]) {
      let link = m[1] ?? m[2] ?? '';
      if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(link)) continue;
      try {
        link = decodeURIComponent(link);
      } catch {
        out.push({ line, link, why: 'badly encoded link' });
        continue;
      }
      const [path = '', anchor] = link.split('#');
      const target = path ? posix.join(path.startsWith('/') ? '.' : posix.dirname(file), path) : file;
      const body = path ? read(target) : text;
      if (body === undefined) out.push({ line, link, why: 'missing file' });
      else if (anchor && body !== null && !anchors(body).has(anchor.toLowerCase()))
        out.push({ line, link, why: 'missing heading' });
    }
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  // CI containers check the repository out as another user; the exception covers this one read of our own folder.
  const tracked = execFileSync('git', ['-c', `safe.directory=${root}`, 'ls-files', '-z'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  })
    .split('\0')
    .filter(Boolean);
  // Tracked files only: a link to an ignored file works on one computer and nowhere else.
  const files = new Set(tracked);
  const folders = new Set(['.']);
  for (const file of tracked)
    for (let dir = posix.dirname(file); !folders.has(dir); dir = posix.dirname(dir)) folders.add(dir);
  /** Undefined for a tracked file deleted in the working tree. @param {string} file */
  const content = (file) => {
    try {
      return readFileSync(resolve(root, file), 'utf8');
    } catch {
      return undefined;
    }
  };
  /** @param {string} path */
  const read = (path) => {
    const clean = path.replace(/\/+$/, '') || '.';
    if (folders.has(clean)) return null;
    if (!files.has(clean)) return undefined;
    return clean.endsWith('.md') ? content(clean) : null;
  };
  let bad = 0;
  for (const file of tracked) {
    const document = file.endsWith('.md');
    if (!document && !/^(?:docs|bench)\/.*\.(?:json|csv|ya?ml)$/.test(file)) continue;
    const text = content(file);
    if (text === undefined) continue;
    text.split('\n').forEach((line, i) => {
      if (!personalPath(line)) return;
      bad++;
      console.error(`${file}:${i + 1} names the home directory of a person`);
    });
    if (!document) continue;
    for (const { line, link, why } of brokenLinks(file, text, read)) {
      bad++;
      console.error(`${file}:${line} ${why}: ${link}`);
    }
  }
  console.log(bad ? `docs: ${bad} problem(s)` : 'docs: OK');
  process.exitCode = bad ? 1 : 0;
}
