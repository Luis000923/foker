import { FokerError } from '@foker/engine';
import { type TechnologyProfile, technologyIds } from '../technology/index.js';

/**
 * What a person asks to migrate, from flags or from plain words, without a model. The rule that matters: a technology
 * the person named is used or refused with a reason. It is never replaced by another.
 */

export const LAYERS = [
  'language',
  'backend',
  'frontend',
  'database',
  'style',
  'auth',
  'package_manager',
  'infrastructure',
  'deployment',
  'architecture',
] as const;
export type Layer = (typeof LAYERS)[number];

export interface Destination {
  id: string;
  name: string;
  layers: readonly Layer[];
  /** Language it is written in, when choosing it decides the language of that layer. */
  language?: string;
  /** Names in a request, besides its own. */
  aliases?: readonly string[];
}

const d = (
  id: string,
  name: string,
  layers: readonly Layer[],
  language?: string,
  ...aliases: string[]
): Destination => ({
  id,
  name,
  layers,
  ...(language ? { language } : {}),
  ...(aliases.length ? { aliases } : {}),
});

/** The ids are those of the technology profile, so an origin and a destination are compared directly. */
export const DESTINATIONS: readonly Destination[] = [
  d('php', 'PHP', ['language'], 'php'),
  d('typescript', 'TypeScript', ['language'], 'typescript', 'ts'),
  d('javascript', 'JavaScript', ['language'], 'javascript', 'js'),
  d('python', 'Python', ['language'], 'python'),
  d('java', 'Java', ['language'], 'java'),
  d('csharp', 'C#', ['language'], 'csharp', 'c#', '.net', 'dotnet'),
  d('go', 'Go', ['language'], 'go', 'golang'),
  d('ruby', 'Ruby', ['language'], 'ruby'),
  d('rust', 'Rust', ['language'], 'rust'),
  d('kotlin', 'Kotlin', ['language'], 'kotlin'),
  d('html', 'HTML', ['language'], 'html'),
  d('laravel', 'Laravel', ['backend'], 'php'),
  d('symfony', 'Symfony', ['backend'], 'php'),
  d('codeigniter', 'CodeIgniter', ['backend'], 'php'),
  d('wordpress', 'WordPress', ['backend', 'frontend'], 'php', 'wp'),
  d('drupal', 'Drupal', ['backend', 'frontend'], 'php'),
  d('express', 'Express', ['backend'], 'javascript', 'express.js', 'expressjs'),
  d('fastify', 'Fastify', ['backend'], 'javascript'),
  d('nestjs', 'NestJS', ['backend'], 'typescript', 'nest', 'nest.js'),
  d('django', 'Django', ['backend'], 'python'),
  d('flask', 'Flask', ['backend'], 'python'),
  d('fastapi', 'FastAPI', ['backend'], 'python', 'fast api'),
  d('spring', 'Spring', ['backend'], 'java', 'spring boot', 'springboot'),
  d('aspnet', 'ASP.NET', ['backend'], 'csharp', 'asp.net core', 'aspnet'),
  d('rails', 'Ruby on Rails', ['backend'], 'ruby', 'rails'),
  d('gin', 'Gin', ['backend'], 'go'),
  d('axum', 'axum', ['backend'], 'rust'),
  d('nextjs', 'Next.js', ['frontend', 'backend'], 'typescript', 'next', 'nextjs'),
  d('nuxt', 'Nuxt', ['frontend', 'backend'], 'typescript', 'nuxt.js'),
  d('astro', 'Astro', ['frontend'], 'typescript'),
  d('react', 'React', ['frontend'], 'javascript', 'react.js', 'reactjs'),
  d('react-native', 'React Native', ['frontend'], 'javascript', 'reactnative'),
  d('flutter', 'Flutter', ['frontend'], 'dart'),
  d('vue', 'Vue', ['frontend'], 'javascript', 'vue.js', 'vuejs'),
  d('angular', 'Angular', ['frontend'], 'typescript'),
  d('svelte', 'Svelte', ['frontend'], 'javascript', 'sveltekit'),
  d('jquery', 'jQuery', ['frontend'], 'javascript'),
  d('mysql', 'MySQL / MariaDB', ['database'], undefined, 'mysql', 'mariadb'),
  d('postgresql', 'PostgreSQL', ['database'], undefined, 'postgres', 'pgsql'),
  d('sqlite', 'SQLite', ['database']),
  d('sqlserver', 'SQL Server', ['database'], undefined, 'mssql'),
  d('mongodb', 'MongoDB', ['database'], undefined, 'mongo'),
  d('tailwind', 'Tailwind CSS', ['style'], undefined, 'tailwind'),
  d('bootstrap', 'Bootstrap', ['style']),
  d('jwt', 'JWT', ['auth']),
  d('sanctum', 'Laravel Sanctum', ['auth'], undefined, 'sanctum'),
  d('npm', 'npm', ['package_manager']),
  d('pnpm', 'pnpm', ['package_manager']),
  d('composer', 'Composer', ['package_manager']),
  d('nginx', 'Nginx', ['infrastructure']),
  d('apache', 'Apache', ['infrastructure']),
  d('docker', 'Docker', ['infrastructure', 'deployment']),
  d('vercel', 'Vercel', ['deployment']),
  d('monorepo', 'Monorepo', ['architecture']),
  d('microservices', 'Microservices', ['architecture'], undefined, 'microservicios'),
];

