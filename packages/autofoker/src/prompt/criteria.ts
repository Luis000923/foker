import type { PromptAction } from './intent.js';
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
  concepts?: readonly string[];
  actions?: readonly PromptAction[];
  text: Text;
}

/** A rule applies when the task names one of its concepts, or its action is listed. */
const RULES: Rule[] = [
  {
    dimension: 'security',
    concepts: ['auth', 'login', 'signup', 'payment', 'upload', 'secret', 'security', 'input'],
    text: {
      en: 'Validate input on the server and check authorization; no secret in code, logs or errors.',
      es: 'Valida la entrada en el servidor y comprueba la autorización; ningún secreto en código, logs ni errores.',
    },
  },
  {
    dimension: 'accessibility',
    concepts: ['page', 'form', 'component', 'dashboard', 'login', 'signup', 'list'],
    text: {
      en: 'The interface you touch is keyboard usable, labelled and meets WCAG AA contrast.',
      es: 'La interfaz que toques se usa con teclado, tiene etiquetas y cumple contraste WCAG AA.',
    },
  },
  {
    dimension: 'design',
    concepts: ['page', 'form', 'component', 'dashboard', 'responsive'],
    text: {
      en: 'Reuse the existing design tokens and components; handle loading, empty and error states where they apply.',
      es: 'Reutiliza los tokens y componentes existentes; cubre los estados de carga, vacío y error cuando apliquen.',
    },
  },
  {
    dimension: 'performance',
    concepts: ['list', 'search', 'dashboard', 'performance', 'bulk'],
    text: {
      en: 'No unbounded query or render (paginate or limit); measure before and after when speed is the goal.',
      es: 'Sin consultas ni renderizados ilimitados (pagina o limita); si el objetivo es velocidad, mide antes y después.',
    },
  },
  {
    dimension: 'scalability',
    concepts: ['bulk'],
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
  'typo typos errata erratas spelling ortografia wording comment comentario rename renombra renombrar colour color unused',
);

export function isTrivial(text: string): boolean {
  return words(text).some((w) => TRIVIAL.has(w));
}

export function qualityFor(
  text: string,
  concepts: readonly string[],
  action: PromptAction,
  language: 'es' | 'en',
): QualityLine[] {
  if (isTrivial(text)) return [];
  const out: QualityLine[] = [];
  for (const rule of RULES) {
    // Documentation, tests and reviews do not change the product surface the concept rules talk about.
    const concept = ['docs', 'test', 'review'].includes(action)
      ? undefined
      : rule.concepts?.find((c) => concepts.includes(c));
    const acted = rule.actions?.includes(action);
    if (!concept && !acted) continue;
    out.push({ dimension: rule.dimension, text: rule.text[language], reason: concept ?? action });
  }
  return out;
}
