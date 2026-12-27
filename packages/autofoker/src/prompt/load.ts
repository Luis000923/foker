import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ANSWERS_FILE,
  listSkills,
  loadConfig,
  openEngine,
  REQUIREMENTS_FILE,
  skillApplies,
  skillTechnologies,
  validSkillName,
} from '@foker/engine';
import type { ProjectMap } from '@foker/schemas';
import { parse } from 'yaml';
import { sanitizeText } from '../protect.js';
import { recognizeProject } from '../recognize.js';
import { backlogOf, isBalanced } from '../simplicity.js';
import { loadModels, PATHS, readInside, StateStore } from '../store.js';
import type { TaskInput } from '../tasks.js';
import { technologyIds, technologyProfile } from '../technology/index.js';
import { describeTasks, type PromptProject } from './index.js';
import type { SkillInfo } from './skills.js';

/** Bounded, read-only gathering of what the prompt engine knows about a project. Nothing is executed. */

const MAX_SKILL_BYTES = 64 * 1024;
const MAX_PROJECT_SKILLS = 200;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_MAP_FILES = 5000;

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Frontmatter of one SKILL.md, or null when it is missing or malformed. */
export function parseSkillInfo(name: string, markdown: string): SkillInfo | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return null;
  try {
    const front = object(parse(match[1] ?? '', { maxAliasCount: 0 }));
    const description = front['description'];
    if (typeof description !== 'string' || !description.trim()) return null;
    const category = object(front['metadata'])['foker-category'];
    return {
      name,
      description: sanitizeText(description, 1024),
      ...(typeof category === 'string' ? { category: sanitizeText(category, 64) } : {}),
    };
  } catch {
    return null;
  }
}

/** Every available skill (included and project). A skill that cannot be read safely is left out. */
export async function loadSkillInfos(root: string, technologies?: ReadonlySet<string>): Promise<SkillInfo[]> {
  const out: SkillInfo[] = [];
  let projectSkills = 0;
  for (const entry of await listSkills(root)) {
    // A directory name is project content: only well-formed skill names enter the brief.
    if (!validSkillName(entry.name)) continue;
    if (entry.source === 'project' && ++projectSkills > MAX_PROJECT_SKILLS) continue;
    try {
      // Included skills ship with Foker; project skills are read inside the root, bounded and without links.
      const [base, prefix] = entry.source === 'project' ? [root, `foker/skills/${entry.name}/`] : [entry.dir, ''];
      const markdown = await readInside(base, `${prefix}SKILL.md`, MAX_SKILL_BYTES);
      if (markdown === undefined) continue;
      if (entry.source !== 'project' && !skillApplies(skillTechnologies(markdown), technologies)) continue;
      const info = parseSkillInfo(entry.name, markdown);
      if (info) out.push({ ...info, source: entry.source === 'project' ? 'project' : 'included' });
    } catch {
      // Unsafe or oversized: ignored.
    }
  }
  return out;
}

async function optional(root: string, path: string): Promise<string> {
  try {
    return (await readInside(root, path, MAX_DOC_BYTES)) ?? '';
  } catch {
    return '';
  }
}

async function mapPaths(root: string): Promise<string[]> {
  try {
    await lstat(join(root, '.foker/project-map.json'));
    const engine = await openEngine(root, { readOnly: true });
    if (!engine.status().contentHash) return [];
    const map = JSON.parse(await engine.exportMapJson()) as ProjectMap;
    return map.files.slice(0, MAX_MAP_FILES).map((f) => f.id);
  } catch {
    return [];
  }
}

/** Without a backlog that can be read nobody knows what is new, so nothing is folded. */
async function balancedWith(root: string): Promise<Pick<PromptProject, 'balanced'>> {
  try {
    const store = new StateStore(root);
    return { balanced: { existing: backlogOf((await store.exists()) ? (await store.load()).items : []) } };
  } catch {
    return {};
  }
}

export async function loadPromptProject(root: string): Promise<PromptProject> {
  const config = await loadConfig(root).then(
    (loaded) => loaded.config,
    () => null,
  );
  // A PHP project is not offered the skills of React or TypeScript.
  const technologies = await technologyProfile(root, { save: false }).then(
    (found) => technologyIds(found.profile),
    () => undefined,
  );
  const [models, recognition, skills, paths, ...documents] = await Promise.all([
    loadModels(root).catch(() => null),
    recognizeProject(root, { cache: false }).catch(() => null),
    loadSkillInfos(root, technologies).catch(() => []),
    mapPaths(root),
    optional(root, REQUIREMENTS_FILE),
    optional(root, ANSWERS_FILE),
    optional(root, PATHS.project),
  ]);
  return {
    recognition,
    skills,
    paths,
    requirements: documents.join('\n'),
    checks: Object.keys(config?.validation?.checks ?? {}),
    ...(isBalanced(models) ? await balancedWith(root) : {}),
  };
}

/**
 * Adds skills and verifiable criteria to listed tasks. Titles, order and ids do not change, and whatever the
 * person wrote (skills, acceptance criteria) wins over the engine.
 */
export function enrichTaskInputs(inputs: TaskInput[], project: PromptProject, language: 'es' | 'en'): TaskInput[] {
  const found = describeTasks(
    inputs.map((i) => i.title),
    project,
    language,
  );
  return inputs.map((input, i) => {
    const extra = found[i];
    if (!extra) return input;
    const criteria = extra.criteria.filter((c) => c.source !== 'requested').map((c) => c.text);
    return {
      ...input,
      ...(input.skills === undefined ? { skills: extra.skills } : {}),
      ...(input.acceptance === undefined && criteria.length ? { tests: criteria } : {}),
    };
  });
}

/**
 * Skills written in a task file are kept when they exist. Invalid or unknown names are dropped and reported,
 * never fatal: earlier versions ignored the field. `known` is null when the skills could not be listed.
 */
export function vetTaskSkills(
  inputs: TaskInput[],
  known: readonly string[] | null,
): { inputs: TaskInput[]; dropped: string[] } {
  const dropped: string[] = [];
  const names = known ? new Set(known) : null;
  const vetted = inputs.map((input) => {
    if (input.skills === undefined) return input;
    const kept: string[] = [];
    for (const name of input.skills) {
      if (validSkillName(name) && (!names || names.has(name)) && kept.length < 8) kept.push(name);
      else dropped.push(sanitizeText(name.slice(0, 80), 80));
    }
    // Nothing usable left: the engine selects, as when the field is absent.
    const { skills: _listed, ...rest } = input;
    return kept.length || !input.skills.length ? { ...rest, skills: [...new Set(kept)] } : rest;
  });
  return { inputs: vetted, dropped: [...new Set(dropped)] };
}
