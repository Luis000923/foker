// Genera artefactos derivados de los esquemas (FKR-004):
//   - src/generated/types.ts: tipos TypeScript de todos los documentos y herramientas MCP.
//   - ../core/src/error-codes.generated.ts: tabla de recuperabilidad para @foker/core (FOKER-SPEC §7.4).
//
// Uso: node scripts/generate.mjs [--check]
// Con --check no escribe: sale con código 1 si algún archivo generado está desactualizado.

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import './gen-config-docs.mjs';
import { compile } from 'json-schema-to-typescript';
import { generateValidators } from './gen-validators.mjs';

const pkgDir = new URL('../', import.meta.url);
const schemasDir = new URL('schemas/', pkgDir);
const check = process.argv.includes('--check');

const files = {
  common: 'common.schema.json',
  'project-map': 'project-map.schema.json',
  'context-pack': 'context-pack.schema.json',
  task: 'task.schema.json',
  'foker-config': 'foker-config.schema.json',
  'foker-skill': 'foker-skill.schema.json',
  'foker-md': 'foker-md.schema.json',
  'design-tokens': 'design-tokens.schema.json',
  'cli-output': 'cli-output.schema.json',
  'benchmark-result': 'benchmark-result.schema.json',
  'benchmark-manifest': 'benchmark-manifest.schema.json',
  'mcp-tools': 'mcp-tools.json',
  'dependency-security': 'dependency-security.schema.json',
  'requirements-answers': 'requirements-answers.schema.json',
  'candidate-manifest': 'candidate-manifest.schema.json',
  'evidence-v2': 'evidence-v2.schema.json',
  authz: 'authz.schema.json',
  'autofoker-project': 'autofoker-project.schema.json',
  'autofoker-models': 'autofoker-models.schema.json',
  'autofoker-state': 'autofoker-state.schema.json',
  'autofoker-checkpoint': 'autofoker-checkpoint.schema.json',
  'dev-command': 'dev-command.schema.json',
  'foker-project': 'foker-project.schema.json',
  'budget-state': 'budget-state.schema.json',
  'budget-usage-event': 'budget-usage-event.schema.json',
  'budget-bundle': 'budget-bundle.schema.json',
  'budget-report': 'budget-report.schema.json',
  vision: 'vision.schema.json',
};

/** Nombres TypeScript de cada documento y de los $defs que chocarían con globales (File, Symbol, Event…). */
const TYPE_NAMES = {
  'project-map': { '': 'ProjectMap', file: 'MapFile', symbol: 'MapSymbol', edge: 'MapEdge', package: 'MapPackage' },
  'context-pack': {
    '': 'ContextPack',
    request: 'NormalizedContextRequest',
    section: 'PackSection',
    level: 'RenderLevel',
  },
  task: {
    '': 'TaskRecord',
    event: 'TaskEvent',
    evidence: 'TaskEvidence',
    state: 'TaskState',
    scope: 'TaskScope',
    change: 'TaskChange',
    approval: 'TaskApproval',
    baseline: 'TaskBaseline',
  },
  'foker-config': { '': 'FokerConfig', check: 'CheckConfig', policy: 'PolicyConfig' },
  'foker-skill': { '': 'FokerSkill' },
  'foker-md': { '': 'FokerMdFrontmatter' },
  'design-tokens': { '': 'DesignTokens' },
  'cli-output': { '': 'CliOutput' },
  'benchmark-result': { '': 'BenchmarkResult' },
  'benchmark-manifest': { '': 'BenchmarkManifest' },
  common: {},
  'mcp-tools': {},
  'dependency-security': {
    '': 'DependencyAuditReport',
    policy: 'DependencySecurityPolicy',
    waiver: 'DependencyWaiver',
    waivers: 'DependencyWaiversFile',
    diffEntry: 'DependencyDiffEntry',
    finding: 'DependencyFinding',
    severity: 'DependencySeverity',
    ruleId: 'DependencyRuleId',
    summary: 'DependencyAuditSummary',
  },
  'requirements-answers': { '': 'RequirementsAnswers' },
  'candidate-manifest': {
    '': 'CandidateManifest',
    header: 'ManifestHeader',
    entry: 'ManifestEntry',
    issue: 'ManifestIssue',
    inputs: 'CandidateInputs',
    protectedClass: 'ProtectedClassification',
    digest: 'Sha256Digest',
    oid: 'GitOid',
    path: 'CandidatePath',
    mode: 'GitMode',
  },
  'evidence-v2': {
    '': 'SealedEvidence',
    telemetry: 'SealedTelemetry',
    seal: 'SealRecord',
    verifyRecord: 'VerifyRecord',
    stableFinding: 'StableFinding',
    result: 'SealedResult',
  },
  authz: {
    '': 'AuthzChallengeDocument',
    identity: 'AuthzIdentityDocument',
    registry: 'AuthzRegistryDocument',
    consumed: 'AuthzConsumedMarker',
    trustEntry: 'TrustEntryV2Document',
    digest: 'AuthzDigest',
    operation: 'AuthzOperation',
    identityId: 'AuthzIdentityId',
    identityType: 'AuthzIdentityType',
  },
  'autofoker-project': { '': 'AutofokerProject' },
  'autofoker-models': { '': 'AutofokerModels', model: 'AutofokerModel', tier: 'ModelTier' },
  'autofoker-state': {
    '': 'AutofokerState',
    item: 'AutofokerItem',
    finding: 'AutofokerFinding',
    phase: 'AutofokerPhase',
    status: 'AutofokerItemStatus',
    tier: 'AutofokerTier',
  },
  'autofoker-checkpoint': { '': 'AutofokerCheckpoint', reason: 'AutofokerCheckpointReason', hash: 'AutofokerHash' },
  'dev-command': { '': 'DevCommand', mode: 'DevMode', permission: 'DevPermission' },
  'foker-project': {
    '': 'FokerProject',
    url: 'AttributionUrl',
    relativeFile: 'AttributionRelativeFile',
    toggle: 'AttributionToggle',
    badge: 'AttributionBadge',
    readme: 'AttributionReadme',
    fokerFile: 'AttributionFokerFile',
    attribution: 'AttributionConfig',
    managed: 'AttributionManaged',
  },
};

