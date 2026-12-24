import { actionOf, type PromptAction } from './intent.js';
import { fold } from './text.js';

/**
 * What a task is about. A facet is matched on the folded text of one task (es/en); skill selection, quality
 * lines, kind, agent and questions are all decided from facets, so that a word that is mere context (an email
 * in a login, a page that crashes) does not attract work of its own.
 */
const PATTERNS = {
  slow: /\b(slow\w*|lent\w*|tarda\w*|demora\w*|forever|too long|takes? (\w+ ){0,2}(seconds?|minutes?|hours?|ages)|\d+ (segundos|minutos)|eternidad|eternity|freez\w*|se (congela|traba|cuelga)\w*|faster|mas rapid\w*|speed\w*|performance|rendimiento)\b/,
  phone:
    /\b(responsive|mobile|tablets?|ipad|iphone|android|small screens?|narrow screens?|((on|in)( \w+)? phones?)|en (el |mi |un |los |la )?(celular\w*|movil\w*|telefono\w*|tableta))\b/,
  a11y: /\b(blind|colou?r.?blind|daltoni\w+|low vision|screen ?readers?|deaf|disab\w+|keyboard only|wcag|accessib\w+|accesib\w+|contrast\w*|ciego\w*|sordo\w*|discapac\w+|no (ven|ve|oyen)( bien)?|lector(es)? de pantalla|(text|font) (is )?too small|letra (muy )?pequena)\b/,
  duplicate:
    /\b(duplicat\w*|repeated|repetid\w*|copied|copiad\w*|copy.?(and.?)?past\w*|same (code|logic)|mism[oa] (codigo|logica)|written twice|escrit\w+ dos veces)\b/,
  cleanup:
    /\b(clean\w*( up)?|tidy|reorgani[sz]\w*|limpia\w*|ordena\w*|organiza\w*)\b.{0,40}\b(code|codigo|folder|carpeta|module|modulo|files?|archivos?|service\w*|servicio\w*|class\w*|clases?)\b/,
  rename: /\b(rename\w*|renombr\w*)\b/,
  translation: /\b(translat\w*|traduc\w*|traduz\w*)\b/,
  message: /\b(send\w*|envi\w*|manda\w*|notify|notific\w*|avisa\w*|email (the|our|all|every|users|customers))\b/,
  docs: /\b(readme|docs|documentation|documentacion|changelog|manual|(user|setup|install|installation) guide|guia de \w+)\b/,
  testing: /\b(tests?|testing|pruebas?|e2e|coverage|cobertura)\b/,
  flow: /\b(flows?|flujos?|journey|checkout|end.to.end)\b/,
  storage:
    /\b(database|base de datos|db|schema|esquema|migra\w+|data model|modelo de datos|tabla nueva|nueva tabla|new (\w+ )?(table|entity)|entidad)\b/,
  keep: /\b(save|store|keep|record|persist|guarda\w*|almacena\w*|registrar)\b/,
  secret:
    /\b(api ?keys?|secrets?|credentials?|credenciales?|(access|private) (keys?|tokens?)|clave (de )?(la )?api|claves? (secretas?|privadas?)|secretos?)\b/,
  vulnerability:
    /\b(vulnerab\w+|xss|csrf|cve|sql injection|inyeccion|security (hole|flaw|issue|bug)|fallo de seguridad)\b/,
  endpoint: /\b(endpoints?|webhooks?|graphql|rest api|api(?! ?keys?))\b/,
  payment:
    /\b(payments?|paying|get paid|pagos?|pagar|pagu\w+|cobr\w+|charg(e|ing) |checkout|stripe|paypal|subscriptions?|suscripci\w+|tarjetas? de credito|credit cards?|con tarjeta)/,
  auth: /\b(log ?in|sign ?in|sign ?up|signup|register|registration|registro de usuarios|inicio de sesion|iniciar sesion|authentication|autenticacion|passwords?|contrasenas?)\b/,
  form: /\b(forms?|formularios?|fields?|campos?)\b/,
  upload: /\b(uploads?|uploading|subida|subir|sube\w*)\b/,
  dependency:
    /\b(dependenc\w+|npm packages?|paquetes? npm|(outdated|old) (\w+ )?(packages?|librar\w+)|(paquetes|librerias) (desactualizad\w+|antigu[oa]s))\b/,
  bulk: /\b(csv|bulk|nightly|every night|cada noche|millions?|millones|\d{4,}|batch)\b/,
  react: /\breact\b/,
  restructure:
    /\b(split|divide|extract|break (up|down)|separate|separa\w*|dividi?\w*|extrae\w*)\b.{0,60}\b(files?|functions?|class\w*|components?|modules?|archivos?|funcion\w*|clases?|componentes?|modulos?)\b/,
  upgrade:
    /\b(upgrade|bump|update|actualiza\w*)\b.{0,40}(\b(librar\w+|packages?|libreria\w*|paquetes?|framework)\b|\b(to|a la)( version)? v?\d)/,
  exposure:
    /\b(see|sees|view|views|access\w*|read|reads|edit|edits|open|ver|ven|acceder|acceden|leer|modificar)\b.{0,50}(\b(other (users?|people|customers?|clients?|accounts?)|someone else'?s?|others'? )|\b(de otr[oa]s?|ajen[oa]s?)\b)/,
  external: /\b(google|github|facebook|apple|microsoft|oauth|sso|saml|auth0|clerk)\b/,
  subjective:
    /\b(more|mas|look\w*|se vea|se ve|verse) (\w+ )?(professional\w*|profesional\w*|modern\w*|elegant\w*|polished|atractiv\w*|serio|premium)\b/,
  provider: /\b(stripe|paypal|mercado ?pago|wompi|paddle|braintree|redsys|adyen)\b/,
  visual:
    /\b(nicer|prettier|uglier|ugly|blurry|borros\w+|feo\w*|bonit\w*|look\w* (better|good|bad|nice)|se ve\w* (mal|bien)|look and feel|styling|estilos?|colors|colours|colores|visual\w*|dark mode|modo oscuro|themes?|icons?|iconos?)\b/,
  dashboard: /\b(dashboard|panel|charts?|graphs?|graficas?|graficos?|metrics|metricas)\b/,
  ui: /\b(pages?|paginas?|screens?|pantallas?|views?|vistas?|landing|tables?|tablas?|list\w*|lista\w*|calendars?|calendarios?|components?|componentes?|modal\w*|widgets?|header\w*|encabezado\w*|footer|pie de pagina|menus?|sidebar|buttons?|boton\w*|interface|interfaz)\b/,
  search: /\b(search\w*|busc\w*|busqueda|filter\w*|filtro\w*)\b/,
} as const;

