import type { Facet } from './facets.js';
import type { PromptAction } from './intent.js';
import type { TaskProfile } from './skills.js';
import { wordSet, words } from './text.js';

export type QualityDimension = 'security' | 'performance' | 'accessibility' | 'design' | 'scalability' | 'quality';

export interface QualityLine {
  dimension: QualityDimension;
  /** Constraint on the requested work, never new scope. */
  text: string;
  reason: string;
}

export interface Criterion {
  id: string;
  text: string;
  source: 'requested' | 'project' | 'quality';
  /** Name of the project's validation check that verifies it. */
  check?: string;
}

type Text = Record<'es' | 'en', string>;

interface Rule {
  dimension: QualityDimension;
  facets?: readonly Facet[];
  actions?: readonly PromptAction[];
  /** Only for tasks that build or change a surface, not for reports or clean-ups. */
  building?: boolean;
  text: Text;
}

/** A rule applies when the task has one of its facets, or its action is listed. */
const RULES: Rule[] = [
  {
    dimension: 'security',
    facets: ['auth', 'payment', 'upload', 'secret', 'vulnerability', 'form'],
    text: {
      en: 'Validate input on the server and check authorization; no secret in code, logs or errors.',
      es: 'Valida la entrada en el servidor y comprueba la autorización; ningún secreto en código, logs ni errores.',
    },
  },
  {
    dimension: 'accessibility',
    facets: ['a11y', 'ui', 'form', 'auth', 'dashboard', 'react'],
    building: true,
    text: {
      en: 'The interface you touch is keyboard usable, labelled and meets WCAG AA contrast.',
      es: 'La interfaz que toques se usa con teclado, tiene etiquetas y cumple contraste WCAG AA.',
    },
  },
  {
    dimension: 'design',
    facets: ['ui', 'form', 'dashboard', 'phone', 'visual', 'react'],
    building: true,
    text: {
      en: 'Reuse the existing design tokens and components; handle loading, empty and error states where they apply.',
      es: 'Reutiliza los tokens y componentes existentes; cubre los estados de carga, vacío y error cuando apliquen.',
    },
  },
  {
    dimension: 'performance',
    facets: ['slow', 'search', 'dashboard', 'bulk'],
    text: {
      en: 'No unbounded query or render (paginate or limit); measure before and after when speed is the goal.',
      es: 'Sin consultas ni renderizados ilimitados (pagina o limita); si el objetivo es velocidad, mide antes y después.',
    },
  },
  {
    dimension: 'scalability',
    facets: ['bulk'],
    text: {
      en: 'Process large volumes in batches, safe to retry.',
      es: 'Procesa los volúmenes grandes por lotes y de forma reintentable.',
    },
  },
  {
    dimension: 'quality',
    actions: ['fix'],
    text: {
      en: 'Add a regression test that fails without the fix.',
      es: 'Añade una prueba de regresión que falle sin la corrección.',
    },
  },
  {
    dimension: 'quality',
    actions: ['refactor'],
    text: { en: 'Behaviour and public contracts do not change.', es: 'No cambian el comportamiento ni los contratos.' },
  },
];

/** Words that mark a cosmetic or mechanical change: no quality line is added to it. */
const TRIVIAL = wordSet(
  'typo typos errata erratas spelling ortografia wording logo favicon comment comentario rename renombra renombrar colour color unused',
);

export function isTrivial(text: string): boolean {
  return words(text).some((w) => TRIVIAL.has(w));
}

export function qualityFor({ kind, action, facets, trivial }: TaskProfile, language: 'es' | 'en'): QualityLine[] {
  if (trivial || facets.has('translation')) return [];
  // Documentation, tests, reviews and whole products do not change a surface the facet rules talk about.
  const surface = !['docs', 'test', 'product', 'data'].includes(kind) && action !== 'review' && action !== 'remove';
  const out: QualityLine[] = [];
  for (const rule of RULES) {
    // Interface lines need a new or changed interface; an upgrade or an external sign-in changes none.
    const interfaceLine = rule.building && (kind === 'fix' || facets.has('message') || facets.has('upgrade'));
    const subject = rule.dimension === 'accessibility' && facets.has('a11y');
    let facet =
      surface && kind !== 'refactor' && (subject || !interfaceLine)
        ? rule.facets?.find((f) => facets.has(f))
        : undefined;
    if (rule.building && !subject && facet === 'auth' && facets.has('external')) facet = undefined;
    const acted = rule.actions?.includes(kind === 'refactor' ? 'refactor' : kind === 'fix' ? 'fix' : action);
    if (!facet && !acted) continue;
    out.push({ dimension: rule.dimension, text: rule.text[language], reason: facet ?? kind });
  }
  return out;
}
