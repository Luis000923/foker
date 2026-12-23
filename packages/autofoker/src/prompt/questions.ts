import type { Segment } from './intent.js';

export interface PromptQuestion {
  id: string;
  text: string;
  reason: string;
  /** Safe, reversible answer used when the person says nothing. Absent: the request is not ready. */
  default?: string;
}

export const MAX_QUESTIONS = 3;

type Text = Record<'es' | 'en', string>;
interface Ask {
  text: Text;
  reason: Text;
  default?: Text;
}

const ASKS: Record<'action' | 'target' | 'payment' | 'auth' | 'migration', Ask> = {
  action: {
    text: { en: 'What exactly should change, and where?', es: '¿Qué hay que cambiar exactamente, y dónde?' },
    reason: {
      en: 'The request names no recognisable action or object.',
      es: 'La petición no nombra una acción o un objeto reconocible.',
    },
  },
  target: {
    text: { en: 'What exactly may be deleted, and what must be kept?', es: '¿Qué se puede borrar y qué se conserva?' },
    reason: {
      en: 'Irreversible action with an undetermined target.',
      es: 'Acción irreversible con un objetivo sin determinar.',
    },
  },
  payment: {
    text: { en: 'Which payment provider and mode should be used?', es: '¿Qué proveedor de pago y modalidad se usa?' },
    reason: {
      en: 'Payments move money and no decision exists in the project or its requirements.',
      es: 'Los pagos mueven dinero y no hay decisión en el proyecto ni en los requisitos.',
    },
  },
  auth: {
    text: { en: 'How should people sign in?', es: '¿Cómo inician sesión las personas?' },
    reason: {
      en: 'No authentication decision exists in the project or its requirements.',
      es: 'No hay decisión de autenticación en el proyecto ni en los requisitos.',
    },
    default: {
      en: "Use the project's existing mechanism; otherwise email and password with hashed passwords and server sessions.",
      es: 'El mecanismo que ya tenga el proyecto; si no hay, correo y contraseña con hash y sesiones en servidor.',
    },
  },
  migration: {
    text: { en: 'May this migration change or drop existing data?', es: '¿Puede la migración cambiar o borrar datos?' },
    reason: {
      en: 'Data migration with no decision about existing data.',
      es: 'Migración de datos sin decisión sobre los datos existentes.',
    },
    default: {
      en: 'Additive and reversible migration with a backup; no data is dropped.',
      es: 'Migración aditiva y reversible con copia de seguridad; no se borra ningún dato.',
    },
  },
};

const DECIDED = {
  payment: /\b(stripe|paypal|mercado ?pago|wompi|paddle|braintree|redsys|adyen)\b/i,
  auth: /\b(oauth|google|github|passwords?|contrasenas?|magic link|passkeys?|sso|saml|auth0|clerk|next-?auth)\b|"auth"/i,
  migration: /\b(backup|reversible|rollback|copia de seguridad)\b/i,
};

export interface QuestionContext {
  segment: Segment;
  concepts: readonly string[];
  /** Folded request plus project requirements and detected technologies. */
  decisions: string;
  migration: boolean;
}

/** Topics that need a question for one task, most blocking first. */
export function questionTopics({ segment, concepts, decisions, migration }: QuestionContext): (keyof typeof ASKS)[] {
  if (segment.broadRemoval) return ['target'];
  if (segment.vague) return ['action'];
  const out: (keyof typeof ASKS)[] = [];
  if (segment.action !== 'create') return migration ? ['migration'] : [];
  if (concepts.includes('payment') && !DECIDED.payment.test(decisions)) out.push('payment');
  if ((concepts.includes('login') || concepts.includes('signup')) && !DECIDED.auth.test(decisions)) out.push('auth');
  if (migration && !DECIDED.migration.test(decisions)) out.push('migration');
  return out;
}

export function question(topic: keyof typeof ASKS, id: string, language: 'es' | 'en'): PromptQuestion {
  const ask = ASKS[topic];
  return {
    id,
    text: ask.text[language],
    reason: ask.reason[language],
    ...(ask.default ? { default: ask.default[language] } : {}),
  };
}