const BY_NAME = new Map(
  DESTINATIONS.flatMap((t) => [t.id, t.name.toLowerCase(), ...(t.aliases ?? [])].map((n) => [n, t] as const)),
);
export const destination = (name: string): Destination | undefined => BY_NAME.get(name.trim().toLowerCase());

export interface Choice {
  id: string;
  name: string;
  version: string | null;
  /** `requested`: the person named it. `kept`: it is already in the project. `implied`: a requested one needs it. */
  source: 'requested' | 'kept' | 'implied';
}

export interface MigrationRequest {
  text: string | null;
  from: { id: string; name: string; version: string | null }[];
  to: Partial<Record<Layer, Choice>>;
  /** Named by the person as something to leave as it is. */
  keep: string[];
}

interface Mention {
  target: Destination;
  version: string | null;
  start: number;
  end: number;
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NAMES = [...BY_NAME.keys()].sort((a, b) => b.length - a.length);
const MENTION = new RegExp(
  `(?<![\\p{L}\\p{N}_.#-])(${NAMES.map(literal).join('|')})(?:\\s+v?(\\d+(?:\\.\\d+){0,2}))?(?![\\p{L}\\p{N}_#])`,
  'giu',
);
/** Short names that are also words: `go` in "go to Laravel", `next` in "next month". */
const WORDS = /^(go|next|nest|ts|js|wp|express|spring|gin)$/;

function mentions(text: string): Mention[] {
  const found: Mention[] = [];
  for (const match of text.matchAll(MENTION)) {
    const name = match[1] ?? '';
    const lower = name.toLowerCase();
    if (WORDS.test(lower) && name === lower && !match[2]) {
      const before = text.slice(0, match.index);
      if (!/(→|->|=>|,|\+|\by|\band|\ba|\bto|\bde|\bfrom|\ben|\bcon|\bwith|^)\s*$/iu.test(before)) continue;
      if (lower === 'go' && /^\s+(to|a)\b/i.test(text.slice(match.index + name.length))) continue;
    }
    const target = BY_NAME.get(lower);
    if (target)
      found.push({ target, version: match[2] ?? null, start: match.index, end: match.index + match[0].length });
  }
  return found;
}

const TOWARDS = /(→|->|=>|(?<![\p{L}\p{N}])(?:a|al|to|into|hacia|por|using|usando|con|with|en)(?![\p{L}\p{N}]))/iu;
/** Right before a name: "a Vue y Django con PostgreSQL" has only destinations. */
const DIRECTLY_TOWARDS = /(?:→|->|=>|(?<![\p{L}\p{N}])(?:a|al|to|into|hacia))\s*$/iu;
/** "a CobolWeb", "to Foo.js": a word that is written as a name. */
const NAMED_DESTINATION = /(?:→|->|=>|(?<![\p{L}\p{N}])(?:a|al|to|into|hacia))\s+(\p{Lu}[\p{L}\p{N}.+#-]*)/gu;
const KEEPING =
  /(?<![\p{L}])(conservando|conserva|conservar|manteniendo|mant[eé]n|mantener|sin (?:cambiar|tocar)|keeping|keep|without (?:changing|touching)|preserv\w+)(?![\p{L}])/iu;
const FROM_ONLY = /(?<![\p{L}])(de|desde|from|este|esta|my|mi|this)\s*(?:[\p{L}]+\s+){0,3}$/iu;

/** Reads "PHP 5.6 → 8.4", "migra mis páginas jQuery a React conservando el backend PHP", "WordPress to Next.js". */
export function parseMigrationText(text: string): MigrationRequest {
  if (text.length > 4000) throw new FokerError('FKR-INP-001', 'La petición de migración supera 4000 caracteres');
  const keepAt = KEEPING.exec(text)?.index ?? text.length;
  const all = mentions(text);
  const keep = all.filter((m) => m.start > keepAt).map((m) => m.target.id);
  const active = all.filter((m) => m.start < keepAt);
  // A name that Foker does not know, where a destination goes, is never skipped in favour of the next one.
  for (const m of text.slice(0, keepAt).matchAll(NAMED_DESTINATION)) {
    const start = m.index + m[0].length - (m[1] ?? '').length;
    if (!all.some((x) => start >= x.start && start < x.end)) throw unknownTechnology(m[1] ?? '', 'to');
  }
  let split = active.length;
  const only = active[0];
  if (active.length === 1 && only) {
    const before = text.slice(0, only.start);
    // One name: a destination unless the words say that it is the origin.
    split = FROM_ONLY.test(before) && !TOWARDS.test(before.slice(-8)) ? 1 : 0;
  } else if (only && DIRECTLY_TOWARDS.test(text.slice(0, only.start))) {
    split = 0;
  } else {
    for (let i = 1; i < active.length; i++) {
      const between = text.slice(active[i - 1]?.end, active[i]?.start);
      if (TOWARDS.test(between)) {
        split = i;
        break;
      }
    }
  }
  const from = active.slice(0, split);
  const to = active.slice(split);
  const request: MigrationRequest = {
    text,
    from: from.map((m) => ({ id: m.target.id, name: m.target.name, version: m.version })),
    to: {},
    keep,
  };
  // "PHP 5.6 to 8.4": a bare version after the arrow is about the same technology.
  const last = from.at(-1);
  if (!to.length && last) {
    const rest = text.slice(last.end, keepAt);
    const version = new RegExp(`${TOWARDS.source}\\s*v?(\\d+(?:\\.\\d+){0,2})`, 'iu').exec(rest)?.[2];
    if (version) assign(request, last.target, version);
  }
  for (const m of to) assign(request, m.target, m.version);
  return request;
}

/** Puts a destination in its free layer; two different ones for the same layer are a contradiction to solve. */
function assign(request: MigrationRequest, target: Destination, version: string | null, layer?: Layer): void {
  const slots = layer ? [layer] : target.layers;
  const first = slots[0];
  if (!first) return;
  const choice: Choice = { id: target.id, name: target.name, version, source: 'requested' };
  if (!layer && target.layers.length > 1 && target.layers.includes('frontend') && target.layers.includes('backend')) {
    // A full stack framework takes what nobody else was asked for.
    const free = target.layers.filter((l) => !request.to[l] || request.to[l]?.id === target.id);
    if (!free.length) throw conflict(first, request.to[first]?.name ?? '', target.name);
    for (const l of free) request.to[l] = choice;
    return;
  }
  const taken = request.to[first];
  if (taken && taken.id !== target.id) {
    const fullStack =
      destination(taken.id)?.layers.includes('backend') && destination(taken.id)?.layers.includes('frontend');
    if (!fullStack) throw conflict(first, taken.name, target.name);
  }
  request.to[first] = choice;
}

const conflict = (layer: string, a: string, b: string) =>
  new FokerError('FKR-INP-001', `Dos destinos para la misma capa (${layer}): ${a} y ${b}. Indica cuál con --${layer}`);

const LAYER_FLAGS: Record<string, Layer> = {
  language: 'language',
  frontend: 'frontend',
  backend: 'backend',
  db: 'database',
  style: 'style',
  auth: 'auth',
  'package-manager': 'package_manager',
  infra: 'infrastructure',
  deploy: 'deployment',
  architecture: 'architecture',
};
export const REQUEST_FLAGS = Object.keys(LAYER_FLAGS);

function unknownTechnology(value: string, flag: string): FokerError {
  return new FokerError(
    'FKR-INP-001',
    `Foker no conoce «${value.slice(0, 60)}» (--${flag}) y no lo sustituye por otra tecnología. Conocidas: ${DESTINATIONS.map((t) => t.id).join(', ')}`,
  );
}

const named = (value: string, flag: string): { target: Destination; version: string | null } => {
  // The version is the last word, or what follows the last "@": split by hand, so the time stays linear.
  const text = value.trim();
  const at = Math.max(text.lastIndexOf('@'), text.lastIndexOf(' '), text.lastIndexOf('\t'));
  const version = at > 0 ? /^v?(\d+(?:\.\d+){0,2})$/.exec(text.slice(at + 1))?.[1] : undefined;
  const target = destination((version ? text.slice(0, at) : text).trim());
  if (!target) throw unknownTechnology(value, flag);
  return { target, version: version ?? null };
};

/** `--from php --to laravel`, `--frontend react --backend nestjs --db mysql`. Flags win over the text. */
export function buildRequest(text: string | undefined, flags: Record<string, string | undefined>): MigrationRequest {
  const request: MigrationRequest = text ? parseMigrationText(text) : { text: null, from: [], to: {}, keep: [] };
  if (flags['from']) {
    request.from = flags['from'].split(',').map((v) => {
      const { target, version } = named(v, 'from');
      return { id: target.id, name: target.name, version };
    });
  }
  if (flags['to'])
    for (const value of flags['to'].split(',')) {
      const { target, version } = named(value, 'to');
      assign(request, target, version);
    }
  for (const [flag, layer] of Object.entries(LAYER_FLAGS)) {
    const value = flags[flag];
    if (!value) continue;
    const { target, version } = named(value, flag);
    if (!target.layers.includes(layer))
      throw new FokerError(
        'FKR-INP-001',
        `${target.name} no es una opción para --${flag} (${target.layers.join(', ')})`,
      );
    delete request.to[layer];
    assign(request, target, version, layer);
  }
  if (!Object.keys(request.to).length)
    throw new FokerError(
      'FKR-INP-001',
      'No se reconoce el destino de la migración. Nómbralo en la petición o con --to, --frontend, --backend o --db',
    );
  return request;
}

/** Fills what the person did not choose with what the project has, and what a chosen framework brings with it. */
export function resolveRequest(request: MigrationRequest, profile: TechnologyProfile): MigrationRequest {
  const present = technologyIds(profile);
  const to: MigrationRequest['to'] = { ...request.to };
  const languageOf = (id: string | undefined) => (id ? destination(id)?.language : undefined);
  const backendLanguage = languageOf(to.backend?.id);
  if (!to.language && backendLanguage) {
    const t = destination(backendLanguage);
    if (t) to.language = { id: t.id, name: t.name, version: null, source: 'implied' };
  }
  for (const layer of ['backend', 'frontend', 'database', 'style'] as const) {
    if (to[layer]) continue;
    const found = DESTINATIONS.find((t) => t.layers.includes(layer) && present.has(t.id));
    if (found)
      to[layer] = {
        id: found.id,
        name: found.name,
        version: profile.technologies.find((t) => t.id === found.id)?.version ?? null,
        source: 'kept',
      };
  }
  const from = request.from.length ? request.from : originOf(request, profile);
  return { ...request, from, to };
}

/** The origin when nobody named it: what the project uses in the layers that change. */
function originOf(request: MigrationRequest, profile: TechnologyProfile): MigrationRequest['from'] {
  const present = technologyIds(profile);
  const changed = (Object.keys(request.to) as Layer[]).filter((l) => request.to[l]?.source === 'requested');
  const found = DESTINATIONS.filter((t) => present.has(t.id) && t.layers.some((l) => changed.includes(l)));
  const main = profile.languages.find((l) => destination(l.id)?.layers.includes('language'));
  const list: { id: string; name: string }[] = found.length ? found : main ? [{ id: main.id, name: main.name }] : [];
  return list.map((t) => ({
    id: t.id,
    name: t.name,
    version:
      profile.technologies.find((x) => x.id === t.id)?.version ??
      profile.languages.find((x) => x.id === t.id)?.version.value ??
      null,
  }));
}
