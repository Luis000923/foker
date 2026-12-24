/**
 * Data of the skill selection (ADR-058): the vocabulary of each included skill and the relations between
 * skills. Extending what the engine understands is a change here and nowhere else.
 *
 * A term is a list of words matched on the folded request. `*` ends a stem, `..` allows up to three words in
 * between, and a plain word also matches its plural. `sure` terms decide on their own; `some` terms need
 * company. Terms are general vocabulary of a domain, never a phrase taken from one evaluation request.
 */
export interface Entry {
  sure?: string;
  some?: string;
}

export const LEXICON: Record<string, Entry> = {
  debugging: {
    sure: 'bug|crash*|exception|stack trace|traceback|root cause|regression|not working|does not work|doesnt work|stopped working|no funciona*|dejo de funcionar|ya no funciona*|causa raiz|segfault|deadlock|memory leak|fuga de memoria|infinite loop|bucle infinito|blank screen|white screen|pantalla en blanco|timeout|error 500|error 404|status 500|unexpected|inesperad*|sale* mal|sale* .. mal|calcul* mal|mal calculad*|(muestra*|marca*) .. (mal|incorrect*)|(shows|returns|gets) .. (wrong|incorrect|earlier|later)|one day (earlier|later)|un dia (antes|despues)|for some (users|customers|people)|a (algunos|algunas) (usuarios|clientes|personas)|no (me|le|nos|les) llega*|no (llega*|aparece*|guarda*|actualiza*|envia*|responde*|abre*)|never (arriv*|sent|show*|load*)|(do not|does not|doesnt|dont|did not) (receive|get|arrive|show|save|load|update|send|open)|stopped (send|work|show|load|sav|respond)*|wrong result|resultado incorrecto|flaky|intermitent*|intermittent*',
    some: 'error|fail*|falla*|fallo|broken|roto|rota|wrong|incorrect*|mal|sometimes|a veces|randomly|suddenly|de repente|since yesterday|since the update|desde ayer|desde la actualizacion|twice|dos veces|disappear*|desaparec*|missing|se pierde*|lost|stuck|atascad*|never arriv*|not arriv*|no llega*|not show*|no aparece*|no muestra*|not sav*|no guarda*|not load*|no carga*|no longer|ya no|instead of|en vez de',
  },
  'performance-optimization': {
    sure: 'slow|slower|slowly|lent*|latency|latencia|performance|rendimiento|bottleneck|cuello de botella|tarda*|demora*|takes forever|too long|speed up|faster|mas rapid*|acelerar|acelera|optimize load*|load time|tiempo de carga|memory usage|consumo de memoria|cpu usage|high cpu|out of memory|bundle size|too heavy|pesad*|n+1|cache hit|throughput|lag|laggy|freez*|se congela*|se traba*|se cuelga*|hangs|sluggish|unresponsive',
    some: 'cach*|heavy|seconds|segundos|minutes|minutos|large dataset|muchos datos|at scale|escala',
  },
  accessibility: {
    sure: 'accessib*|accesib*|a11y|wcag|aria|screen reader*|lector de pantalla|lectores de pantalla|keyboard navigation|keyboard only|with the keyboard|con el teclado|navegacion por teclado|tab order|orden de tabulacion|focus indicator|color contrast|contraste|alt text|texto alternativo|color blind|colorblind|daltoni*|blind|ciegos|ciegas|ciego|deaf|sordo*|low vision|baja vision|motor impairment|discapacidad*|disabilit*|subtitles|captions|subtitulos',
    some: 'keyboard|teclado|focus|foco|contrast|older people|personas mayores|too small to read|font size|tamano de letra|letra pequena|hard to read|dificil de leer|no se lee',
  },
  'responsive-design': {
    sure: 'responsive|small screen*|narrow screen*|pantallas pequenas|pantalla pequena|on mobile|on phones|on a phone|on my phone|en el movil|en moviles|en el celular|en celulares|en el telefono|en la tablet|en tablets|viewport|breakpoint*|media quer*|portrait|landscape mode|horizontal scroll|scroll horizontal|desktop and mobile|movil y escritorio',
    some: 'mobile|movil|moviles|celular|phone|tablet|tableta|ipad|layout|stack* vertically|columns|columnas|overflow*|se sale|se desborda|cortad*|cut off|wrap*|squash*|apretad*|amontonad*|overlap*|encima|solapa*|tapa*',
  },
  'ui-design': {
    sure: 'mockup|wireframe|prototype|prototipo|maqueta|redesign|redisen*|look and feel|visual design|diseno visual|visual hierarchy|jerarquia visual|dark mode|modo oscuro|dark theme|tema oscuro|look nicer|looks ugly|se ve feo|mas bonit*|prettier|look better|se vea mejor|layout of the new|design the screen|disena la pantalla',
    some: 'design|disena*|diseno|look|looks|style|styling|estilo*|colour*|color|colores|spacing|espaciado|typograph*|tipograf*|font|fuente|icon|icono*|animation|animacion*|theme|tema|ugly|feo|hero section|landing|aligned|alineado|alinear|align|desalinead*|misaligned',
  },
  'design-system': {
    sure: 'reusable .. component*|shared .. token*|unify .. style*|unify .. button*|unifica .. estilo*|unifica .. botones|design system|sistema de diseno|design token*|tokens de diseno|component library|libreria de componentes|biblioteca de componentes|shared component*|componentes compartidos|reusable component*|componentes reutilizables|style guide|guia de estilos|theming|consistent button*|consistent styl*|unify .. styl*|unificar .. estilos|same style everywhere|mismo estilo en todas',
    some: 'consistent|consisten*|consistency|palette|paleta|variables css|css variables|tailwind config',
  },
  'frontend-development': {
    sure: 'carousel|carrusel|infinite scroll|drag and drop|arrastrar|dropdown|desplegable|tooltip|autocomplete|autocompletar|loading indicator|indicador de carga|front end|frontend|client side|lado del cliente|single page app|css grid|flexbox|browser rendering',
    some: 'page|pagina|screen|pantalla|view|vista|modal|sidebar|barra lateral|navbar|menu|header|footer|toast|spinner|loading state|empty state|pestana|wizard|stepper|click*|clic',
  },
  'react-component': {
    sure: 'react component|componente react|componente de react|jsx|tsx component|react hook|usestate|useeffect|custom hook|hook personalizado|props',
    some: 'react|component|componente|re render*',
  },
  'next-route': {
    sure: 'next js|nextjs|app router|route handler|server component|server action|getserversideprops|next route|ruta de next',
  },
  'secure-form': {
    sure: 'contact form|formulario de contacto|signup form|registration form|formulario de registro|login form|formulario de inicio|checkout form|zod|form validation|validacion del formulario|validacion de formulario*',
    some: 'form|formulario*|field|campo*|validat*|valida|validar|validacion|required input|submit button|boton de enviar',
  },
  'secure-coding': {
    sure: 'another user*|other user*|otro usuario*|otros usuarios|hashed|hashing|hashea*|plain text|texto plano|only administrators|only admins|only managers|solo los administradores|solo administradores|limit .. attempts|limita* .. intentos|sql injection|inyeccion sql|sanitiz*|sanear|escape user input|xss|csrf|ssrf|path traversal|brute force|fuerza bruta|rate limit*|limitar intentos|limite de intentos|authori[sz]ation check*|control de acceso|access control|hash .. password*|hashear|cifrar|encrypt*|harden*|endurecer|security headers|cabeceras de seguridad|content security policy|untrusted input|datos no confiables|impersonat*|suplantar|hijack*|secuestr*|tamper*|manipular .. precio|guess .. password*|adivinar|unauthori[sz]ed|sin autorizacion|sin permiso|without permission|only .. can see|solo .. pueda ver|webhook signature|firma del webhook|someone could|alguien podria|cualquiera puede|anyone can',
    some: 'security|secure|seguridad|segura|seguro|attacker*|atacante*|hacker*|hack*|malicious|malicios*|permission*|permisos|roles|admin only|solo administradores|private|privad*|personal data|datos personales|session|sesion|cookie*|jwt|token|upload*|subida de archivos',
  },
  'vulnerability-remediation': {
    sure: 'vulnerab*|cve|security finding*|hallazgo de seguridad|pentest*|security audit found|la auditoria encontro|security hole|agujero de seguridad|fallo de seguridad|brecha|security patch|parche de seguridad|exploit*|ghsa|fkr sec',
    some: 'patch|parche|advisory|reported .. security|reportaron .. seguridad|scanner|escaner',
  },
  'secrets-management': {
    sure: 'database password|contrasena de la base|(committed|pushed|subio|subido) .. (password|contrasena|key|clave|token)|api key*|apikey*|secret key*|client secret|secrets|secretos|credential*|credencial*|private key*|clave privada|access token*|clave de api|claves de api|env file|archivo env|dotenv|environment variable*|variables de entorno|hardcoded password*|contrasena en el codigo|password in the code|leaked key|clave filtrada|rotate .. key*|rotar .. clave*|vault',
    some: 'secret|secreto|leak*|filtrad*|filtro|committed|subio al repo|pushed to github|connection string|cadena de conexion|smtp password',
  },
  'threat-modeling': {
    sure: 'security risk*|riesgo* de seguridad|threat model*|modelo de amenaza*|modelado de amenazas|stride|attack surface|superficie de ataque|trust boundar*|fronteras de confianza|abuse case*|casos de abuso|what could go wrong security|que riesgos de seguridad|security risks of|riesgos de seguridad',
    some: 'threat*|amenaza*|riesgo*|risk*|third party integration|integracion con terceros|multi tenant|multiinquilino',
  },
  'asvs-l2-review': {
    sure: 'asvs|owasp|security review|revision de seguridad|security audit|auditoria de seguridad|audit .. security|audita .. seguridad|review .. security|revisa .. seguridad|compliance check',
  },
  'database-design': {
    sure: '(drop|delete|remove|borra*|elimina*) .. (table|tabla)|database|base de datos|schema|esquema de datos|migration*|migracion*|data model|modelo de datos|foreign key|clave foranea|primary key|primary index|indice*|db table|nueva tabla|tabla nueva|add .. column|nueva columna|columna|normali[sz]*|sql query|consulta sql|postgres*|mysql|sqlite|mongodb|prisma|relationship between|relacion entre|one to many|many to many|uno a muchos|muchos a muchos|soft delete|borrado logico|backfill',
    some: 'query|queries|consultas|table|tabla|nombre|telefono|phone number|direccion|address|date of|fecha de|a cada|to each|to every|for each|para cada|record*|registro*|persist*|store|storing|guardar|almacenar|save|field on|campo en|attribute|atributo|category|categoria*|history of|historial|keep track|llevar registro|rows|filas|entity|entidad*',
  },
  'api-design': {
    sure: '(partner|other|third party) .. can (query|read|access|consume|call)|(socios|otros|otras|terceros) .. (consultar|consulten|accedan|lean|consuman)|query our|consultar nuestro*|api|endpoint*|rest api|graphql|openapi|swagger|webhook*|api contract|contrato de la api|public api|api publica|pagination contract|api version*|versionar la api|status codes|codigos de estado|request body|response format|formato de respuesta|idempoten*|sdk',
    some: 'resource*|recurso*|payload|json response|other (apps|companies|systems)|third parties|terceros|otras empresas|otros sistemas|otras aplicaciones|integrate with us|integrarse con nosotros|expose|exponer|expon*|consume*|consult*|service for|servicio para',
  },
  'backend-development': {
    sure: 'sync*|sincroniz*|back end|backend|server side|lado del servidor|cron*|scheduled job|background job|tarea programada|trabajo en segundo plano|queue|cola de mensajes|worker|microservice*|microservicio*|middleware|business logic|logica de negocio',
    some: 'monthly|mensual|al cerrar el mes|end of the month|end of month|server|servidor|service|servicio|send .. email*|enviar .. correo*|envia* .. correo*|send .. notification*|enviar .. notificacion*|every night|cada noche|every day|cada dia|weekly|semanal*|automaticamente|automatically|import .. csv|export .. (csv|excel|pdf)|generate .. (pdf|report|invoice)|genera* .. (pdf|informe|factura)|calculate|calcula*|integration with|integracion con|sync*|sincroniz*',
  },
  'dependency-audit': {
    sure: 'bump .. (version|package|library|framework)|dependenc*|latest version|ultima version|npm package*|paquetes npm|third party librar*|librerias de terceros|outdated|desactualizad*|package json|lockfile|lock file|typosquat*|license of|licencias de las|npm audit|upgrade .. (version|library|package|framework)|actualiza* .. (version|libreria|paquete|framework)|add .. library|anadir .. libreria|install .. package|instala* .. paquete',
    some: 'library|libreria*|package|paquete*|upgrade|node version|version de node|plugin',
  },
  'code-refactoring': {
    sure: 'refactor*|cleanup|clean up|limpiar el codigo|duplicat* code|codigo duplicado|duplicated|repeated logic|logica repetida|dead code|codigo muerto|unused code|codigo sin usar|technical debt|deuda tecnica|spaghetti|readability|legibilidad|too long function|funcion demasiado larga|split .. (file|function|class|module|component)|separa* .. (archivo|funcion|clase|modulo|componente)|extract .. (function|class|module|method|logic)|extrae* .. (funcion|clase|modulo|metodo|logica)|move .. (out of|into|to a separate|to a new|to a shared)|mueve .. (fuera|a un archivo|a un modulo|del componente)|rename|renombr*|reorgani[sz]*|reorganiza*|simplify|simplific*|without changing behaviou?r|sin cambiar el comportamiento|decouple|desacoplar',
    some: 'messy|enredad*|hard to maintain|dificil de mantener|cleaner|mas limpio|consolidate|unificar',
  },
  'ts-strict-change': {
    sure: 'any .. type*|any .. tipos|typescript|type error*|errores de tipos|strict mode|tsconfig|type safety|tipado|any type|tipos any|generics|genericos|d ts',
    some: 'types|tipos|interface type',
  },
  'write-tests': {
    sure: 'unit test*|pruebas unitarias|add .. tests|write .. tests|anad* .. pruebas|escrib* .. pruebas|test coverage|cobertura|automated tests|pruebas automaticas|pruebas automatizadas|vitest|jest|pytest|tdd|with tests|con pruebas',
    some: 'test|tests|testing|prueba|pruebas|verify that|comprueba que|assert*|mock*',
  },
  'e2e-testing': {
    sure: 'real browser|navegador real|(automate|automatiza*) .. (journey|flow|recorrido|flujo)|e2e|end to end|de principio a fin|de extremo a extremo|playwright|cypress|selenium|user journey*|flujo de usuario|user flow*|browser test*|pruebas en el navegador|acceptance test*|pruebas de aceptacion|smoke test*',
    some: 'whole flow|flujo completo|full flow|clicking through|recorrido',
  },
  'integration-testing': {
    sure: 'integration test*|pruebas de integracion|test .. together|probar .. juntos|contract test*|against a real database|contra una base de datos real',
    some: 'modules together|modulos juntos|between services|entre servicios',
  },
  'regression-testing': {
    sure: 'never (comes back|come back|happens again)|not come back|regression test*|prueba de regresion|pruebas de regresion|does not (come back|happen again)|doesnt (come back|happen again)|never happens again|no vuelva a (pasar|ocurrir|fallar|romperse)|que no se repita|test for the bug|test that reproduces|prueba que reproduzca',
    some: 'already fixed|ya arreglad*|ya corregid*|we fixed|arreglamos',
  },
  'code-review': {
    sure: 'code review|revision de codigo|pull request review|review .. (pr|pull request|diff|changes|commit|branch|code)|revisa* .. (pr|pull request|diff|cambios|commit|rama|codigo)|second pair of eyes|before merging|antes de mergear|antes de fusionar|look over .. (code|changes)',
    some: 'review|revisa|revisar|feedback on',
  },
  'git-workflow': {
    sure: 'commit message*|mensaje de commit|write .. commit|pull request description|descripcion del pull request|descripcion del pr|branch name*|nombre de la rama|squash|rebase|conventional commit*|merge conflict*|conflicto* de merge|split .. commits',
    some: 'commit*|branch|rama|pull request|git',
  },
  'technical-writing': {
    sure: 'readme|documentation|documentacion|document the|documenta*|changelog|write .. (guide|manual|tutorial|docs)|escrib* .. (guia|manual|tutorial)|redacta* .. (guia|manual|documento)|user manual|manual de usuario|install* guide|guia de instalacion|adr|onboarding (doc|guide)|api docs|docstring*|jsdoc',
    some: 'docs|guide|guia|manual|tutorial|instructions|instrucciones|explain .. how to|explica .. como',
  },
  'release-management': {
    sure: 'release|releases|publicar la version|publish .. version|new version|nueva version|version notes|notas de version|release notes|runbook|go live|salir a produccion|pasar a produccion|ship .. to production|deploy* .. production|desplegar .. produccion|hand* off|entrega al cliente|rollback plan|plan de rollback|launch checklist|checklist de lanzamiento|tag .. version|version #',
    some: 'deploy*|desplieg*|desplegar|production|produccion|lanzamiento|launch|ship',
  },
  'architecture-design': {
    sure: 'architecture|arquitectura|tech stack|stack tecnologico|which (database|framework|language|stack|technology)|que (base de datos|framework|lenguaje|tecnologia) (usar|conviene|elegir)|monolith|monolito|microservices or|module boundar*|limites entre modulos|system design|diseno del sistema|architectural decision|decision de arquitectura|choose between|elegir entre|scal* to|escalar a',
    some: 'modules|modulos|structure the project|estructura del proyecto|trade off*|pros and cons|ventajas y desventajas',
  },
  'requirements-analysis': {
    sure: 'requirement*|requisitos|user stor*|historias de usuario|acceptance criteria|criterios de aceptacion|specification|especificacion|define the scope|definir el alcance|what (should|do) .. need|que necesita* .. tener|mvp',
    some: 'scope|alcance|stakeholder*|needs|necesidades',
  },
  'project-planning': {
    sure: 'roadmap|hoja de ruta|milestone*|hitos|backlog|sprint*|critical path|ruta critica|prioriti[sz]e .. (tasks|features|work)|prioriza* .. (tareas|funciones|trabajo)|project plan|plan del proyecto|in what order|en que orden|timeline|cronograma',
    some: 'plan|planning|planifica*|schedule of work|fases|phases',
  },
  'task-decomposition': {
    sure: 'break .. into (tasks|steps|pieces)|split .. into tasks|divid* .. en (tareas|pasos|partes)|subtasks|subtareas|too big for one task|demasiado grande para una tarea|decompose|descompon*',
  },
  'ux-research': {
    sure: '(interview|survey) .. (user|customer|client|owner|people)|(entrevista*|encuesta*) .. (usuarios|clientes|duenos|personas)|user research|investigacion de usuarios|user interview*|entrevistas (a|con) usuarios|persona*s of our users|usability|usabilidad|user needs|necesidades de los usuarios|competitor*|competidores|customer journey map',
    some: 'what users want|que quieren los usuarios|confusing for users|confunde a los usuarios',
  },
  'dev-commands': {
    sure: 'foker dev|/foker|developer command|comando de desarrollador',
  },
  autofoker: {
    sure: 'autofoker|/autofoker',
  },
  'foker-workflow': {
    sure: 'foker task|tarea de foker|foker workflow|flujo de foker|foker gates',
  },
};

