/**
 * Data of the skill selection (ADR-058). A request is decomposed into what kind of speech it is, what is asked
 * to be done (action), to what (object) and with which qualities. Each class is general es/en vocabulary; the
 * rules say which skill a combination of classes calls for. Extending the engine is a change here.
 *
 * A term is a list of words matched on the folded request. `*` ends a stem, `#` is a number, `..` allows up to
 * three words in between, `(a|b)` is either, and a plain word also matches its plural.
 */
export const CLASSES = {
  // Speech: things that are said without asking for work.
  courtesy:
    'thank*|thx|cheers|great job|well done|nice work|looks (good|great|fine)|have a (nice|good|great)|good (morning|night|afternoon)|hello|hi there|bye|see you|that is all|thats all|nothing else|no worries|gracias|muchas gracias|perfecto|genial|buenisimo|excelente|estupendo|hola|buenos dias|buenas (tardes|noches)|hasta (luego|manana)|de acuerdo|vale|listo|nada mas|asi (se queda|esta bien)|ok|okay',
  // Words on screen or in a file: changing them needs no method.
  content:
    'says #|dice #|word|wording|text|title|heading|subtitle|label|caption|phrase|sentence|slogan|tagline|greeting|copyright|year|date|hour|opening hours|schedule shown|season|price shown|address|phone number|email address|name of the|link text|menu (entry|item)|button text|typo|spelling|accent|comma|period|full stop|exclamation|capital letter|palabra|texto|titulo|subtitulo|etiqueta|frase|eslogan|lema|saludo|ano|fecha|hora|horario|temporada|direccion|numero de telefono|telefono de contacto|nombre del|nombre de la|enlace|tilde|coma|punto final|signo|mayuscula|errata|ortografia',
  edit: 'change|update|replace|rename|swap|edit|correct|bump|put|set|remove|delete|drop|cambia*|actualiza*|reemplaza*|sustitu*|renombra*|corrige|pon|poner|quita*|borra*|elimina*|edita*',
  outdated:
    'still says|still shows|is old|is outdated|has changed|is now|todavia (dice|pone)|sigue (diciendo|poniendo)|ha cambiado|ahora es|esta (viejo|vieja|antiguo|antigua)|donde (dice|pone)|instead of|en vez de|en lugar de',

  // Symptoms: how people say that something behaves wrongly.
  failure:
    'bug|error|exception|crash*|fail*|broken|breaks|not working|stack trace|traceback|segfault|deadlock|wrong|incorrect*|unexpected|impossible value|corrupt*|garbled|blank|empty screen|white screen|timeout|timed out|fallo|falla*|roto|rota|estropead*|mal|erroneo|inesperad*|no funciona*|se cae|se rompe|revienta|en blanco',
  misbehaviour:
    'twice|two times|double|duplicate (entry|charge|message|record)|dos veces|doble|vanish*|disappear*|lost|goes missing|missing|freez*|frozen|hang*|stuck|spinning|loop*|never (ends|finishes|arrives|loads|shows)|keeps (spinning|loading|restarting|crashing|failing|asking|showing)|restarts? (by itself|on its own|alone|randomly)|randomly|sometimes|suddenly|intermittent*|flaky|stays the same|does not change|still (appear*|show*|listed|there|unpaid|pending)|off by|adds up wrong|desaparec*|se pierde*|se borra* sol*|se queda*|colgad*|congela*|bloquead*|atascad*|dando vueltas|girando|cargando (siempre|sin parar)|se reinicia*|solo sin|a veces|de repente|al azar|sigue*n? (igual|apareciendo|figurando|saliendo|pendiente)|nunca (llega|carga|termina|aparece)|suma mal|calcula mal|no (llega*|aparece*|guarda*|actualiza*|cambia*|responde*|abre*|carga*|deja*|imprime*|envia*|sale*)|(does not|doesnt|do not|dont|will not|wont|cannot|cant) (arrive|show|save|update|change|respond|open|load|print|send|work|let)',

  // Actions.
  build:
    'integrat*|integra|integrar|connect|conecta*|add|create|build|implement|make|develop|set up|want|need|would like|let|allow|enable|offer|provide|support|anade|anadir|agrega*|crea|crear|implementa*|desarrolla*|monta*|haz|hacer|quiero|queremos|necesito|necesitamos|permite|permitir|ofrece*',
  keepVerb:
    'guarde|guarden|save|store|keep|record|log|note down|register|track|remember|archive|persist*|annotat*|guarda*|almacena*|registra*|anota*|anotad*|apunta*|conserva*|archiva*|llevar (un )?(control|registro|cuenta)',
  automate:
    'send|notify|warn|alert|remind|refund|reimburse|credit back|give .. back|charge|bill|calculate|compute|generate|schedule|assign|offer .. to|retry|sync*|import|export|cancel .. automatically|automatically|automat*|by itself|on its own|every (night|day|week|month|hour)|envia*|manda*|notifica*|avisa*|recuerda*|devuelv*|devolver|reembols*|cobra*|facturar|facturen|calcula*|genera*|asigna*|reintent*|sincroniz*|importa*|exporta*|se calcule|sol[oa]$|automatica*|cada (noche|dia|semana|mes|hora)',
  prevent:
    'avoid|prevent|must not|should not|cannot both|not at the same time|no overlap*|overlap*|double book*|conflict*|evita*|impide*|que no (se )?(pueda*|solape*|pisen|repita*)|no (deberia*|puedan?) .. a la vez|a la vez|solapa*',
  review:
    'review|look over|have a look|take a look|go through|check what|second opinion|feedback on|revisa*|revision|echa* un (ojo|vistazo)|mira lo que|repasa*',
  write: 'write|draft|compose|give me|suggest|prepare|redacta*|escrib*|prepara*|dame|sugiere*|propon*',
  split:
    'partem*|partel*|split|chop|break .. (down|into|up)|carve|slice|divide*|divid*|parte|partir|parteme|partelo|trocea*|reparte*|repartir|desglosa*|descompon*|decompose',
  extract:
    'extract|pull .. out|pull out|move .. (out|into)|factor out|isolate|consolidate|merge .. (copies|versions)|unify|single (place|source)|deduplicat*|extrae*|saca*|separa*|junta*|unifica*|centraliza*|un solo (sitio|lugar)',
  tidy: 'refactor*|clean up|cleanup|tidy|simplify|reorgani[sz]*|restructure|decouple|rename (the )?(class|function|method|variable|module|file)|limpia*|simplifica*|reorganiza*|ordena el codigo|desacopla*|renombra* (la )?(clase|funcion|variable|modulo|archivo)',
  adopt:
    'upgrade|update .. to|bump|migrate .. to|install|pick|choose|add|adopt|try|use|introduce|bring in|actualiza*|sube|pasa .. a|instala*|elige|anade|mete*|meter|incorpora*|usar',
  analyse:
    'what could|what might|what can|analy[sz]e|assess|evaluate|model|identify|map out|que (podria*|puede*|pasaria)|analiza*|evalua*|identifica*|valora*',
  decide:
    'decide (whether|if)|decidir|monolith or|monolito o|or microservices|o microservicios|should (we|i|it|they|the)|which .. (better|fits|option|approach)|decide|choose between|compare|trade off|deberia*|conviene|decide|elegir entre|cual .. (mejor|encaja)|compara*',
  define:
    'pin down|figure out|work out|clarify|define|refine|flesh out|understand|discover|find out|concreta*|aclara*|definir|define|averigua*|descubr*|entender|aterriza*',
  deliver:
    'tag .. version|version #|pase a produccion|rollback plan|plan de rollback|runbook|changelog|release|ship|deliver*|hand (over|off)|handover|go live|launch|publish|rollout|roll out|publica*|entrega*|lanza*|lanzamiento|despliega|desplegar|puesta en (marcha|produccion)|salir a produccion',
  testing:
    'compruebe*|test|tests|testing|prove|verify|check that|make sure|assert|cover* with|coverage|prueba*|comprueba*|comprobar|verifica*|asegura*|cobertura',
  document:
    'document (the|how|that|this|it|our|your|all)|documentation|documentacion|documenta|documentar|documentalo|in the docs|en los docs|write down|write up|in writing|explain .. (to|in)|readme|manual|guide|tutorial|instructions|changelog|how to|documenta*|por escrito|guia|instrucciones|explicale|explica .. (a|como)',

  // Objects.
  screen:
    'page|screen|view|panel|dashboard|menu|sidebar|header|footer|banner|button|dialog|modal|popup|list|table|grid|card|gallery|calendar|map|chart|graph|timeline|website|web|app|form factor|pagina|pantalla|vista|cabecera|pie de pagina|boton|dialogo|ventana|lista|listado|tabla|tarjeta|galeria|calendario|mapa|grafica|portada|sitio',
  component: 'react|component|hook|jsx|tsx|props|componente',
  nextRoute: 'next js|nextjs|app router|route handler|server component|server action',
  form: 'form|formulario|survey|questionnaire|sign up sheet|cuestionario|encuesta|inscripcion online|checkbox|input field|zod',
  record:
    'database|schema|column|field|record|history|log|list of past|past (orders|bookings|visits|entries|deliveries)|previous|saved|wishlist|inventory|base de datos|esquema|columna|campo|registro|historial|anteriores|guardad*|inventario|foreign key|migration|migracion|data model|modelo de datos|sql|query|consulta|index|indice',
  storeEngine:
    'many to many|one to many|relationship between|muchos a muchos|uno a muchos|relacion entre|soft delete|borrado logico|registros|drop .. table|borra* .. tabla|(old|sessions|orders) table|new table|tabla nueva|nueva tabla|database|schema|base de datos|esquema|sql|migration|migracion|foreign key|column|columna|data model|modelo de datos',
  service:
    'server|backend|service|job|worker|queue|cron|webhook|middleware|business logic|integration|broker|servidor|servicio|tarea programada|cola|logica de negocio|integracion',
  consumer:
    'api|endpoint|rest|graphql|sdk|public interface|other (programs|apps|systems|companies)|third (party|parties)|partner*|external (program|app|system)|accounting (program|software)|mobile app|otros (programas|sistemas)|otras (aplicaciones|apps)|terceros|socios externos|programa de contabilidad|app movil|proveedores externos',
  pull: 'pull|read|query|fetch|consume|access|connect to|consultar|leer|obtener|acceder|conectarse',
  library:
    'library|libraries|package|dependency|dependencies|framework|sdk|plugin|orm|node version|version of|major version|latest version|new version of|licen[sc]e|libreria*|paquete|dependencia|version (nueva|mayor|ultima)|ultima (version|major)|nueva version (del|de la)',
  libraryName: 'reliable|trustworthy|maintained|de fiar|fiable|mantenid*|license|licencia',
  secret:
    'api key|secret|credential|password .. (code|repository|repo|committed|file)|(committed|pushed|leaked|hardcoded) .. (password|key|token|file)|private key|access token|env file|dotenv|environment variable|clave|secreto|credencial*|contrasena .. (codigo|repositorio|archivo)|(subi*|filtr*) .. (contrasena|clave|token)|variables de entorno',
  signin:
    'log in|login|sign in|signin|sign up|signup|registration|account creation|inicio de sesion|iniciar sesion|registro de usuarios|autenticacion|authentication',
  money:
    'payment|pay|checkout|deposit|refund|invoice|billing|subscription|credit|pago|pagar|cobro|fianza|reembolso|factura|suscripcion|saldo',
  changeSet:
    'pull request|merge request|pr|diff|branch|commit|changes|what .. (pushed|wrote|changed|did)|before .. (merge|main|master)|rama|cambios|lo que .. (subio|hizo|escribio|cambio)|antes de (mergear|fusionar|que entre)',
  commitText:
    'commit message|message for .. commit|(title|description) .. (pull request|merge request|pr)|(pull request|pr) (title|description)|branch name|mensaje (de|del) commit|texto del commit|(titulo|descripcion) .. (pull request|pr)|nombre de (la )?rama',
  gitChore: 'rebase|squash|merge conflict|conflictos? de merge|cherry pick',
  bigWork: 'feature|module|epic|project|system|work|functionality|funcionalidad|modulo|epica|proyecto|trabajo',
  pieces: 'pieces|parts|chunks|tasks|subtasks|steps|increments|trozos|partes|piezas|tareas|pasos|entregas',
  huge: 'huge|enormous|too (big|large)|massive|one by one|enorme|muy grande|demasiado grande|por separado|una a una|uno a uno',
  idea: 'idea|vague|rough|some kind of|something like|not sure what|concept|notion|requirements|user stories|acceptance criteria|needs|scope|have to do|must do|vaga|algo (como|de|para)|algun tipo de|requisitos|historias de usuario|criterios de aceptacion|alcance|necesidades|tiene que hacer|debe hacer',
  audience:
    'who will (use|buy)|who .. (use|is it for)|target (users|audience)|personas of|user (research|interviews|needs)|interview|usability|quien (va a usar|usa|usara)|quien (lo|la) (va a usar|usa|usara)|para quien|para que lo|usuarios objetivo|entrevista*|usabilidad',
  types:
    'typescript|type|types|typing|any .. type*|any .. tipos|(the|all|los) any|any del|generics|strict mode|tsconfig|tipo|tipos|tipado',
  typeFix: 'loose|strict*|tighten|properly|error*|complain*|flojo*|aprieta*|estrict*|queja*|bien tipad*|type safe*',
  code: 'module|function|class|method|file|logic|rules|calculation|algorithm|controller|helper|code|codebase|copies|modulo|funcion|clase|metodo|archivo|logica|reglas|calculo|algoritmo|codigo|copias',
  arch: 'architecture|structure|stack|monolith|microservice|broker|directly|straight into|approach|provider|framework|database|boundaries|arquitectura|estructura|monolito|microservicio|directamente|enfoque|proveedor|limites',
  order:
    'first|priority|priorit*|order of|roadmap|milestone|phase|timeline|calendar of|sprint|backlog|deadline|until|primero|prioridad|prioriza*|hoja de ruta|hito|fase|cronograma|plazo|hasta',
  threats:
    'risk*|riesgo*|threat|attack*|abuse*|attacker|ill intentioned|malicious|go wrong|misuse|amenaza|atac*|abusar|abuso|mal intencionad*|malintencionad*|salir mal|uso indebido|stride',
  securityWord: 'security|secure|vulnerab*|seguridad|segur[oa]s?|insegur*',
  finding:
    'fkr sec|scanner (flagged|found|reported)|escaner|reported (xss|csrf)|(patch|parchea*|corrige) .. (xss|csrf|cve|injection|inyeccion)|vulnerab*|cve|pentest*|security (hole|finding|flaw|advisory|patch)|agujero|hallazgo de seguridad|fallo de seguridad|parche de seguridad|ghsa',
  audit:
    'asvs|owasp|security (review|audit)|(audit|review) .. security|(auditoria|revision) de seguridad|(audita*|revisa*) .. seguridad',

  // Qualities.
  slow: 'slow*|sluggish|lag|laggy|takes (forever|ages|too long)|takes .. (seconds|minutes|hours)|too long|forever|performance|latency|p9[59]|bottleneck|throughput|memory|cpu|heavy|seq(uential)? scan|millions? of (rows|records)|optimi[sz]e|speed up|faster|lent[oa]*|tarda*|demora*|eternidad|rendimiento|cuello de botella|pesa*|pesad*|mas rapid*|acelera*|millones de (filas|registros)|varios minutos|un monton',
  smallScreen:
    'on mobile|on (a|my|the) phone|small phone|phone screen|mobile (screen|layout)|mobile friendly|en (el|mi|un|su) (movil|celular|telefono)|en (moviles|celulares|telefonos)|handset|smartphone|tablet|ipad|small screen|narrow screen|one thumb|viewport|responsive|telefono pequeno|pantalla pequena|pantalla estrecha|con el pulgar|en la tablet',
  mobileData: 'mobile data|datos moviles',
  access:
    'accessib*|accesib*|a11y|wcag|aria|screen reader|keyboard|blind|deaf|low vision|color blind|colou?rblind|contrast|unreadable|illegible|hard to (read|see)|too (small|faint|light) to (read|see)|lector de pantalla|teclado|ciego|sordo|daltoni*|contraste|ilegible|no se (lee|ve)|cuesta leer|letra (pequena|muy)',
  attack:
    'any (file|type of file)|cualquier (archivo|fichero|tipo de)|untrusted|datos no confiables|user input|signature|firma del|another (user|account|tenant|customer|company|member)|someone else|other people|without (permission|authori[sz]ation|paying)|unauthori[sz]ed|bypass|steal|spoof|forge|guess .. password|brute force|injection|xss|csrf|only .. (can|may|should be able)|not be able to (change|see|edit|delete)|managed to (open|see|access|change)|otr[oa] (usuario|cuenta|inquilino|cliente|empresa|socio)|de otr[oa]|sin (permiso|autorizacion|pagar)|solo .. (puede*|pueda*)|no pueda* (cambiar|ver|editar|borrar)|logro (abrir|ver|acceder)|adivinar|fuerza bruta|inyeccion|suplanta*|sanitiz*|sanear|encrypt*|cifra*|hash*|rate limit|limit* .. attempts|limita* .. intentos',
  guard:
    'is fixed|now fixed|never (comes|come) back|never happens again|again|stays? fixed|come back|regression|so .. cannot .. that way|no vuelva|otra vez|de nuevo|que no se repita|vuelve a (pasar|fallar|ocurrir)|de regresion|already fixed|ya (arreglad|corregid)*',
  browser:
    'browser|end to end|e2e|playwright|cypress|selenium|journey|whole flow|full flow|user flow|recorrido|navegador|de principio a fin|flujo (completo|de usuario)',
  together:
    'together|integration test|real (database|server|service)|between .. services|agree|contract test|juntos|entre si|base de datos real|pruebas de integracion|coinciden|cuadran',
  unit: 'unit test|pruebas? unitaria|coverage|cobertura|jest|vitest|pytest',
  duplicate:
    'duplicated|repeated code|copy paste|copies|three times|codigo (repetido|duplicado)|copiad*|copias|repite la logica',
  look: 'look|looks|appearance|style|styling|visual|dated|modern*|fresh*|ugly|prettier|nicer|colou?r|theme|dark mode|spacing|typograph*|aspecto|apariencia|estilo|diseno|anticuad*|modern*|fe[oa]|bonit*|color|verde|azul|roj[oa]|tema|modo oscuro|tipografia',
  mockup:
    'mockup|wireframe|sketch|prototype|design we (signed|approved|agreed)|figma|boceto|maqueta|prototipo|diseno (aprobado|firmado)',
  consistency:
    'design system|design token|consistent|consistency|same (style|colou?r|look)|(different|distinct) .. (colou?r|style|green|font)|component library|style guide|sistema de diseno|consistente|tod[oa]s igual*|mismo (estilo|color)|distinto|componentes (reutilizables|compartidos)|shared components|reusable .. component',
  stories: 'user stories|acceptance criteria|requirements|historias de usuario|criterios de aceptacion|requisitos',
  backlog: 'roadmap|backlog|milestone|critical path|hoja de ruta|hito*|ruta critica',
  widget:
    'carousel|carrusel|drag and drop|arrastrar|spinner|loading indicator|indicador de carga|dropdown|desplegable|autocomplete|autocompletar|tooltip|infinite scroll',
} as const;

