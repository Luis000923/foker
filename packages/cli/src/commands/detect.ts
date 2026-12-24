import { type ArchitectureId, type TechnologyProfile, technologyProfile, type UnknownItem } from '@foker/autofoker';
import { type Command, flag } from '../types.js';
import { applyUiLanguage } from './ui-language.js';

const TEXT = {
  es: {
    architecture: 'Arquitectura',
    languages: 'Lenguajes',
    technologies: 'Tecnologías',
    managers: 'Gestores',
    entries: 'Entrada',
    routes: 'Rutas',
    commands: 'Comandos',
    legacy: 'Código heredado',
    unknown: 'Sin determinar',
    skipped: 'Archivos sensibles sin abrir',
    limits: 'Límites',
    level: 'nivel',
    files: (n: number) => (n === 1 ? '1 archivo' : `${n} archivos`),
    status: { detected: 'detectado', inferred: 'inferido', unknown: 'desconocido' },
    confidence: { high: 'alta', medium: 'media', low: 'baja' },
    trust: 'confianza',
    saved: 'Perfil guardado en .foker/autofoker/technology.json',
    unsaved: 'Perfil sin guardar: el proyecto no tiene Foker inicializado',
    cached: 'Perfil guardado y vigente (--refresh lo recalcula)',
  },
  en: {
    architecture: 'Architecture',
    languages: 'Languages',
    technologies: 'Technologies',
    managers: 'Managers',
    entries: 'Entry points',
    routes: 'Routes',
    commands: 'Commands',
    legacy: 'Legacy code',
    unknown: 'Not determined',
    skipped: 'Sensitive files not opened',
    limits: 'Limits',
    level: 'level',
    files: (n: number) => (n === 1 ? '1 file' : `${n} files`),
    status: { detected: 'detected', inferred: 'inferred', unknown: 'unknown' },
    confidence: { high: 'high', medium: 'medium', low: 'low' },
    trust: 'confidence',
    saved: 'Profile stored in .foker/autofoker/technology.json',
    unsaved: 'Profile not stored: Foker is not initialised in this project',
    cached: 'Stored profile, still current (--refresh recomputes it)',
  },
} as const;

type Words = Record<ArchitectureId, (parts: string[]) => string>;
const ARCHITECTURE: { es: Words; en: Words } = {
  es: {
    cms: ([a]) => `Sitio ${a}`,
    'cms-extension': ([a, b]) => `${b === 'theme' ? 'Tema' : 'Plugin'} de ${a}`,
    fullstack: ([a]) => `Aplicación ${a}`,
    'separate-front-back': ([a, b]) => `Servidor ${a} con interfaz ${b}`,
    'server-framework': ([a]) => `Aplicación ${a}`,
    'client-application': ([a]) => `Aplicación de cliente ${a}`,
    mobile: () => 'Aplicación móvil',
    'page-scripts': ([a]) => `Páginas ${a} sin framework`,
    'static-site': () => 'Sitio estático',
    program: (parts) => `Programa o biblioteca en ${parts.join(' y ')}`,
    unknown: () => 'Desconocida',
  },
  en: {
    cms: ([a]) => `${a} site`,
    'cms-extension': ([a, b]) => `${a} ${b}`,
    fullstack: ([a]) => `${a} application`,
    'separate-front-back': ([a, b]) => `${a} back end with ${b}`,
    'server-framework': ([a]) => `${a} application`,
    'client-application': ([a]) => `${a} client application`,
    mobile: () => 'Mobile application',
    'page-scripts': ([a]) => `${a} pages without a framework`,
    'static-site': () => 'Static site',
    program: (parts) => `Program or library in ${parts.join(' and ')}`,
    unknown: () => 'Unknown',
  },
};
const UNKNOWN: Record<'es' | 'en', Record<UnknownItem['id'], (item: UnknownItem) => string>> = {
  es: {
    'language-version': (i) => `Versión de ${i.subject}: ningún archivo la declara`,
    language: (i) =>
      `Extensión ${i.subject} (${TEXT.es.files(i.files ?? 0)}): lenguaje desconocido, solo se indexa su texto`,
    tests: () => 'Pruebas: no se encontró ninguna orden',
    database: () => 'Motor de base de datos: hay SQL, pero nada indica cuál lo ejecuta',
    environment: () => 'Valores del entorno: los archivos sensibles no se abren',
  },
  en: {
    'language-version': (i) => `Version of ${i.subject}: no file declares it`,
    language: (i) =>
      `Extension ${i.subject} (${TEXT.en.files(i.files ?? 0)}): unknown language, only its text is indexed`,
    tests: () => 'Tests: no command was found',
    database: () => 'Database engine: there is SQL, but nothing shows which one runs it',
    environment: () => 'Environment values: sensitive files are not opened',
  },
};

