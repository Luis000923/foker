import { words } from './text.js';

/**
 * Spanish/English synonym table. Each row is one concept: the first word is its canonical name, the rest are
 * the accent-free forms that mean it in a request or in a skill description. `concept>other` adds a second
 * concept (login also concerns authentication; several are allowed). Data only: extend it to teach the engine a new word.
 */
const TABLE = `
login>auth: login signin sesion
signup>auth: signup register registration registro alta
auth: auth authentication authorization autenticacion autorizacion password contrasena passwords oauth session permissions permission role roles permisos admin token
password>form: email correo
form: form forms formulario formularios fields campos validates valide validar validation validacion checkbox
page: page pages pagina paginas screen screens pantalla vista view ui interfaz interface frontend landing
component: component components componente componentes modal widget
element: button buttons boton botones header encabezado footer menu navbar
react: react hook hooks jsx tsx
dashboard>page: dashboard panel charts chart grafica graficas metrics metricas
list>page: list listing table tables lista listado tabla tablas filter filters filtro filtros pagination paginacion feed
search: search busqueda buscar buscador
responsive: responsive mobile movil movile tablet viewport
accessibility: accessibility accesibilidad wcag aria accessible accesible
visual: visual style styles estilo estilos color colour colores theme tema tokens
endpoint>server: endpoint endpoints api apis rest graphql webhook webhooks contract contracts
route: route routes ruta rutas
server: server backend servidor service services servicio
data: database databases db schema esquema sql query queries consulta consultas migration migracion migrate migra index indexes tabla_datos modelo
order: order orders pedido pedidos
upload>input: upload uploads uploading subida subir
input: input untrusted entrada
payment>auth>server: payment payments pago pagos checkout stripe paypal billing facturacion subscription subscriptions suscripcion suscripciones compra cart carrito
secret: secret secrets secreto secretos credential credentials credencial credenciales key keys
security: security secure seguridad segura vulnerability vulnerabilidad vulnerabilities vulnerable cve xss csrf injection inyeccion
performance: performance rendimiento slow lenta lento faster rapido latency optimize optimise optimiza optimizar speed
bulk>server: bulk import importa export exporta csv queue cola cron millions millones nightly noche batch concurrent
test: test tests testing prueba pruebas coverage cobertura e2e spec
flow: flow flows flujo flujos journey
error: debugging error errors bug bugs fails failing failure broken crash roto falla fallo errores debug funciona
refactor: refactor refactoring refactoriza refactorizar rename renombra cleanup duplication duplicados duplicate unused limpieza extraction renames
docs: docs documentation documentacion readme guide guia manual changelog
dependency: dependency dependencies dependencia dependencias package packages paquete paquetes npm outdated desactualizadas upgrade
review: review revisa revisar pr
integration: integration integrations integracion integrate integra
prototype: prototype prototipo mockup
`;

const FORMS = new Map<string, string[]>();
for (const line of TABLE.trim().split('\n')) {
  const [head = '', tail = ''] = line.split(': ');
  const [canonical = '', ...also] = head.split('>');
  for (const form of [canonical, ...tail.split(' ')]) {
    const list = FORMS.get(form) ?? [];
    for (const concept of [canonical, ...also]) if (!list.includes(concept)) list.push(concept);
    FORMS.set(form, list);
  }
}

/** Concepts named by one folded word, including its singular. */
export function conceptsOfWord(word: string): string[] {
  return FORMS.get(word) ?? FORMS.get(word.replace(/s$/, '')) ?? [];
}

/** Concepts named by a text, in order of first appearance. */
export function conceptsOf(text: string): string[] {
  const out = new Set<string>();
  for (const word of words(text)) for (const concept of conceptsOfWord(word)) out.add(concept);
  // "base de datos" is one concept written with three words.
  if (words(text).join(' ').includes('base de datos')) out.add('data');
  return [...out];
}