export type Facet = keyof typeof PATTERNS;

/**
 * A statement that something is wrong, written as a report rather than as an order.
 *
 * FROZEN: it decides the task kind and whether the payment and destructive questions are asked. Changing it can
 * silently drop one. Wider wording goes into `reports`, which only selects skills.
 */
const COMPLAINT =
  /\b(broken|\w+(error|exception)(?=:)|crash\w*|fails?|failing|wrong|complain\w*|(does ?n[o']?t|do not|don'?t|won'?t|can ?not|can'?t) \w+|not working|empties|overlap\w*|no (funciona\w*|sube|carga|abre|guarda|suma|muestra|puede\w*|se (ve|ven|puede))|falla\w*|rot[oa]s?|esta\w* mal|sale un error|se (cierra|cae|cuelga|sale|vacia|ven? (feo|mal)\w*)|gives? (an? )?(empty|error|wrong)|is visible|expuest\w+|bugs?|takes? (\w+ ){0,2}(seconds?|minutes?|hours?|ages)|takes forever|tarda\w*|demora\w*|se (congela|traba)\w*|(is|are|feels?|va|esta|anda)( \w+)? (slow|lent[oa])|too (small|big)|cut off|se ve\w*( \w+)? (cortad\w+|borros\w+)|blurry|is outdated)\b/;

/** Wider ways of telling that something is wrong ("it stopped working", "no llega el correo"). */
const REPORT =
  /\b(sale\w* mal|no (me|le|nos|les) llega\w*|no (llega\w*|aparece\w*|actualiza\w*|responde\w*)|no longer \w+|ya no \w+|dej[oa] de \w+|stopped \w+ing|never (arriv\w+|shows?|loads?))\b/;

const POLITE =
  /^((please|por favor|hola|hello|hey|can you|could you|puedes|podrias|we need to|i need to|i want to|you need to|quiero|necesito|hay que|tenemos que)[,\s]+)+/;
/** "stop charging", "no longer store", "ya no cobres", "deja de enviar": an order not to do something. */
const HALT: readonly RegExp[] = [
  /^stop (?!(crash|fail|freez|hang|loop|break)ing)\w+ing\b/,
  // With no subject before it, only the base form is an order: "no longer works" tells what happens.
  /^no longer (?!\w+(s|ed)\b)\w+/,
  /^(deja|dejen|deje) de \w+(ar|er|ir)/,
  /^ya no \w{3,}(es|is|ar|er|ir)(lo|la|los|las|le|les)?\b/,
];
/** Order verbs that the task parser does not list. */
const ORDERS =
  /^(ensure|block|disable|revoke|suspend|charge|refund|cancel|lock|restrict|deny|give|let|allow|warn|remind|email|invite|flag|mark|hide|bloquea\w*|impide|asegura\w*|desactiva\w*|suspende|cobra\w*|reembolsa\w*|devuelve|cancela\w*|avisa\w*|recuerda|marca|oculta|permite|manda\w*)$/;
/** After the first word these show that it was the subject of a description, not a verb. */
const DESCRIBED =
  /^(is|are|was|does|doesnt|do|did|has|have|keeps|shows|gives|fails?|crash\w*|stopped|no|not|wont|cannot|cant|button|page|screen|form|link|field|menu|box|icon|option|bar|tab|boton|pagina|pantalla)$/;
/** Where an order ends and what is said about the situation begins. */
const CLAUSE = /[,.;:!?]|\b(because|porque|but|pero|since|why|por que)\b/;

/** A request to do something other than a repair. */
export function isOrder(text: string): boolean {
  const folded = fold(text).trim().replace(POLITE, '');
  if (HALT.some((pattern) => pattern.test(folded))) return true;
  const [first = '', second = ''] = folded.split(/\s+/);
  const action = actionOf(first);
  if (action === 'fix' || DESCRIBED.test(second)) return false;
  // "make it stop crashing" asks for a repair.
  if (/^(make(?! sure)|haz que)\b.*\b(stop \w+ing|dejen? de)\b/.test(folded)) return false;
  return action !== null || ORDERS.test(first);
}

/**
 * Whether the text tells that something is wrong, for choosing skills. In an order, a failure named in the order itself belongs to
 * its object ("block the users who stopped paying"); only what is added in another clause is a report.
 */
function complains(folded: string): boolean {
  if (!isOrder(folded)) return COMPLAINT.test(folded) || REPORT.test(folded);
  const rest = folded.replace(POLITE, '');
  const end = CLAUSE.exec(rest);
  if (!end) return false;
  const later = rest.slice(end.index);
  return COMPLAINT.test(later) || REPORT.test(later);
}

export interface Facets {
  has: (facet: Facet) => boolean;
  complaint: boolean;
}

export function facetsOf(text: string, action: PromptAction): Facets {
  const folded = fold(text);
  const found = new Set<Facet>((Object.keys(PATTERNS) as Facet[]).filter((name) => PATTERNS[name].test(folded)));
  // Slowness, phone layout and access problems told without an order are reports too.
  const complaint =
    COMPLAINT.test(folded) || (action === 'fix' && (found.has('slow') || found.has('phone') || found.has('a11y')));
  return { has: (facet) => found.has(facet), complaint };
}

export function isComplaint(text: string): boolean {
  return COMPLAINT.test(fold(text));
}

/** The wider, order-aware reading of a failure. Only skill selection uses it. */
export function reports(text: string): boolean {
  return complains(fold(text));
}

const PRODUCT =
  /\b(?:a|an|un|una|my own|mi propi[oa])\s+((?:[\p{L}-]+\s+){0,2}?)(app|application|aplicacion|website|web ?site|site|sitio(?: web)?|pagina web|web|shop|store|tienda|blog|system|sistema|platform|plataforma|portal|marketplace|e-?commerce|crm|erp|saas|game|juego|directory|directorio|catalog|catalogo|programa|software)\b/u;
/** Modifiers that turn "a … system" into a part of a product. */
const PART =
  /\b(login|auth\w*|notification\w*|notificacion\w*|payment|pago|design|diseno|cach\w*|log\w*|search|busqueda|permission\w*|permisos|rating|comment\w*|report\w*|new|nueva?)\b/;
/** "Something so that parents can pay and see grades": a product described by what people will do with it. */
const SOMETHING =
  /^(?:(?:i|we) (?:need|want)|necesito|necesitamos|quiero|queremos|busco) (?:something|some way|a way|algo|una forma|alguna forma)\b.{0,40}\b(?:so|where|that lets|para que|donde)\b.{0,60}\b(?:can|could|puedan?)\b/;
const PRODUCT_ORDER =
  /^(?:(?:i|we) (?:want|need|would like|am looking for)|(?:quiero|queria|quisiera|necesito|queremos|necesitamos|me gustaria|deseo)|(?:can|could) you (?:build|make|create)|(?:puedes|podrias) (?:hacer|crear)|help me (?:build|make|create)|ayudame a|build|make|create|hazme|haz|crea|creame|arma\w*|monta\w*|constru\w+|desarrolla\w*|(?:an?|un|una) )/;

/** A wish for some new thing ("we need a tool to …") that may be a whole product nobody listed. */
export function mayBeProduct(text: string): boolean {
  const folded = fold(text).replace(/^(please|por favor|hola|hello)[,\s]+/, '');
  return (
    PRODUCT_ORDER.test(folded) &&
    !/^(build|make|create|crea|haz|can|could|puedes|podrias)\b(?! (me|us)\b)/.test(folded) &&
    /(^|\s)(an?|un|una|something|algo)\s/.test(folded) &&
    !PART.test(folded)
  );
}

/** "An app for my bakery": a whole product, not a change to one. */
export function isProduct(text: string): boolean {
  const folded = fold(text).replace(/^(please|por favor|hola|hello)[,\s]+/, '');
  if (SOMETHING.test(folded)) return true;
  const match = PRODUCT.exec(folded);
  return Boolean(match && PRODUCT_ORDER.test(folded) && !PART.test(match[1] ?? ''));
}