TYPE_NAMES['budget-state'] = {
  '': 'BudgetStateDocument',
  mode: 'BudgetModeName',
  phase: 'BudgetPhaseName',
  decimal: 'BudgetDecimal',
  limit: 'BudgetTokenLimit',
  settings: 'BudgetSettingsDocument',
  reservation: 'BudgetReservationDocument',
  increaseRequest: 'BudgetIncreaseRequestDocument',
  limitChange: 'BudgetLimitChangeDocument',
  scopeTotals: 'BudgetScopeTotalsDocument',
  compactedOp: 'BudgetCompactedOpDocument',
};
TYPE_NAMES['budget-usage-event'] = { '': 'BudgetUsageEventDocument' };
TYPE_NAMES['budget-bundle'] = { '': 'BudgetBundleDocument' };
TYPE_NAMES['budget-report'] = { '': 'BudgetReportDocument' };
TYPE_NAMES['vision'] = {
  '': 'VisionDocument',
  region: 'VisionRegion',
  swatch: 'VisionSwatch',
  block: 'VisionBlock',
  analysis: 'VisionAnalysis',
  svg: 'VisionSvg',
  ocr: 'VisionOcr',
  note: 'VisionNote',
  record: 'VisionRecord',
  entry: 'VisionEntry',
  category: 'VisionCategory',
  index: 'VisionIndex',
};

const pascal = (/** @type {string} */ key) => key.replace(/(^|[-_])([a-z])/g, (_, __, c) => c.toUpperCase());

/**
 * Prepara un documento para el generador: títulos = nombres TS y sin `description` junto a `$ref`
 * (el generador crearía tipos duplicados como `Scope1`).
 * @param {keyof typeof files} name
 * @param {any} schema
 */
function prepare(name, schema) {
  const names = /** @type {Record<string, string>} */ (TYPE_NAMES[name]);
  if (names['']) schema.title = names[''];
  for (const [key, def] of Object.entries(schema.$defs ?? {})) def.title = names[key] ?? pascal(key);
  /** @param {any} node */
  const strip = (node) => {
    if (Array.isArray(node)) return node.forEach(strip);
    if (node === null || typeof node !== 'object') return;
    if (typeof node.$ref === 'string') delete node.description;
    Object.values(node).forEach(strip);
  };
  strip(schema);
  return schema;
}

/** @param {string} url */
function readById(url) {
  const match = /^https:\/\/foker\.dev\/schemas\/([a-z0-9-]+)\/v1\.json$/.exec(url.split('#')[0] ?? '');
  const name = /** @type {keyof typeof files | undefined} */ (match?.[1]);
  const file = name ? files[name] : undefined;
  if (!name || !file) throw new Error(`esquema desconocido: ${url}`);
  return JSON.stringify(prepare(name, JSON.parse(readFileSync(new URL(file, schemasDir), 'utf8'))));
}

const mcp = JSON.parse(readById('https://foker.dev/schemas/mcp-tools/v1.json'));
const ref = (/** @type {string} */ name, fragment = '') => ({
  $ref: `https://foker.dev/schemas/${name}/v1.json${fragment}`,
});

