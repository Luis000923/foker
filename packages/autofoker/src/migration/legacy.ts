import { posix } from 'node:path';
import { readInside } from '../store.js';
import type { TaskInput } from '../tasks.js';
import { type LegacyFinding, languageOf, type TechnologyProfile, technologyProfile } from '../technology/index.js';
import { type Component, takeInventory } from './inventory.js';

/**
 * Work on old code without migrating it. The order is the point: understand, record what it does today, change one
 * thing, and prove that the rest did not move. Modernising is offered as findings, never as a task nobody asked for.
 */

export interface Relation {
  from: string;
  to: string;
  kind: 'include' | 'script' | 'form' | 'link';
}
export interface LegacyBrief {
  profile: TechnologyProfile;
  components: Component[];
  relations: Relation[];
  /** Files that many others need: a change there reaches the most. */
  shared: { path: string; used_by: number }[];
  findings: LegacyFinding[];
  has_tests: boolean;
  /** Components that no test of the project can be shown to cover. */
  untested: string[];
  tasks: TaskInput[];
  limits: string[];
}

const RELATIONS: readonly [Relation['kind'], RegExp][] = [
  [
    'include',
    /\b(?:include|require)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*|dirname\s*\(\s*__FILE__\s*\)\s*\.\s*)?['"]([^'"\n]+)['"]/g,
  ],
  ['script', /<script\b[^>]*\bsrc\s*=\s*["']([^"'?#]+)/gi],
  ['form', /<form\b[^>]*\baction\s*=\s*["']([^"'?#]+)/gi],
  ['link', /<a\b[^>]*\bhref\s*=\s*["']([^"'?#:]+\.(?:php|html?|aspx?|jsp))/gi],
];

export async function legacyBrief(root: string, request: string, env?: NodeJS.ProcessEnv): Promise<LegacyBrief> {
  const { profile } = await technologyProfile(root, env ? { env } : {});
  const inventory = await takeInventory(root, profile);
  const files = new Set(inventory.components.flatMap((c) => c.sources.map((s) => s.replace(/:\d+$/, ''))));
  const relations: Relation[] = [];
  for (const from of files) {
    if (!languageOf(from)) continue;
    const text = await readInside(root, from, 256 * 1024).catch(() => undefined);
    if (!text) continue;
    for (const [kind, pattern] of RELATIONS)
      for (const match of text.matchAll(pattern)) {
        const name = (match[1] ?? '').trim();
        if (!name || /^(https?:)?\/\//.test(name)) continue;
        // PHP looks next to the file and then in the folder of the page; `/x` is the public root.
        const near = posix.normalize(posix.join(posix.dirname(from), name.replace(/^\/+/, '')));
        const top = posix.normalize(name.replace(/^\/+/, ''));
        const to = [near, top].find((p) => files.has(p));
        if (to && to !== from && !relations.some((r) => r.from === from && r.to === to && r.kind === kind))
          relations.push({ from, to, kind });
      }
  }
  const uses = new Map<string, number>();
  for (const r of relations) if (r.kind !== 'link') uses.set(r.to, (uses.get(r.to) ?? 0) + 1);
  const shared = [...uses]
    .map(([path, used_by]) => ({ path, used_by }))
    .filter((x) => x.used_by > 1)
    .sort((a, b) => b.used_by - a.used_by || (a.path < b.path ? -1 : 1));
  const hasTests = !profile.unknown.some((u) => u.id === 'tests');
  const goal = request.trim().slice(0, 160);
  const record = `Record the current behaviour around: ${goal}`;
  return {
    profile,
    components: inventory.components,
    relations,
    shared: shared.slice(0, 20),
    findings: profile.legacy,
    has_tests: hasTests,
    untested: hasTests ? [] : inventory.components.filter((c) => c.kind !== 'assets').map((c) => c.id),
    tasks: goal
      ? [
          {
            title: record,
            agent: 'foker-qa',
            skills: ['legacy-maintenance', 'regression-testing'],
            acceptance: [
              'The tests describe what the code does today, defects included',
              'They pass before any change',
            ],
          },
          {
            title: goal,
            skills: ['legacy-maintenance'],
            deps: [record],
            acceptance: [
              'The recorded behaviour is unchanged except for what was asked',
              'The code still runs on the same version of its language; no dependency was updated for this',
            ],
          },
        ]
      : [],
    limits: inventory.limits,
  };
}
