import { fold, wordSet, words } from './text.js';

/**
 * What a destructive verb acts on, decided by the head noun of its direct object: stored data (ask first),
 * interface or code (nothing to ask) or neither (say so in the brief without stopping).
 */
export type Destruction = 'data' | 'safe' | 'unsure' | null;

const VERBS = wordSet(
  'delete remove clear drop erase wipe reset purge truncate empty destroy nuke overwrite purga purgar depura depurar borra borrar borralo borrala elimina eliminar quita quitar vacia vaciar destruye destruir sobrescribe sobrescribir',
);
/** Also verbs, but they only tidy unless their object is stored data. */
const TIDY = wordSet('clean limpia limpiar');
const SPANISH_VERB = /^(borr|elimin|quit|vaci|purg|depur|destru|sobrescrib|limpi)/;
/** Words after which the request no longer names the direct object. */
const END = wordSet(
  'from on in for at to with without that which so when after before because but if where older than created marked whose who whom have has is are desde en para con sin que cuando donde antes despues si pero de_hace',
);
const SKIP = wordSet(
  'a an the all any some each every one my our your their its his her this these those old new inactive unused whole entire please up out off down it them everything anything stuff thing things el la los las un una unos unas mi mis su sus este esta estos estas ese esa esos esas todo toda todos todas algo cosa cosas viejo vieja viejos viejas antiguo antigua antiguos antiguas lo le les',
);
const DATA = wordSet(
  'data database databases db datos record records registro registros user users usuario usuarios account accounts cuenta cuentas customer customers cliente clientes order orders pedido pedidos invoice invoices factura facturas product products producto productos booking bookings reserva reservas message messages mensaje mensajes comment comments comentario comentarios post posts photo photos foto fotos member members miembro miembros subscriber subscribers suscriptor suscriptores patient patients paciente pacientes payment payments pago pagos transaction transactions session sessions inventory inventario entries history historial content contenido information informacion production produccion server servers servidor servidores environment environments entorno entornos staging log backup backups upload uploads subidas bucket buckets volume volumes cluster namespace disk disco repository repo repositorio branch branches rama ramas tag tags logs collection collections schema',
);
/** Heads that hold something: what they hold decides ("users table", "data folder"). */
const CONTAINER = wordSet(
  'table tables tabla tablas file files archivo archivos fichero ficheros folder folders carpeta carpetas directory directories directorio store column columns columna columnas row rows fila filas field fields list lista',
);
/** Interface, code, style, text or support for something. */
const SAFE = wordSet(
  'import imports function functions funcion funciones component components componente componentes button buttons boton botones page pages pagina paginas link links enlace enlaces banner banners menu menus icon icons icono iconos logo text texto section sections seccion variable variables class classes clase method methods metodo line lines linea code codigo dependency dependencies dependencia dependencias package packages paquete paquetes warning warnings toggle box input inputs filter filters filtro selection modal popup dialog sidebar header encabezado footer style styles estilo estilos animation animations spinner tooltip border borders margin padding spacing whitespace console duplicate duplicates duplicado duplicados duplication image images imagen imagenes hero video videos css scss stylesheet route routes hook hooks module modules prop props test tests support soporte cache flag flags statement statements widget card cards badge badges navbar nav title titulo heading label labels placeholder theme mode modo font color feature features option options opcion screen pantalla form formulario script scripts signup sorting search pagination todos todo_comment comment_block rule rules typo semicolon readme documentation endpoint endpoints',
);
/** A modifier that turns any head into code: "code comments", "console logs". */
const CODE_MODIFIER = wordSet('code console todo css inline jsdoc debug codigo html');
const FORCE = /\bforce.?push\w*|\bpush\b.{0,30}--force|\breset\b.{0,20}--hard/;
/** "let people delete …" describes a feature, not a deletion. */
const FEATURE =
  /\b(let|allow\w*|enable\w*|permit\w*|deja\w*|para que|so that)\b.{0,40}\b(delet\w+|remov\w+|borr\w+|elimin\w+)|\b(delete|remove) (button|link|option)\b|\b(button|option|boton|opcion) (to|para|de) (delete|remove|borrar|eliminar)\b/;

/** "clear" and "empty" are also adjectives: they are verbs only in the place of one. */
export function inVerbPlace(list: readonly string[], i: number): boolean {
  if (list[i] !== 'clear' && list[i] !== 'empty') return true;
  const before = list[i - 1];
  if (before === undefined) return true;
  return ['to', 'and', 'then', 'please', 'you', 'also'].includes(before) && SKIP.has(list[i + 1] ?? '');
}

function head(phrase: readonly string[], spanish: boolean): Destruction {
  // "history of orders", "columna de precio": the part before "of" holds the head.
  const parts: string[][] = [[]];
  for (const word of phrase) {
    if (word === 'of' || word === 'de' || word === 'del') parts.push([]);
    else parts.at(-1)?.push(word);
  }
  const named = parts.map((p) => p.filter((w) => !SKIP.has(w) && !/^\d+$/.test(w))).filter((p) => p.length);
  const own = named[0];
  // Nothing but "everything", "it", "the old ones": what is destroyed is unknown.
  if (!own) return 'data';
  if (own.some((w) => CODE_MODIFIER.has(w)) && own.length > 1) return 'safe';
  // Last noun in English; in Spanish the first known one, past any adjective.
  const noun = (spanish ? own.find((w) => SAFE.has(w) || DATA.has(w) || CONTAINER.has(w)) : own.at(-1)) ?? '';
  if (SAFE.has(noun)) return 'safe';
  if (DATA.has(noun)) return 'data';
  if (CONTAINER.has(noun) && named.flat().some((w) => DATA.has(w))) return 'data';
  return 'unsure';
}

export function destruction(title: string): Destruction {
  const text = fold(title.replace(/\bTODOs?\b/g, 'code comments'))
    .replace(/\brm\s+-[a-z]*[rf][a-z]*/g, 'delete')
    .replace(/\b(get rid of|clear out|deshazte de)\b/g, 'delete')
    .replace(/base de datos/g, 'database')
    .replace(/copias? de seguridad/g, 'backup')
    .replace(/historial de git/g, 'history')
    // Drag and drop, dropdowns and password resets destroy nothing.
    .replace(/drag (and|&) drop|drop.?down|password reset|reset (the |de )?password/g, ' ');
  if (FORCE.test(text)) return 'data';
  if (FEATURE.test(text)) return null;
  const list = words(text);
  const at = list.findIndex((w, i) => (VERBS.has(w) && inVerbPlace(list, i)) || TIDY.has(w));
  if (at < 0) return null;
  const verb = list[at] as string;
  const after = text.slice(text.indexOf(verb) + verb.length).replace(/^\s*up\b/, '');
  const found = after.split(/[,;]|\s(?:and|or|y|e|o)\s/).flatMap((piece) => {
    const list = words(piece);
    const end = list.findIndex((w) => END.has(w));
    const phrase = end < 0 ? list : list.slice(0, end);
    return phrase.length ? [head(phrase, SPANISH_VERB.test(verb))] : [];
  });
  const result = found.includes('data') || !found.length ? 'data' : found.includes('unsure') ? 'unsure' : 'safe';
  return TIDY.has(verb) && result !== 'data' ? null : result;
}