/**
 * What a skill is mostly about. An `activity` says what is done to the code (document it, test it, review it):
 * when it clearly leads, the subject skills of the thing being documented or tested are redundant.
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
]);

/** A skill makes these redundant when both are selected and it has at least as much evidence. */
export const COVERS: Record<string, readonly string[]> = {
  accessibility: ['ui-design', 'frontend-development', 'design-system', 'responsive-design'],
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
    'accessibility',
    'secure-coding',
  ],
  'ui-design': ['frontend-development'],
  'secrets-management': ['backend-development', 'api-design', 'debugging', 'database-design'],
  'design-system': ['frontend-development', 'ui-design'],
  'react-component': ['frontend-development'],
  'e2e-testing': ['integration-testing'],
  'regression-testing': ['debugging'],
  'vulnerability-remediation': ['debugging'],
};

/** A narrower skill replaces the general one whatever their points. */
export const SPECIALISES: Record<string, readonly string[]> = {
  'e2e-testing': ['write-tests'],
  'integration-testing': ['write-tests'],
  'regression-testing': ['write-tests'],
  'asvs-l2-review': ['code-review'],
};

/** Skills that usually go with another one while something is being built; `gap` is how far below it. */
export const GOES_WITH: Record<string, readonly string[]> = {
  'secure-form': ['accessibility', 'frontend-development'],
  'vulnerability-remediation': ['secure-coding'],
  'react-component': ['accessibility'],
  'responsive-design': ['frontend-development'],
  'api-design': ['backend-development'],
};