export type ClassName = keyof typeof CLASSES;

export interface Rule {
  skill: string;
  /** Every one of these classes is needed: an action with its object, or a quality that speaks for itself. */
  all: readonly ClassName[];
  /** At least one of these too. */
  any?: readonly ClassName[];
  not?: readonly ClassName[];
  points: number;
}

const r = (skill: string, points: number, all: ClassName[], any?: ClassName[], not?: ClassName[]): Rule => ({
  skill,
  points,
  all,
  ...(any ? { any } : {}),
  ...(not ? { not } : {}),
});

/**
 * 8: the action and its object, the primary skill. 5-6: a quality that speaks for itself. 3: the general skill
 * of an area, when only the area is clear.
 */
export const RULES: readonly Rule[] = [
  // Nouns that name their own method: they select without an action verb.
  r('database-design', 6, ['storeEngine'], undefined, ['secret', 'library']),
  r('api-design', 6, ['consumer'], undefined, ['secret']),
  r('secure-form', 6, ['form']),
  r('frontend-development', 6, ['widget']),
  r('dependency-audit', 5, ['library']),
  r('requirements-analysis', 8, ['stories']),
  r('project-planning', 8, ['backlog']),
  r('threat-modeling', 8, ['threats', 'securityWord']),
  r('database-design', 5, ['keepVerb'], undefined, ['secret']),
  r('ts-strict-change', 8, ['types', 'edit']),
  r('code-review', 9, ['review', 'changeSet'], undefined, ['commitText']),
  r('git-workflow', 9, ['commitText']),
  r('git-workflow', 8, ['gitChore']),
  r('task-decomposition', 9, ['split'], ['pieces', 'huge'], ['code']),
  r('task-decomposition', 8, ['split', 'bigWork'], ['pieces', 'huge']),
  r('requirements-analysis', 8, ['define', 'idea']),
  r('requirements-analysis', 6, ['idea'], ['bigWork', 'screen']),
  r('ux-research', 9, ['audience']),
  r('project-planning', 8, ['order'], ['decide', 'build', 'bigWork', 'deliver']),
  r('release-management', 9, ['deliver'], undefined, ['build', 'automate']),
  r('release-management', 6, ['deliver', 'write']),
  r('dependency-audit', 9, ['library', 'adopt']),
  r('dependency-audit', 8, ['libraryName', 'adopt']),
  r('threat-modeling', 9, ['threats', 'analyse']),
  r('threat-modeling', 7, ['analyse', 'securityWord']),
  r('asvs-l2-review', 9, ['audit']),
  r('vulnerability-remediation', 9, ['finding'], undefined, ['analyse', 'review']),
  r('integration-testing', 10, ['together'], ['testing', 'build', 'write']),
  r('e2e-testing', 10, ['browser', 'testing']),
  r('e2e-testing', 9, ['browser', 'automate']),
  r('regression-testing', 8, ['guard'], ['failure', 'misbehaviour']),
  r('regression-testing', 10, ['guard'], ['testing', 'build', 'write']),
  r('write-tests', 8, ['testing', 'code']),
  r('write-tests', 8, ['unit']),
  r('write-tests', 6, ['testing', 'build']),
  r('technical-writing', 8, ['document'], undefined, ['commitText']),
  r('ts-strict-change', 9, ['types', 'typeFix']),
  r('code-refactoring', 9, ['tidy']),
  r('code-refactoring', 9, ['extract', 'code']),
  r('code-refactoring', 8, ['duplicate']),
  r('architecture-design', 9, ['decide', 'arch']),
  r('secrets-management', 9, ['secret']),
  r('secure-coding', 8, ['attack']),
  r('secure-coding', 5, ['money', 'build']),
  r('performance-optimization', 8, ['slow']),
  r('accessibility', 8, ['access']),
  r('responsive-design', 8, ['smallScreen'], undefined, ['mobileData']),
  r('design-system', 8, ['consistency']),
  r('ui-design', 8, ['mockup'], ['define', 'write', 'review', 'decide']),
  r('ui-design', 6, ['mockup', 'build'], undefined, ['record']),
  r('ui-design', 6, ['look'], ['screen', 'build', 'component']),
  r('next-route', 8, ['nextRoute']),
  r('react-component', 8, ['component'], ['build', 'write', 'extract']),
  r('secure-form', 8, ['form'], ['build', 'keepVerb', 'write']),
  r('api-design', 8, ['consumer'], ['build', 'pull', 'keepVerb']),
  r('database-design', 8, ['keepVerb'], ['record', 'build', 'screen', 'money'], ['secret']),
  r('database-design', 7, ['storeEngine'], ['build', 'edit', 'adopt', 'keepVerb']),
  r('database-design', 5, ['record', 'build'], undefined, ['mockup']),
  r('backend-development', 8, ['automate'], ['build', 'record', 'money', 'service', 'consumer', 'prevent']),
  r('backend-development', 6, ['automate']),
  r('backend-development', 8, ['prevent'], ['build', 'keepVerb', 'money', 'service']),
  r('backend-development', 6, ['service', 'build']),
  r('frontend-development', 3, ['screen', 'build']),
  r('frontend-development', 6, ['mockup', 'build']),
];