/** Raíz sintética: un único archivo de tipos sin duplicados. */
const root = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://foker.dev/schemas/types/v1.json',
  title: 'FokerSchemaTypes',
  type: 'object',
  additionalProperties: false,
  properties: {
    projectMap: ref('project-map'),
    contextPack: ref('context-pack'),
    contextRequest: ref('context-pack', '#/$defs/contextRequest'),
    taskRecord: ref('task'),
    taskEvent: ref('task', '#/$defs/event'),
    taskEvidence: ref('task', '#/$defs/evidence'),
    fokerConfig: ref('foker-config'),
    fokerSkill: ref('foker-skill'),
    fokerMd: ref('foker-md'),
    designTokens: ref('design-tokens'),
    cliOutput: ref('cli-output'),
    benchmarkResult: ref('benchmark-result'),
    benchmarkManifest: ref('benchmark-manifest'),
    dependencyAuditReport: ref('dependency-security'),
    dependencyWaivers: ref('dependency-security', '#/$defs/waivers'),
    requirementsAnswers: ref('requirements-answers'),
    candidateManifest: ref('candidate-manifest'),
    candidateInputs: ref('candidate-manifest', '#/$defs/inputs'),
    protectedClassification: ref('candidate-manifest', '#/$defs/protectedClass'),
    sealedEvidence: ref('evidence-v2'),
    sealedTelemetry: ref('evidence-v2', '#/$defs/telemetry'),
    sealRecord: ref('evidence-v2', '#/$defs/seal'),
    verifyRecord: ref('evidence-v2', '#/$defs/verifyRecord'),
    authzChallenge: ref('authz'),
    authzIdentity: ref('authz', '#/$defs/identity'),
    authzRegistry: ref('authz', '#/$defs/registry'),
    authzConsumed: ref('authz', '#/$defs/consumed'),
    trustEntryV2: ref('authz', '#/$defs/trustEntry'),
    autofokerProject: ref('autofoker-project'),
    autofokerModels: ref('autofoker-models'),
    autofokerState: ref('autofoker-state'),
    autofokerCheckpoint: ref('autofoker-checkpoint'),
    devCommand: ref('dev-command'),
    fokerProject: ref('foker-project'),
    budgetState: ref('budget-state'),
    budgetUsageEvent: ref('budget-usage-event'),
    budgetBundle: ref('budget-bundle'),
    budgetReport: ref('budget-report'),
    visionIndex: ref('vision', '#/$defs/index'),
    visionRecord: ref('vision', '#/$defs/record'),
    attributionConfig: ref('foker-project', '#/$defs/attribution'),
    ...Object.fromEntries(
      mcp.tools.flatMap((/** @type {{name: string}} */ tool, /** @type {number} */ i) => [
        [`${tool.name}_input`, ref('mcp-tools', `#/tools/${i}/inputSchema`)],
        [`${tool.name}_output`, ref('mcp-tools', `#/tools/${i}/outputSchema`)],
      ]),
    ),
  },
};

const banner = '/* Generado por packages/schemas/scripts/generate.mjs desde schemas/*.json. No editar. */';

const types = await compile(/** @type {any} */ (root), 'FokerSchemaTypes', {
  bannerComment: banner,
  additionalProperties: false,
  unreachableDefinitions: false,
  strictIndexSignatures: true,
  format: false,
  $refOptions: {
    resolve: {
      foker: {
        order: 1,
        canRead: /^https:\/\/foker\.dev\//,
        read: (/** @type {{url: string}} */ f) => readById(f.url),
      },
      http: false,
      https: false,
    },
  },
});

const codes = JSON.parse(readFileSync(new URL('data/error-codes.json', pkgDir), 'utf8')).codes;
const errorTable = [
  banner.replace('schemas/*.json', 'packages/schemas/data/error-codes.json'),
  '',
  '/** Códigos de error de FOKER-SPEC §18 (sin diagnósticos 1xx) y si el agente puede recuperarse. */',
  'export const ERROR_RECOVERABLE = {',
  ...codes
    .filter((/** @type {{recoverable: string}} */ c) => c.recoverable !== 'diagnostic')
    .map(
      (/** @type {{code: string, recoverable: string}} */ c) =>
        `  '${c.code}': ${c.recoverable === 'yes' || c.recoverable === 'partial'},`,
    ),
  '} as const;',
  '',
  'export type FokerErrorCode = keyof typeof ERROR_RECOVERABLE;',
  '',
].join('\n');

const validatorOutputs = generateValidators(files);
const outputs = [
  [new URL('src/generated/types.ts', pkgDir), types.replace(/[ \t]+$/gm, '')],
  [new URL('../core/src/error-codes.generated.ts', pkgDir), errorTable],
  ...validatorOutputs,
];

let stale = 0;
// Validator modules without a matching ref are leftovers of a removed ref: stale too.
const validatorsDir = new URL('src/generated/validators/', pkgDir);
const expected = new Set(validatorOutputs.map(([url]) => url.pathname));
mkdirSync(validatorsDir, { recursive: true });
for (const entry of readdirSync(validatorsDir)) {
  const url = new URL(entry, validatorsDir);
  if (expected.has(url.pathname)) continue;
  if (check) {
    console.error(`desactualizado (huérfano): ${url.pathname}`);
    stale++;
  } else {
    rmSync(url);
    console.log(`eliminado: ${url.pathname}`);
  }
}
for (const [url, content] of outputs) {
  let current = '';
  try {
    current = readFileSync(url, 'utf8');
  } catch {}
  if (current === content) continue;
  if (check) {
    console.error(`desactualizado: ${url.pathname}`);
    stale++;
  } else {
    writeFileSync(url, content);
    console.log(`escrito: ${url.pathname}`);
  }
}
if (stale > 0) {
  console.error('Ejecuta: pnpm --filter @foker/schemas run generate');
  process.exit(1);
}