export const describeArchitecture = (a: TechnologyProfile['architecture'], language: 'es' | 'en'): string =>
  ARCHITECTURE[language][a.id](a.parts);

/** Names come from the project: control characters never reach the terminal. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed.
const clean = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '?');

export function renderProfile(profile: TechnologyProfile, language: 'es' | 'en'): string {
  const t = TEXT[language];
  const lines: string[] = [];
  const list = (title: string, items: string[]): void => {
    if (items.length) lines.push(`${title}:`, ...items.map((item) => `  ${clean(item)}`));
  };
  const a = profile.architecture;
  lines.push(
    `${t.architecture}: ${clean(describeArchitecture(a, language))} (${t.status[a.status]}, ${t.trust} ${t.confidence[a.confidence]})`,
  );
  list(
    t.languages,
    profile.languages.map((l) => {
      const version = l.version.value ? ` ${l.version.value} (${t.status[l.version.status]})` : '';
      return `${l.name}${version} · ${t.files(l.files)} · ${t.level} ${l.level}`;
    }),
  );
  list(
    t.technologies,
    profile.technologies.map(
      (f) =>
        `${f.name}${f.version ? ` ${f.version}` : ''} · ${t.status[f.status]}, ${t.trust} ${t.confidence[f.confidence]} · ${f.evidence[0] ?? ''}`,
    ),
  );
  if (profile.package_managers.length) lines.push(`${t.managers}: ${profile.package_managers.join(', ')}`);
  if (profile.entry_points.length) lines.push(`${t.entries}: ${clean(profile.entry_points.slice(0, 5).join(', '))}`);
  if (profile.routes.total) {
    const shown = profile.routes.items.slice(0, 8).map((r) => `${r.method} ${r.path} · ${r.source}`);
    if (profile.routes.total > shown.length) shown.push(`+${profile.routes.total - shown.length}`);
    list(`${t.routes} (${profile.routes.total})`, shown);
  }
  list(
    t.commands,
    profile.commands.map(
      (c) => `${c.purpose}: ${c.run.join(' ')}${c.cwd === '.' ? '' : ` (${c.cwd})`} · ${t.status[c.status]}`,
    ),
  );
  list(
    t.legacy,
    profile.legacy.map((l) => `${l.message[language]} · ${t.files(l.files)} · ${l.evidence[0] ?? ''}`),
  );
  list(
    t.unknown,
    profile.unknown.map((i) => UNKNOWN[language][i.id](i)),
  );
  if (profile.sensitive_skipped.length) lines.push(`${t.skipped}: ${profile.sensitive_skipped.length}`);
  list(t.limits, profile.limits);
  return `${lines.join('\n')}\n`;
}

export const detectCommand: Command = {
  name: 'detect',
  description: 'Detecta lenguajes, tecnologías, rutas y comandos del proyecto sin ejecutarlo ni modificarlo',
  maxArgs: 0,
  flags: [
    flag('refresh', 'boolean', 'Recalcula aunque el perfil guardado siga vigente'),
    flag('no-save', 'boolean', 'No guarda el perfil en .foker'),
  ],
  async run(ctx) {
    const language = await applyUiLanguage(ctx.cwd);
    const { profile, cached, saved } = await technologyProfile(ctx.cwd, {
      refresh: Boolean(ctx.flags['refresh']),
      save: !ctx.flags['no-save'],
      env: ctx.env,
    });
    const t = TEXT[language];
    const note = cached ? t.cached : saved ? t.saved : ctx.flags['no-save'] ? '' : t.unsaved;
    return {
      data: { ...profile, cached, saved },
      warnings: [],
      human: `${renderProfile(profile, language)}${note ? `${note}\n` : ''}`,
      exitCode: 0,
    };
  },
};
