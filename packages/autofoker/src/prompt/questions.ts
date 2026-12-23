import type { Segment } from './intent.js';
import type { TaskProfile } from './skills.js';
import { fold, wordSet, words } from './text.js';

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

export type Topic = 'action' | 'target' | 'payment' | 'auth' | 'migration' | 'users' | 'features' | 'money' | 'look';

const ASKS: Record<Topic, Ask> = {
  look: {
    text: { en: 'What should look different, and on which screen?', es: '¿Qué debe verse distinto y en qué pantalla?' },
    reason: { en: 'A matter of taste with no concrete change.', es: 'Es cuestión de gusto, sin un cambio concreto.' },
    default: {
      en: 'Only spacing, typography, colour and hierarchy with the existing tokens; same content and behaviour.',
      es: 'Solo espaciado, tipografía, color y jerarquía con los tokens existentes; mismo contenido y comportamiento.',
    },
  },
  users: {
    text: { en: 'Who will use it, and what for?', es: '¿Quién lo va a usar y para qué?' },
    reason: { en: 'It decides what the first version contains.', es: 'Decide qué lleva la primera versión.' },
    default: {
      en: 'You and your customers, mostly from a phone.',
      es: 'Tú y tus clientes, sobre todo desde el móvil.',
    },
  },
  features: {
    text: {
      en: 'What are the three things people must be able to do with it?',
      es: '¿Cuáles son las tres cosas que la gente debe poder hacer?',
    },
    reason: {
      en: 'The request names a product, not its functions.',
      es: 'La petición nombra un producto, no sus funciones.',
    },
    default: {
      en: 'The usual basics of this kind of product, listed for you to confirm before building.',
      es: 'Lo básico de este tipo de producto, en una lista para que la confirmes antes de construir.',
    },
  },
  money: {
    text: { en: 'Will people pay or create an account in it?', es: '¿La gente pagará o creará una cuenta?' },
    reason: {
      en: 'Payments and accounts carry money and personal data.',
      es: 'Los pagos y las cuentas implican dinero y datos personales.',
    },
    default: {
      en: 'Not in the first version: no online payment and no customer accounts.',
      es: 'En la primera versión no: sin pago en línea ni cuentas de clientes.',
    },
  },
  action: {
    text: { en: 'What exactly should change, and where?', es: '¿Qué hay que cambiar exactamente, y dónde?' },
    reason: {
      en: 'The request names no recognisable action or object.',
      es: 'La petición no nombra una acción o un objeto reconocible.',
    },
  },
  target: {
    text: {
      en: 'Which items exactly may be deleted, what must be kept, and is there a backup?',
      es: '¿Qué elementos exactamente se pueden borrar, qué se conserva y hay copia de seguridad?',
    },
    reason: {
      en: 'Irreversible action on data without a stated criterion and backup.',
      es: 'Acción irreversible sobre datos sin criterio y copia de seguridad indicados.',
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
  profile: TaskProfile;
  /** Folded request plus project requirements and detected technologies. */
  decisions: string;
}

/** A deletion is determined only when the request states which items and how they are recovered. */
const CRITERION =
  /\b(older than \d+|de hace mas de \d+|anteriores a \d+|before \d{4}|created by|marked as|marcad\w+ como|whose|cuy[oa]s?)\b/;
const RECOVERY = /\b(backup|copia de seguridad|soft.?delete|archive\w*|archiva\w*|reversible|recoverable)\b/;

const PRESENTATION =
  /\b(text|copy|label|wording|colou?r\w*|move|rename|style|icon|position|align\w*|table|texto|etiqueta|color\w*|mueve|mover|estilo|icono|tabla|titulo|title)\b/;

/** Words that agree, refuse or shrug without naming anything that may be deleted. */
const EMPTY_ANSWER = wordSet(
  'yes y yeah yep no nope not si sure ok okay please all everything anything any whatever them it that this these those the a of just go ahead do dont delete remove erase wipe i know idk dunno nothing none maybe stuff thing things you want decide up to me is fine good claro vale por favor todo todos todas toda cualquiera cualquier lo que sea se nose da igual adelante borra borrar borralo borralos elimina quita nada ninguno ninguna el la los las de eso esto quieras tu',
);

/** An answer that forbids the deletion, or that names nothing to delete. */
export function refusesTarget(answer: string): boolean {
  const text = fold(answer).trim();
  if (/^(no\b|nope|nothing|none|nada|ningun\w*|never|don'?t|do not)/.test(text)) return true;
  return !words(text).some((w) => w.length > 1 && !EMPTY_ANSWER.has(w) && /\p{L}/u.test(w));
}

/** Topics that need a question for one task, most blocking first. */
export function questionTopics({ segment, profile, decisions }: QuestionContext): Topic[] {
  const { kind, action, facets } = profile;
  if (kind === 'product') return ['users', 'features', 'money'];
  if (segment.dataRemoval) {
    const request = fold([segment.title, ...segment.details].join(' '));
    return CRITERION.test(request) && RECOVERY.test(request) ? [] : ['target'];
  }
  if (kind === 'test' || kind === 'docs') return [];
  if (facets.has('subjective')) return ['look'];
  if (segment.vague) return ['action'];
  const migration = /\b(migra\w*)\b/.test(fold(segment.title));
  const out: Topic[] = [];
  const building = (action === 'create' || action === 'change') && kind !== 'fix' && !facets.complaint;
  // Only a new or changed charge needs a provider: moving a payments table or relabelling a button does not.
  const presentation = PRESENTATION.test(fold(segment.title));
  const charges = /\b(charge\w*|cobr\w+|accept\w*|acept\w+|subscri\w+|suscri\w+|integrat\w+|integra\w*)\b/.test(
    fold(segment.title),
  );
  if (building && (!presentation || charges) && facets.has('payment') && !DECIDED.payment.test(decisions))
    out.push('payment');
  if (building && action === 'create' && facets.has('auth') && !DECIDED.auth.test(decisions)) out.push('auth');
  if (migration && !DECIDED.migration.test(decisions)) out.push('migration');
  return out;
}

export function question(topic: Topic, id: string, language: 'es' | 'en'): PromptQuestion {
  const ask = ASKS[topic];
  return {
    id,
    text: ask.text[language],
    reason: ask.reason[language],
    ...(ask.default ? { default: ask.default[language] } : {}),
  };
}
