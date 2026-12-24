import { redactFreeText } from '@foker/policy';
import { canonicalDigest } from '../integrity/canonical.js';
import type { Area, Confidence, Finding, Severity } from './types.js';

export const AREA_CODES: Record<Area, string> = {
  frontend: 'FE',
  backend: 'BE',
  database: 'DB',
  infrastructure: 'INF',
  dependencies: 'DEP',
  seo: 'SEO',
  accessibility: 'A11Y',
};

export interface Draft {
  path: string;
  line?: number;
  evidence: string;
  auto_fixable?: boolean;
  severity?: Severity;
  confidence?: Confidence;
  /** Specific instruction when the rule's generic one can be completed. */
  fix?: string;
  /** The whole element the finding is about: identifies it wherever it moves. */
  element?: string;
}

/** `[English, Spanish]`: findings are produced in English and localized once (see `i18n.ts`). */
export type Text = readonly [en: string, es: string];

export interface Rule {
  area: Area;
  n: number;
  severity: Severity;
  confidence: Confidence;
  message: Text;
  /** Why it matters, in one sentence. */
  consequence: Text;
  fix: Text;
}

export const ruleId = (rule: Pick<Rule, 'area' | 'n'>): string =>
  `PERF-${AREA_CODES[rule.area]}-${String(rule.n).padStart(3, '0')}`;

/** Evidence comes from project files: redacted, single line, bounded. */
const clean = (text: string) => redactFreeText(text.slice(0, 400)).replace(/\s+/g, ' ').trim().slice(0, 160);

export function finding(rule: Rule, draft: Draft): Finding {
  return {
    id: ruleId(rule),
    area: rule.area,
    severity: draft.severity ?? rule.severity,
    path: draft.path,
    ...(draft.line ? { line: draft.line } : {}),
    message: rule.message[0],
    consequence: rule.consequence[0],
    evidence: clean(draft.evidence),
    fix: draft.fix ?? rule.fix[0],
    ...(draft.element ? { fingerprint: canonicalDigest(draft.element.replace(/\s+/g, ' ')) } : {}),
    auto_fixable: draft.auto_fixable ?? false,
    confidence: draft.confidence ?? rule.confidence,
  };
}

const r = (
  area: Area,
  n: number,
  severity: Severity,
  confidence: Confidence,
  message: Text,
  consequence: Text,
  fix: Text,
): Rule => ({ area, n, severity, confidence, message, consequence, fix });