/**
 * What a skill is mostly about. An `activity` says what is done to the code (document it, test it, review it):
 * when it leads, the subject skills of the thing being documented or tested are redundant.
 */
export const ACTIVITIES: ReadonlySet<string> = new Set([
  'technical-writing',
  'write-tests',
  'e2e-testing',
  'integration-testing',
  'regression-testing',
  'code-review',
  'code-refactoring',
  'git-workflow',
  'release-management',
  'task-decomposition',
  'project-planning',
  'asvs-l2-review',
  'threat-modeling',
  'requirements-analysis',
  'ux-research',
]);

/** A skill that decided on its own makes these redundant when it has at least as much evidence. */
export const COVERS: Record<string, readonly string[]> = {
  accessibility: ['ui-design', 'frontend-development', 'design-system'],
  'responsive-design': ['ui-design', 'accessibility'],
  'performance-optimization': [
    'backend-development',
    'database-design',
    'frontend-development',
    'responsive-design',
    'api-design',
    'ui-design',
  ],
  'dependency-audit': [
    'react-component',
    'frontend-development',
    'backend-development',
    'database-design',
    'accessibility',
    'secure-coding',
  ],
  'secrets-management': ['backend-development', 'api-design', 'debugging', 'database-design'],
  'design-system': ['frontend-development', 'ui-design', 'react-component', 'accessibility'],
  'ui-design': ['frontend-development'],
  'react-component': ['frontend-development'],
  'next-route': ['frontend-development', 'backend-development'],
  'secure-form': ['database-design'],
  'ts-strict-change': ['code-refactoring'],
  'vulnerability-remediation': ['debugging'],
};

/** A narrower skill replaces the general one whatever their points. */
export const SPECIALISES: Record<string, readonly string[]> = {
  'e2e-testing': ['write-tests', 'integration-testing'],
  'integration-testing': ['write-tests'],
  'regression-testing': ['write-tests'],
  'asvs-l2-review': ['code-review'],
};

/** Skills that usually go with another one while something is being built. */
export const GOES_WITH: Record<string, readonly string[]> = {
  'secure-form': ['accessibility', 'frontend-development'],
  'vulnerability-remediation': ['secure-coding'],
  'react-component': ['accessibility'],
  'responsive-design': ['frontend-development'],
  'api-design': ['backend-development'],
};