export const RULES = {
  heavyImage: r(
    'frontend',
    1,
    'warning',
    'high',
    ['Heavy image', 'Imagen pesada'],
    [
      'It delays the page load and costs bandwidth on every visit.',
      'Retrasa la carga de la página y gasta ancho de banda en cada visita.',
    ],
    ['Resize or recompress the image', 'Redimensiona o recomprime la imagen'],
  ),
  legacyImage: r(
    'frontend',
    2,
    'info',
    'medium',
    ['Legacy image format', 'Formato de imagen antiguo'],
    [
      'The same picture in a modern format is usually much smaller.',
      'La misma imagen en un formato moderno suele ocupar bastante menos.',
    ],
    ['Serve it as WebP or AVIF', 'Sírvela como WebP o AVIF'],
  ),
  imageSize: r(
    'frontend',
    3,
    'warning',
    'high',
    ['<img> without width and height (layout shift)', '<img> sin width ni height (salto de diseño)'],
    [
      'The page jumps when the image arrives, which hurts CLS and clicks.',
      'La página salta cuando llega la imagen, lo que empeora el CLS y provoca clics erróneos.',
    ],
    ['Declare width and height from the image file', 'Declara width y height según el archivo de imagen'],
  ),
  imageLoading: r(
    'frontend',
    4,
    'info',
    'low',
    ['<img> without a loading attribute', '<img> sin atributo loading'],
    [
      'Images outside the first screen are downloaded before they are needed.',
      'Las imágenes fuera de la primera pantalla se descargan antes de necesitarse.',
    ],
    ['Add loading="lazy" to images below the fold', 'Añade loading="lazy" a las imágenes fuera de la primera pantalla'],
  ),
  bundle: r(
    'frontend',
    5,
    'warning',
    'high',
    ['Large JavaScript or CSS bundle', 'Paquete JavaScript o CSS grande'],
    [
      'Downloading and parsing it delays the first interaction.',
      'Descargarlo y analizarlo retrasa la primera interacción.',
    ],
    ['Split the bundle or drop code', 'Divide el paquete o elimina código'],
  ),
  blockingScript: r(
    'frontend',
    6,
    'warning',
    'high',
    ['Render-blocking script in <head>', 'Script en <head> que bloquea el renderizado'],
    [
      'Nothing is painted until the script has been downloaded and run.',
      'No se pinta nada hasta que el script se descarga y se ejecuta.',
    ],
    ['Add defer or async, or move it to the end of <body>', 'Añade defer o async, o muévelo al final de <body>'],
  ),
  fontDisplay: r(
    'frontend',
    7,
    'warning',
    'high',
    ['@font-face without font-display', '@font-face sin font-display'],
    [
      'Text can stay invisible while the font downloads.',
      'El texto puede quedar invisible mientras se descarga la fuente.',
    ],
    ['Add font-display: swap', 'Añade font-display: swap'],
  ),
  fontFiles: r(
    'frontend',
    8,
    'info',
    'medium',
    ['Too many or legacy font files', 'Demasiados archivos de fuentes o en formato antiguo'],
    [
      'Every extra or uncompressed font adds download weight.',
      'Cada fuente de más o sin comprimir añade peso a la descarga.',
    ],
    ['Keep few WOFF2 files', 'Conserva pocos archivos WOFF2'],
  ),
  wholeLibrary: r(
    'frontend',
    9,
    'warning',
    'high',
    ['Whole-library import', 'Importación de una librería completa'],
    [
      'The whole library can end up in the bundle for a few functions.',
      'La librería entera puede acabar en el paquete por unas pocas funciones.',
    ],
    [
      'Import only the functions used, or use a lighter library',
      'Importa solo las funciones usadas o usa una librería más ligera',
    ],
  ),
  noopener: r(
    'frontend',
    10,
    'info',
    'high',
    ['target="_blank" link without rel="noopener"', 'Enlace con target="_blank" sin rel="noopener"'],
    [
      'In older browsers the opened page can control this one and shares its process.',
      'En navegadores antiguos la página abierta puede controlar esta y comparte su proceso.',
    ],
    ['Add rel="noopener"', 'Añade rel="noopener"'],
  ),
  awaitInLoop: r(
    'backend',
    1,
    'info',
    'low',
    ['Sequential await in a loop over I/O', 'await secuencial de E/S dentro de un bucle'],
    ['Response time grows with every item.', 'El tiempo de respuesta crece con cada elemento.'],
    [
      'Run independent calls concurrently with a bounded pool',
      'Ejecuta las llamadas independientes en paralelo con un límite de concurrencia',
    ],
  ),
  syncInHandler: r(
    'backend',
    2,
    'warning',
    'medium',
    [
      'Synchronous fs or crypto call in a request handler',
      'Llamada síncrona de fs o crypto en un manejador de peticiones',
    ],
    ['It blocks every other request while it runs.', 'Bloquea todas las demás peticiones mientras se ejecuta.'],
    ['Use the asynchronous API', 'Usa la API asíncrona'],
  ),
  noPagination: r(
    'backend',
    3,
    'info',
    'low',
    ['List query without a limit', 'Consulta de listado sin límite'],
    ['Memory and latency grow with the table.', 'La memoria y la latencia crecen con la tabla.'],
    ['Paginate the result', 'Pagina el resultado'],
  ),
  staticCache: r(
    'backend',
    4,
    'warning',
    'medium',
    ['Static assets served without cache headers', 'Archivos estáticos sin cabeceras de caché'],
    ['Browsers download or revalidate them on every visit.', 'El navegador los descarga o revalida en cada visita.'],
    ['Set maxAge', 'Define maxAge'],
  ),
  unboundedAll: r(
    'backend',
    5,
    'info',
    'low',
    ['Unbounded Promise.all over input', 'Promise.all sin límite sobre datos de entrada'],
    [
      'A large input opens that many calls at once and can exhaust the service.',
      'Una entrada grande abre esa cantidad de llamadas a la vez y puede agotar el servicio.',
    ],
    ['Limit the concurrency', 'Limita la concurrencia'],
  ),
  selectStar: r(
    'database',
    1,
    'warning',
    'high',
    ['SELECT *', 'SELECT *'],
    [
      'It reads and transfers columns nobody uses and defeats covering indexes.',
      'Lee y transfiere columnas que nadie usa e impide usar índices de cobertura.',
    ],
    ['Select only the columns used', 'Selecciona solo las columnas usadas'],
  ),
  queryInLoop: r(
    'database',
    2,
    'warning',
    'medium',
    ['Query inside a loop (N+1)', 'Consulta dentro de un bucle (N+1)'],
    [
      'One database round trip per item multiplies latency and load.',
      'Un viaje a la base de datos por elemento multiplica la latencia y la carga.',
    ],
    ['Batch it in one query', 'Agrúpalas en una sola consulta'],
  ),
  missingIndex: r(
    'database',
    3,
    'warning',
    'medium',
    ['Foreign key or filter column without index', 'Clave foránea o columna de filtro sin índice'],
    ['Joins and filters on it scan the whole table.', 'Los joins y filtros sobre ella recorren la tabla entera.'],
    ['Add an index', 'Añade un índice'],
  ),
  clientPerRequest: r(
    'database',
    4,
    'warning',
    'medium',
    ['Database client created per request', 'Cliente de base de datos creado en cada petición'],
    [
      'Each request pays a new connection and can exhaust the server limit.',
      'Cada petición paga una conexión nueva y puede agotar el límite del servidor.',
    ],
    ['Create one client and reuse it', 'Crea un solo cliente y reutilízalo'],
  ),
  singleStage: r(
    'infrastructure',
    1,
    'warning',
    'medium',
    ['Dockerfile without multi-stage build', 'Dockerfile sin compilación por etapas'],
    [
      'Build tools and sources stay in the shipped image.',
      'Las herramientas de compilación y las fuentes quedan en la imagen publicada.',
    ],
    ['Use stages', 'Usa etapas'],
  ),
  fatBase: r(
    'infrastructure',
    2,
    'info',
    'medium',
    ['Base image is not slim', 'La imagen base no es reducida'],
    [
      'It uses more storage and transfer and has more software to patch.',
      'Ocupa más almacenamiento y transferencia y trae más software que parchear.',
    ],
    ['Use a -slim or -alpine image', 'Usa una imagen -slim o -alpine'],
  ),
  noDockerignore: r(
    'infrastructure',
    3,
    'warning',
    'high',
    ['Missing .dockerignore', 'Falta .dockerignore'],
    [
      'The whole directory, including .git and local secrets, is sent to the build and can end in the image.',
      'Todo el directorio, incluidos .git y secretos locales, se envía al build y puede acabar en la imagen.',
    ],
    ['Add a .dockerignore', 'Añade un .dockerignore'],
  ),
  devDeps: r(
    'infrastructure',
    4,
    'warning',
    'medium',
    ['Development dependencies in the final image', 'Dependencias de desarrollo en la imagen final'],
    [
      'The image is larger and ships tools that production never runs.',
      'La imagen es más grande y lleva herramientas que producción nunca ejecuta.',
    ],
    [
      'Install production dependencies only in the last stage',
      'Instala solo dependencias de producción en la última etapa',
    ],
  ),
  copyOrder: r(
    'infrastructure',
    5,
    'warning',
    'high',
    ['COPY order busts the install cache', 'El orden de COPY invalida la caché de instalación'],
    [
      'Any source change reinstalls every dependency.',
      'Cualquier cambio en el código reinstala todas las dependencias.',
    ],
    ['Copy manifests, install, then copy the sources', 'Copia los manifiestos, instala y después copia las fuentes'],
  ),
  noLimits: r(
    'infrastructure',
    6,
    'info',
    'high',
    ['Compose service without resource limits', 'Servicio de Compose sin límites de recursos'],
    [
      'One service can consume all the CPU or memory of the host.',
      'Un servicio puede consumir toda la CPU o memoria del host.',
    ],
    ['Set limits', 'Define límites'],
  ),
  unusedDependency: r(
    'dependencies',
    1,
    'warning',
    'medium',
    ['Dependency declared and not referenced', 'Dependencia declarada y sin referencias'],
    [
      'It slows installs, grows the image and widens the supply chain.',
      'Ralentiza las instalaciones, engorda la imagen y amplía la cadena de suministro.',
    ],
    ['Confirm that no tool loads it, then remove it', 'Confirma que ninguna herramienta la carga y elimínala'],
  ),
  duplicatePurpose: r(
    'dependencies',
    2,
    'info',
    'medium',
    ['Several dependencies for one purpose', 'Varias dependencias para un mismo propósito'],
    [
      'Each one adds weight and a second way of doing the same thing.',
      'Cada una añade peso y una segunda forma de hacer lo mismo.',
    ],
    ['Keep one', 'Conserva una'],
  ),
  unreferencedFile: r(
    'dependencies',
    3,
    'info',
    'low',
    ['Source file that nothing imports', 'Archivo fuente que nada importa'],
    [
      'Dead code is maintained and reviewed without doing anything.',
      'El código muerto se mantiene y revisa sin hacer nada.',
    ],
    ['Confirm and remove it', 'Confírmalo y elimínalo'],
  ),
  noTitle: r(
    'seo',
    1,
    'error',
    'high',
    ['Page without <title>', 'Página sin <title>'],
    [
      'Search results, tabs and screen readers cannot name the page.',
      'Los buscadores, las pestañas y los lectores de pantalla no pueden nombrar la página.',
    ],
    ['Add a descriptive title', 'Añade un título descriptivo'],
  ),
  noDescription: r(
    'seo',
    2,
    'warning',
    'high',
    ['Page without meta description', 'Página sin meta description'],
    ['Search engines invent the snippet, often badly.', 'El buscador inventa el resumen, a menudo mal.'],
    ['Add a meta description', 'Añade una meta description'],
  ),
  noLang: r(
    'seo',
    3,
    'warning',
    'high',
    ['<html> without lang', '<html> sin lang'],
    [
      'Screen readers and translators guess the language.',
      'Los lectores de pantalla y traductores adivinan el idioma.',
    ],
    ['Declare the page language', 'Declara el idioma de la página'],
  ),
  noCanonical: r(
    'seo',
    4,
    'info',
    'medium',
    ['Page without canonical link', 'Página sin enlace canonical'],
    ['Duplicate URLs split the ranking of the page.', 'Las URL duplicadas reparten el posicionamiento de la página.'],
    ['Add rel="canonical"', 'Añade rel="canonical"'],
  ),
  noViewport: r(
    'seo',
    5,
    'warning',
    'high',
    ['Page without viewport meta', 'Página sin meta viewport'],
    ['Phones render the desktop layout scaled down.', 'Los móviles muestran el diseño de escritorio reducido.'],
    ['Add the viewport meta', 'Añade la meta viewport'],
  ),
  noRobots: r(
    'seo',
    6,
    'info',
    'medium',
    ['No robots.txt or sitemap', 'Sin robots.txt o sitemap'],
    ['Crawlers discover fewer pages.', 'Los rastreadores descubren menos páginas.'],
    ['Add robots.txt and a sitemap', 'Añade robots.txt y un sitemap'],
  ),
  noCharset: r(
    'seo',
    7,
    'warning',
    'high',
    ['Page without charset declaration', 'Página sin declaración de charset'],
    [
      'Without a server header the browser guesses the encoding and can show garbled text.',
      'Sin cabecera del servidor el navegador adivina la codificación y puede mostrar texto corrupto.',
    ],
    ['Add <meta charset="utf-8"> at the start of <head>', 'Añade <meta charset="utf-8"> al principio de <head>'],
  ),
  noAlt: r(
    'accessibility',
    1,
    'error',
    'high',
    ['Image without alt', 'Imagen sin alt'],
    ['Screen reader users do not know what it shows.', 'Quien usa lector de pantalla no sabe qué muestra.'],
    ['Add alt text (empty for decoration)', 'Añade texto alt (vacío si es decorativa)'],
  ),
  noLabel: r(
    'accessibility',
    2,
    'warning',
    'medium',
    ['Form control without label', 'Control de formulario sin etiqueta'],
    ['Screen reader users do not know what to type.', 'Quien usa lector de pantalla no sabe qué escribir.'],
    ['Add a label or aria-label', 'Añade un label o aria-label'],
  ),
  headingOrder: r(
    'accessibility',
    3,
    'info',
    'medium',
    ['Heading level skipped', 'Nivel de encabezado omitido'],
    ['Navigation by headings becomes confusing.', 'La navegación por encabezados se vuelve confusa.'],
    ['Use consecutive heading levels', 'Usa niveles de encabezado consecutivos'],
  ),
  noName: r(
    'accessibility',
    4,
    'warning',
    'medium',
    ['Button or link without accessible name', 'Botón o enlace sin nombre accesible'],
    ['It is announced only as "button" or "link".', 'Se anuncia solo como «botón» o «enlace».'],
    ['Name it', 'Ponle un nombre'],
  ),
} satisfies Record<string, Rule>;
