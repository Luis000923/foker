/* Generado por packages/schemas/scripts/generate.mjs desde schemas/*.json. No editar. */

export type Semver = string
/**
 * Fecha y hora RFC 3339 en UTC.
 */
export type Timestamp = string
/**
 * Hash BLAKE3 en hexadecimal con prefijo.
 */
export type Hash = string
export type PackageId = string
/**
 * Ruta normalizada (REQ-XPLAT-001): POSIX, relativa al root, sin segmentos . ni .., sin barra inicial ni final.
 */
export type FileId = string
/**
 * <file_id>#<nombre_calificado>[~n]. Exportación por defecto anónima: #default.
 */
export type SymbolId = string
/**
 * Arista tipada (FOKER-SPEC §8.2). Ordenadas por (kind, from, to).
 */
export type MapEdge = {
kind: ("imports" | "imports_type" | "reexports" | "imports_external" | "uses_symbol" | "extends" | "implements" | "package_depends")
from: string
to: string
confidence: ("resolved" | "heuristic" | "declared")
/**
 * uses_symbol: nº de referencias al binding en el archivo.
 */
weight?: number
}
/**
 * npm:<paquete> o node:<módulo integrado>.
 */
export type ExternalModuleId = string
/**
 * Código FKR-<ÁREA>-<NNN> (FOKER-SPEC §18). Los 1xx son diagnósticos.
 */
export type ErrorCode = string
export type Intent = ("fix" | "add" | "modify" | "refactor" | "test" | "explain")
/**
 * tsk_ + ULID.
 */
export type TaskId = string
/**
 * L3 contenido completo, L2 firmas + tipos + JSDoc, L1 firmas, L0 ruta + nombres exportados.
 */
export type RenderLevel = ("L0" | "L1" | "L2" | "L3")
/**
 * Razón de inclusión (FOKER-SPEC §9.7). SKILL_CONTEXT marca anclas débiles de required_context (§13.2).
 */
export type Reason = string
export type TaskState = ("PENDING" | "PLANNED" | "RUNNING" | "VALIDATING" | "REJECTED" | "AWAITING_APPROVAL" | "VALIDATED" | "APPROVED" | "BLOCKED" | "COMPLETED" | "FAILED" | "CANCELLED")
/**
 * Glob relativo al root con separador /.
 */
export type Glob = string
/**
 * mcp:<clientInfo.name> | cli:<usuario> (declarativo) | id:<identidad> (autorización firmada verificada, FTIE-3) | grant:<id> (preautorización humana aplicada por el motor de resolución, ADR-051) | foker (transiciones automáticas).
 */
export type Actor = string
/**
 * Path of a change in a task, as Git and the disk name it. Unlike `fileId`, it admits a backslash, which is part of a name outside Windows.
 */
export type TaskPath = string
/**
 * Qué debe hacer el agente o la persona a continuación.
 */
export type NextAction = ("work_and_submit" | "fix_and_resubmit" | "await_human_approval" | "blocked_contact_human" | "commit" | "done" | "failed" | "cancelled")
export type Globs = Glob[]
export type Name = string
export type CheckConfig = ({
/**
 * @minItems 1
 */
run: [Argument, ...(Argument)[]]
timeout_s?: number
/**
 * El check necesita red (p. ej. pnpm audit).
 */
network?: boolean
cwd?: Glob
/**
 * Parser de hallazgos de la salida.
 */
parser?: ("tsc" | "eslint" | "vitest" | "generic")
} | {
builtin: ("secret-scan" | "static-security" | "dependency-security" | "syntax")
timeout_s?: number
})
/**
 * Argumento de argv. ${affected_packages} es el único marcador permitido y debe ocupar el argumento entero.
 */
export type Argument = ("${affected_packages}" | string)
export type DependencySeverity = ("critical" | "high" | "medium" | "low" | "info")
export type DependencyRuleId = string
export type Text = string
/**
 * @maxItems 20
 */
export type TextList = []|[Text]|[Text, Text]|[Text, Text, Text]|[Text, Text, Text, Text]|[Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]|[Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text, Text]
export type Identifier = string
export type Hex = string
export type FontStack = string
export type Sha256Digest = string
export type GitOid = string
/**
 * Ruta relativa a la raíz del worktree, separador /, bytes UTF-8 tal como los da Git, sin normalización Unicode.
 */
export type CandidatePath = string
export type GitMode = ("100644" | "100755" | "120000" | "160000")
export type AuthzOperation = ("task.approve" | "task.reject" | "task.unblock" | "task.scope_expand" | "item.resume" | "trust.grant" | "trust.revoke" | "policy.change" | "registry.genesis" | "registry.add" | "registry.update" | "registry.revoke" | "security.level")
export type AuthzDigest = string
export type AuthzIdentityId = string
export type AuthzIdentityType = ("developer" | "approver" | "policy_admin" | "agent" | "ci" | "external_verifier")
export type Text1 = string
/**
 * @maxItems 30
 */
export type TextList1 = Text1[]
export type Id = string
export type ModelTier = ("economy" | "standard" | "advanced" | "frontier")
export type AutofokerPhase = ("discovery" | "planning" | "design" | "design_review" | "development" | "hardening" | "delivery" | "done")
export type AutofokerTier = ("economy" | "standard" | "advanced" | "frontier")
export type AutofokerItemStatus = ("pending" | "claimed" | "done" | "failed" | "blocked" | "cancelled" | "paused")
export type AutofokerCheckpointReason = ("plan.completed" | "tasks.added" | "task.started" | "state.changed" | "blocked" | "task.completed" | "before.operation" | "after.change" | "validation" | "pause" | "resume" | "manual")
export type AutofokerHash = string
export type Name1 = string
export type Text2 = string
export type DevMode = ("analyze" | "assist" | "execute")
export type DevPermission = ("read" | "analyze" | "write" | "exec" | "network" | "destructive" | "external")
export type AttributionUrl = string
/**
 * Ruta relativa a la raíz del proyecto, con `/`, sin `..` ni rutas absolutas.
 */
export type AttributionRelativeFile = string
export type BudgetModeName = ("off" | "observe" | "advisory" | "adaptive" | "strict")
export type BudgetDecimal = string
export type BudgetPhaseName = ("exploration" | "planning" | "implementation" | "testing" | "review" | "contingency")
export type VisionCategory = ("screenshot" | "design-reference" | "diagram" | "icon" | "photo" | "graphic")
export type FokerCheckOutput = ({
ok: boolean
results: McpCheckResult[]
diagnostics?: Diagnostics
} | McpToolError)
/**
 * Non-fatal warnings, e.g. output truncated to 80,000 characters (FOKER-SPEC §10.5).
 */
export type Diagnostics = Diagnostic[]
export type FokerCheckDepsOutput = ({
status: ("PASS" | "WARN" | "FAIL")
/**
 * packages, added, updated, removed, blocking, waived.
 */
summary: {
[k: string]: number | undefined
}
/**
 * @maxItems 200
 */
findings: {
rule: string
severity: ("critical" | "high" | "medium" | "low" | "info")
blocking?: boolean
file?: string
package?: string
message: string
}[]
truncated?: boolean
diagnostics?: Diagnostics
} | McpToolError)
export type FokerContextOutput = ((McpContextPack | ContextPack) | McpToolError)
export type FokerImpactInput = ({
[k: string]: unknown | undefined
} & {
/**
 * @minItems 1
 * @maxItems 20
 */
files?: [string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
/**
 * @minItems 1
 * @maxItems 20
 */
symbols?: [string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
direction?: ("dependents" | "dependencies" | "both")
depth?: number
})
export type FokerImpactOutput = ({
/**
 * Sorted by distance and id.
 */
nodes: {
id: string
distance: number
/**
 * Edge type used to reach the node; null for the origin.
 */
via: (string | null)
kind: ("file" | "symbol" | "package")
}[]
packages: string[]
tests: FileId[]
diagnostics?: Diagnostics
} | McpToolError)
export type FokerSearchOutput = ({
hits: {
id: string
kind: ("file" | "symbol")
name: string
file: FileId
signature?: string
score: number
}[]
diagnostics?: Diagnostics
} | McpToolError)
export type FokerStatusOutput = ({
foker_version: Semver
foker_mcp_api: number
/**
 * Negotiated MCP revision.
 */
protocol: string
/**
 * Root directory name (never the absolute path).
 */
root_name: string
map: {
content_hash: Hash
files: number
symbols: number
stale_files: number
schema_version: number
}
profiles: string[]
active_tasks: {
task_id: TaskId
state: TaskState
}[]
trust: ("trusted" | "untrusted")
trust_status?: ("trusted" | "missing" | "revoked" | "binding_changed" | "binding_missing" | "binding_unverifiable" | "invalid_signature" | "commands_changed" | "not_applicable" | "invalid")
diagnostics?: Diagnostics
} | McpToolError)
export type FokerTaskBeginOutput = ({
task_id: TaskId
state: "RUNNING"
attempt: 1
baseline: McpBaseline
allowed_paths: Glob[]
protected_paths_in_scope: string[]
checks: string[]
absent_checks?: string[]
diagnostics?: Diagnostics
context?: McpTaskContext
/**
 * The task exists; the pack failed. Recover context with task_id.
 */
context_error?: {
code: ErrorCode
message: string
recoverable: boolean
}
/**
 * The call omitted scope; allowed_paths holds the scope derived or reused from the task.
 */
scope_derived?: boolean
} | McpToolError)
export type FokerTaskGetOutput = (TaskRecord | McpToolError)
export type FokerTaskCancelOutput = (TaskRecord | McpToolError)
export type FokerTaskSubmitOutput = ({
task_id: TaskId
state: TaskState
attempt: number
gates: McpGateResult[]
/**
 * Path of evidence.json relative to the root.
 */
evidence: string
next_action: ("done" | "fix_and_resubmit" | "await_human_approval" | "blocked_contact_human" | "commit" | "failed")
diagnostics?: Diagnostics
} | McpToolError)

export interface FokerSchemaTypes {
projectMap?: ProjectMap
contextPack?: ContextPack
contextRequest?: ContextRequest
taskRecord?: TaskRecord
taskEvent?: TaskEvent
taskEvidence?: TaskEvidence
fokerConfig?: FokerConfig
fokerSkill?: FokerSkill
fokerMd?: FokerMdFrontmatter
designTokens?: DesignTokens
cliOutput?: CliOutput
benchmarkResult?: BenchmarkResult
benchmarkManifest?: BenchmarkManifest
dependencyAuditReport?: DependencyAuditReport
dependencyWaivers?: DependencyWaiversFile
requirementsAnswers?: RequirementsAnswers
candidateManifest?: CandidateManifest
candidateInputs?: CandidateInputs
protectedClassification?: ProtectedClassification
sealedEvidence?: SealedEvidence
sealedTelemetry?: SealedTelemetry
sealRecord?: SealRecord
verifyRecord?: VerifyRecord
authzChallenge?: AuthzChallengeDocument
authzIdentity?: AuthzIdentityDocument
authzRegistry?: AuthzRegistryDocument
authzConsumed?: AuthzConsumedMarker
trustEntryV2?: TrustEntryV2Document
autofokerProject?: AutofokerProject
autofokerModels?: AutofokerModels
autofokerState?: AutofokerState
autofokerCheckpoint?: AutofokerCheckpoint
devCommand?: DevCommand
fokerProject?: FokerProject
budgetState?: BudgetStateDocument
budgetUsageEvent?: BudgetUsageEventDocument
budgetBundle?: BudgetBundleDocument
budgetReport?: BudgetReportDocument
visionIndex?: VisionIndex
visionRecord?: VisionRecord
attributionConfig?: AttributionConfig
foker_check_input?: FokerCheckInput
foker_check_output?: FokerCheckOutput
foker_check_deps_input?: FokerCheckDepsInput
foker_check_deps_output?: FokerCheckDepsOutput
foker_context_input?: FokerContextInput
foker_context_output?: FokerContextOutput
foker_impact_input?: FokerImpactInput
foker_impact_output?: FokerImpactOutput
foker_search_input?: FokerSearchInput
foker_search_output?: FokerSearchOutput
foker_status_input?: FokerStatusInput
foker_status_output?: FokerStatusOutput
foker_task_begin_input?: FokerTaskBeginInput
foker_task_begin_output?: FokerTaskBeginOutput
foker_task_get_input?: FokerTaskGetInput
foker_task_get_output?: FokerTaskGetOutput
foker_task_cancel_input?: FokerTaskCancelInput
foker_task_cancel_output?: FokerTaskCancelOutput
foker_task_resolve_input?: FokerTaskResolveInput
foker_task_resolve_output?: FokerTaskResolveOutput
foker_task_submit_input?: FokerTaskSubmitInput
foker_task_submit_output?: FokerTaskSubmitOutput
}
/**
 * Estado estructural derivado del proyecto gestionado. Caché reconstruible; ver FOKER-SPEC §8. Todas las colecciones van ordenadas por id para serialización canónica.
 */
export interface ProjectMap {
$schema?: string
schema_version: 2
foker_version: Semver
generator: {
engine: Semver
/**
 * Gramática tree-sitter → versión.
 */
parsers: {
[k: string]: string | undefined
}
/**
 * Versión de oxc_resolver.
 */
resolver: string
}
generated_at: Timestamp
content_hash: Hash
config_hash: Hash
project: {
name: string
workspace_kind: ("pnpm" | "npm" | "yarn" | "single")
packages: MapPackage[]
}
files: MapFile[]
symbols: MapSymbol[]
edges: MapEdge[]
/**
 * Paquetes npm y módulos integrados de Node importados, ordenados.
 */
external_modules: ExternalModuleId[]
/**
 * Imports no resueltos, errores de parseo, archivos omitidos por tamaño. Ordenados por (file, code, subject).
 */
diagnostics: Diagnostic[]
stats: {
files: number
symbols: number
edges: number
parse_errors?: number
unresolved_imports?: number
/**
 * Excluido de content_hash.
 */
duration_ms: number
}
}
export interface MapPackage {
id: PackageId
name: string
/**
 * Directorio del paquete; "." para el root.
 */
path: string
version?: (string | null)
}
export interface MapFile {
id: FileId
package: (PackageId | null)
language: ("typescript" | "tsx" | "javascript" | "jsx" | "rust" | "php" | "python" | "vue" | "svelte" | "astro" | "java" | "kotlin" | "csharp" | "go" | "ruby" | "dart" | "swift" | "c" | "cpp" | "html" | "css" | "sql" | "shell" | "powershell" | "config" | "text")
kind: ("source" | "test" | "declaration" | "config" | "generated")
hash: Hash
size_bytes: number
lines: number
/**
 * Solo para detección de cambios; excluido de content_hash.
 */
mtime_ns: number
parse_status: ("ok" | "partial" | "failed" | "skipped")
rank: {
/**
 * PageRank global normalizado (suma 1), redondeado a 1e-12.
 */
global: number
}
exports: SymbolId[]
}
export interface MapSymbol {
id: SymbolId
name: string
kind: ("function" | "class" | "method" | "property" | "interface" | "type_alias" | "enum" | "variable" | "namespace" | "struct" | "trait" | "macro")
/**
 * Heurísticas no normativas.
 */
tags: ("react_component" | "react_hook" | "next_route" | "test_case" | "async")[]
exported: ("none" | "named" | "default" | "reexport")
/**
 * Firma sin cuerpo; máx. 400 caracteres más … si se trunca.
 */
signature: string
/**
 * Primer párrafo de JSDoc; máx. 300 caracteres más ….
 */
doc: (string | null)
range: Range
parent: (SymbolId | null)
}
export interface Range {
start: Position
end: Position
}
/**
 * Posición base 0; columna en bytes UTF-8.
 */
export interface Position {
line: number
col: number
}
/**
 * Resultado de dominio esperado que no es un error (REQ-NAPI-002).
 */
export interface Diagnostic {
code: ErrorCode
message: string
file?: FileId
range?: Range
/**
 * Especificador, ancla o símbolo al que se refiere.
 */
subject?: string
}
/**
 * Salida determinista del Context Engine (FOKER-SPEC §9). Las claves usan snake_case en JSON; la API nativa expone camelCase.
 */
export interface ContextPack {
/**
 * v1 histórico; el motor emite v2 compacto (ADR-031 fase 1).
 */
pack_version: (1 | 2)
pack_hash: Hash
map_hash: Hash
request: NormalizedContextRequest
intent: Intent
intent_source: ("request" | "inferred")
budget: {
limit: number
used: number
/**
 * Identificador versionado del estimador de tokens, p. ej. bytes-lf/3.2@1.
 */
estimator: string
}
/**
 * Secciones en orden de renderizado, estable → dinámico (FOKER-SPEC §9.8).
 */
sections: PackSection[]
files: PackFile[]
/**
 * Siguientes candidatos descartados (máx. 20), para depuración.
 *
 * @maxItems 20
 */
excluded: []|[ExcludedFile]|[ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]|[ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile, ExcludedFile]
diagnostics: Diagnostic[]
/**
 * Markdown estable→dinámico. Omitido en structuredContent MCP salvo explain=true (va en content[0]).
 */
rendered?: string
}
/**
 * ContextRequest normalizado: todos los campos presentes, anclas ordenadas.
 */
export interface NormalizedContextRequest {
task: string
anchors: {
/**
 * @maxItems 20
 */
files: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
/**
 * @maxItems 20
 */
symbols: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
}
intent: (Intent | null)
budget_tokens: number
skill: (string | null)
task_id: (TaskId | null)
dirty_files: boolean
explain: boolean
/**
 * Interno: parámetros efectivos no predeterminados de calibración (ADR-021/FKR-037).
 */
params?: {
related_max_fraction?: number
content_weight?: number
path_weight?: number
symbol_weight?: number
lexical_blend?: number
lexical_floor?: number
history_weight?: number
history_blend?: number
history_floor?: number
history_top?: number
related_focal?: boolean
anchor_overflow_focal?: boolean
package_mentions?: boolean
/**
 * Interno: contenido completo de L2 no ancla si cuesta como máximo estos tokens más que sus firmas; 0 lo desactiva (ADR-034). Solo presente si difiere del default.
 */
small_full_max_extra?: number
/**
 * Interno: vista focal de anclas con L3 mayor que este número de tokens; 0 la desactiva (ADR-033). Solo presente si difiere del default.
 */
focal_min_tokens?: number
/**
 * Interno: máximo de símbolos focales por ancla (ADR-033); solo presente si difiere del default.
 */
focal_max_symbols?: number
/**
 * Interno: corte léxico relativo al mejor símbolo del archivo (ADR-033); solo presente si difiere del default.
 */
focal_relative?: number
/**
 * Interno: expansión léxica es/en v1 (ADR-028); solo presente si difiere del default.
 */
lexical_expansion?: boolean
/**
 * Interno: plegado flexivo es/en en BM25 (ADR-032); solo presente si difiere del default.
 */
inflection_folding?: boolean
/**
 * Interno: corte relativo BM25 (ADR-028); solo presente si difiere del default.
 */
bm25_min_relative?: number
/**
 * Interno: corte relativo del ranking (ADR-028); solo presente si difiere del default.
 */
relevance_fraction?: number
w_anchor: number
mention_factor: number
w_lex: number
bm25_top: number
w_dirty: number
w_task_scope: number
w_skill: number
r_fix: number
r_modify: number
r_test: number
r_refactor: number
r_add: number
r_explain: number
test_factor: number
l2_count: number
anchor_fraction: number
margin_fraction: number
l0_count: number
l0_min_fraction: number
core_files: number
core_fraction: number
bm25_k1: number
bm25_b: number
/**
 * Interno Rust: selección compacta ADR-031; solo si difiere del default.
 */
sufficiency_fraction?: number
/**
 * Interno Rust: selección compacta ADR-031; solo si difiere del default.
 */
core_min_relative?: number
/**
 * Interno Rust: fracción del presupuesto que related ocupa antes de aplicar related_min_relative. Solo si difiere del default.
 */
related_free_fraction?: number
/**
 * Interno Rust: corte de related respecto al mejor opcional; los vecinos directos de un ancla lo evitan. Solo si difiere del default.
 */
related_min_relative?: number
/**
 * Interno Rust: máximos por fix, test, refactor, add, modify, explain (ADR-031).
 *
 * @minItems 6
 * @maxItems 6
 */
related_limits?: [number, number, number, number, number, number]
/**
 * Interno Rust: máximos por fix, test, refactor, add, modify, explain (ADR-031).
 *
 * @minItems 6
 * @maxItems 6
 */
outline_limits?: [number, number, number, number, number, number]
}
}
export interface PackSection {
id: ("rules" | "core" | "skill" | "requirements" | "task_scope" | "related" | "targets" | "request")
class: ("mandatory" | "optional")
stability: ("static" | "session" | "task")
tokens: number
hash: Hash
}
export interface PackFile {
id: FileId
level: RenderLevel
/**
 * Coste de la entrada; en v2 los envoltorios compartidos L0/L1 se cuentan en sections.
 */
tokens: number
/**
 * PPR redondeado a 1e-12.
 */
score: number
/**
 * @minItems 1
 */
reasons: [Reason, ...(Reason)[]]
/**
 * Aviso, p. ej. contenido completo omitido por presupuesto.
 */
note?: string
/**
 * Huella corta (16 hex de blake3) de la entrada renderizada; identifica entregas repetidas en una tarea.
 */
hash?: string
/**
 * Entrada idéntica a una ya entregada en la misma tarea; va como referencia (contexto diferencial).
 */
unchanged?: true
}
export interface ExcludedFile {
id: FileId
reason: ("BUDGET" | "RANK_CUTOFF")
score: number
}
/**
 * Entrada del Context Engine tal como la envía el cliente (FOKER-SPEC §9.2). Límite de presupuesto de la CLI; MCP lo restringe a 20.000.
 */
export interface ContextRequest {
task: string
anchors?: Anchors
intent?: Intent
budget_tokens?: number
skill?: string
task_id?: TaskId
dirty_files?: boolean
explain?: boolean
}
export interface Anchors {
/**
 * @maxItems 20
 */
files?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
/**
 * @maxItems 20
 */
symbols?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
}
/**
 * Registro de tarea en .foker/tasks/<task_id>.json y salida de foker_task_get (FOKER-SPEC §12). Los eventos van en <task_id>.events.jsonl (cada línea = $defs/event). La evidencia de cada intento en .foker/runs/<task_id>/<attempt>/evidence.json (= $defs/evidence).
 */
export interface TaskRecord {
schema_version: 1
task_id: TaskId
state: TaskState
description: string
scope: TaskScope
profile: string
skill?: (string | null)
/**
 * 0 antes del primer RUNNING.
 */
attempt: number
max_attempts: number
client_token?: (string | null)
/**
 * Planned work item this task was begun for (set by Autofoker at claim, never by MCP or the CLI): a grant reserved for that item applies only to this task.
 */
item_id?: (string | null)
created_at: Timestamp
updated_at: Timestamp
last_activity_at?: Timestamp
created_by: Actor
baseline: TaskBaseline
approvals: TaskApproval[]
/**
 * FTIE-4. La tarea termina con un commit verificado (foker task commit): la validación sin aprobación pendiente lleva a VALIDATED, la aprobación a APPROVED y solo el commit a COMPLETED.
 */
commit_required?: boolean
last_gates: GateResult[]
next_action: NextAction
blocked_reason?: (string | null)
}
export interface TaskScope {
/**
 * @minItems 1
 * @maxItems 50
 */
paths: [Glob, ...(Glob)[]]
}
export interface TaskBaseline {
git_head: (string | null)
dirty_files: TaskPath[]
snapshot_hash: Hash
}
export interface TaskApproval {
action: ("approve" | "reject" | "unblock")
actor: Actor
at: Timestamp
reason?: string
scope?: TaskScope
}
export interface GateResult {
/**
 * G1 scope, G2 policy, G3 map, G4 checks, G5 skill (FOKER-SPEC §12.4).
 */
gate: ("scope" | "policy" | "map" | "checks" | "skill")
status: ("pass" | "fail" | "blocked" | "approval_required" | "skipped")
findings: Finding[]
checks?: CheckResult[]
}
/**
 * Hallazgo estructurado de un check o gate para que el agente se autocorrija.
 */
export interface Finding {
/**
 * Regla, p. ej. tsc/TS2322, secret/aws-access-key, scope/out-of-scope.
 */
rule?: string
file?: TaskPath
/**
 * Base 1, como lo muestran las herramientas.
 */
line?: number
/**
 * Base 1.
 */
col?: number
code?: string
severity?: ("error" | "warning")
message: string
}
export interface CheckResult {
check: string
status: ("pass" | "fail" | "timeout" | "skipped")
exit_code: (number | null)
duration_ms: number
findings: Finding[]
/**
 * Últimas líneas de la salida, redactadas.
 */
output_tail: string
}
/**
 * Línea de <task_id>.events.jsonl. prev_hash encadena con el evento anterior (BLAKE3 de su JSON canónico).
 */
export interface TaskEvent {
ts: Timestamp
task_id: TaskId
from: (TaskState | null)
to: TaskState
actor: Actor
reason: (string | null)
evidence_ref: (string | null)
evidence_hash?: Hash
prev_hash: (Hash | null)
/**
 * FTIE-3. Nivel de garantía de una acción humana: L0/L1 son declarativos y no distinguen persona de agente; L2 = desafío firmado verificado.
 */
assurance?: ("L0" | "L1" | "L2" | "L3")
/**
 * FTIE-3. Autorización firmada consumida en esta transición (solo L2). El desafío y la firma están en ref.
 */
authorization?: {
challenge_digest: string
signature_digest: string
identity: string
identity_type: ("developer" | "approver" | "policy_admin" | "agent" | "ci" | "external_verifier")
fingerprint: string
variant: ("L2a" | "L2b")
ref: string
}
/**
 * FTIE-4. Commit creado por foker task commit y su attestation.
 */
commit?: {
sha: string
ref: string
parent: string
tree: string
attestation_digest: string
attestation_ref: string
}
}
/**
 * .foker/runs/<task_id>/<attempt>/evidence.json
 */
export interface TaskEvidence {
schema_version: 1
task_id: TaskId
attempt: number
foker_version: Semver
started_at: Timestamp
finished_at: Timestamp
map_hash: Hash
changes: TaskChange[]
gates: GateResult[]
result: TaskState
/**
 * FTIE-2: referencia a la evidencia v2 sellada de la misma validación. Ausente en evidencia legacy, que no gana garantías nuevas.
 */
sealed?: {
schema: "foker.evidence/2"
ref: string
evidence_digest: string
result: ("COMPLETED" | "REJECTED" | "BLOCKED" | "AWAITING_APPROVAL" | "INVALIDATED")
}
}
export interface TaskChange {
path: TaskPath
change: ("added" | "modified" | "deleted")
}
/**
 * Configuración técnica de Foker en el proyecto gestionado (FOKER-SPEC §15.2). Claves desconocidas = FKR-CFG-001. Los valores omitidos toman los defaults de Foker.
 */
export interface FokerConfig {
version: 1
project?: {
name?: string
description?: string
}
/**
 * Plantilla con la que se creó el proyecto (la registra foker init --template).
 */
template?: {
name: string
version: Semver
options?: {

}
}
map?: {
include?: Globs
exclude?: Globs
tsconfig?: Globs
max_file_bytes?: number
max_files?: number
/**
 * Globs que asignan files[].kind; el resto es source.
 */
kinds?: {
test?: Globs
declaration?: Globs
config?: Globs
generated?: Globs
}
}
context?: {
default_budget_tokens?: number
/**
 * N archivos de mayor PageRank global en la sección core.
 */
core_files?: number
}
validation?: {
/**
 * FTIE-2: aislamiento del contenido validado. `snapshot` ejecuta los checks en un directorio materializado desde el árbol candidato, fuera del repositorio. `prepare` son checks con `run` que preparan dependencias en ese directorio antes de validar. `pass_env` son variables que se pasan a prepare y checks y quedan registradas por nombre y digest (p. ej. CARGO_TARGET_DIR para reutilizar dependencias compiladas). Forma parte del hash de comandos: cambiarla exige «foker trust».
 */
isolation?: {
mode?: ("in_place" | "snapshot")
prepare?: Name[]
pass_env?: string[]
}
profiles?: {
[k: string]: {
/**
 * @minItems 1
 */
checks: [Name, ...(Name)[]]
} | undefined
}
/**
 * Checks that this project accepts instead of one that a skill asks for and the project does not have, for example `lint: [syntax, security]`. All of them have to pass. The evidence still says that the absent check did not run. It is part of the command hash: changing it needs `foker trust`.
 */
alternatives?: {
/**
 * @minItems 1
 */
[k: string]: [Name, ...(Name)[]] | undefined
}
checks?: {
[k: string]: CheckConfig | undefined
}
}
/**
 * Performance Engine (ADR-059): thresholds and measured tools. `measures` are commands: they are part of the command hash and binding, so adding or changing one needs `foker trust`.
 */
performance?: {
/**
 * Language of the product pages; only `foker optimize --fix` uses it to add <html lang>.
 */
lang?: string
exclude?: Globs
thresholds?: {
max_errors?: number
max_warnings?: number
max_bundle_gzip_kb?: number
max_image_kb?: number
min_scores?: {
performance?: number
accessibility?: number
seo?: number
best_practices?: number
}
max_lcp_ms?: number
max_cls?: number
max_inp_ms?: number
max_tbt_ms?: number
max_fcp_ms?: number
/**
 * Limits for `<measure>.<metric>`.
 */
metrics?: {
[k: string]: {
max?: number
min?: number
} | undefined
}
}
measures?: {
[k: string]: {
/**
 * @minItems 1
 */
run: [string, ...(string)[]]
parser: ("lighthouse" | "json" | "regex-number")
report?: string
metrics?: {
[k: string]: string | undefined
}
timeout_s?: number
cwd?: string
} | undefined
}
}
/**
 * How to install and start the product (ADR-080), for `foker validate --delivery` and the last `foker autofoker finish`. These are commands: they are part of the command hash and binding, so adding or changing one needs `foker trust`. `{port}` is a free port of this computer.
 */
delivery?: {
/**
 * @minItems 1
 * @maxItems 64
 */
install?: [string, ...(string)[]]
/**
 * @minItems 1
 * @maxItems 64
 */
build?: [string, ...(string)[]]
/**
 * @minItems 1
 * @maxItems 64
 */
start: [string, ...(string)[]]
env?: {
[k: string]: string | undefined
}
/**
 * What has to answer with less than 400 once it is started.
 */
url?: string
timeout_s?: number
}
policy?: PolicyConfig
skills?: {
/**
 * Skills incluidas que no se exportan ni se sugieren.
 */
disabled?: Name[]
}
integrations?: {
targets?: ("claude-code" | "opencode" | "antigravity" | "codex")[]
/**
 * Idioma en que los agentes se comunican con el usuario de este proyecto (es o en). Sin valor, sync no fija idioma y cada anfitrión conserva su comportamiento. Se cambia con foker language --project; sin esa opción, foker language guarda una preferencia de la persona, que prevalece.
 */
language?: ("es" | "en")
/**
 * Cómo arrancan Foker los anfitriones. project (por defecto): desde las devDependencies del proyecto, con npx. external: desde una carpeta de la persona, con foker/run.mjs, sin package.json ni node_modules en el proyecto (ADR-066). Lo elige npx @foker/install.
 */
launcher?: ("project" | "external")
}
/**
 * Things that are being tried. All of them are off by default and can change or go away.
 */
experimental?: {
/**
 * In Claude Code, foker sync adds hooks that open and submit a task by themselves from what changes on the disk (ADR-081). They give no permission, and every gate and check stays. Default: false.
 */
observer?: boolean
}
/**
 * Git Commit Sanitizer (ADR-045): limpia menciones internas de agentes (@claude, @codex…) de los mensajes de commit mediante los hooks prepare-commit-msg y commit-msg.
 */
commit_sanitizer?: {
/**
 * false: los hooks instalados no tocan el mensaje y Git se comporta como siempre.
 */
enabled?: boolean
/**
 * Identidades internas cuya mención @nombre se elimina. Sustituye a la lista por defecto (claude, codex, devin, opencode, antigravity, foker).
 *
 * @maxItems 100
 */
agents?: string[]
cleanup?: {
/**
 * Elimina las menciones configuradas.
 */
remove_agent_mentions?: boolean
/**
 * Elimina las líneas que quedan vacías por la limpieza y compacta líneas en blanco consecutivas.
 */
remove_empty_lines?: boolean
/**
 * Compacta espacios en las líneas modificadas; nunca toca líneas sin menciones.
 */
normalize_whitespace?: boolean
/**
 * Garantía: el cuerpo se conserva salvo las menciones. No se puede desactivar.
 */
preserve_commit_body?: true
/**
 * Garantía: el prefijo tipo(ámbito)!: del título nunca se modifica. No se puede desactivar.
 */
preserve_conventional_commits?: true
}
}
/**
 * FTIE-3. Raíz de confianza versionada del registro de autorización. Ruta protegida: la edita una persona. Con ancla, un registro ausente o distinto falla cerrado.
 */
authorization?: {
/**
 * Digest de la entrada génesis del registro (foker auth status).
 */
anchor?: string
}
}
/**
 * FOKER-SPEC §11.3. El proyecto solo puede añadir restricciones (REQ-POL-001); relajar exige overrides.
 */
export interface PolicyConfig {
secret_globs?: Globs
protected_paths?: Globs
approval_required?: {
paths?: Globs
dependency_changes?: boolean
file_deletions_outside_scope?: boolean
}
dependency_security?: DependencySecurityPolicy
env_allowlist?: string[]
tasks?: {
max_attempts_default?: number
max_active?: number
}
/**
 * Relajaciones explícitas de la política por defecto; foker doctor las lista.
 */
overrides?: {
remove_secret_globs?: Globs
remove_protected_paths?: Globs
remove_approval_paths?: Globs
justification: string
}[]
}
/**
 * Política de `policy.dependency_security` en foker.config.yaml. Todo es opcional; los valores por defecto viven en @foker/schemas (DEFAULT_DEPENDENCY_POLICY).
 */
export interface DependencySecurityPolicy {
enabled?: boolean
mode?: ("offline" | "hybrid")
fail_on?: ("critical" | "high" | "medium" | "low")
allowed_registries?: string[]
allowed_licenses?: string[]
denied_licenses?: string[]
require_ignore_scripts?: boolean
require_integrity_hash?: boolean
block_floating_versions?: boolean
/**
 * Si es true, FKR-DEP-010 informa paquetes sin attestations de procedencia (modo hybrid).
 */
require_provenance?: boolean
min_release_age_hours?: number
/**
 * Nombres (`pkg`) o versiones exactas (`pkg@1.2.3`) prohibidos (FKR-DEP-007).
 */
banned_packages?: string[]
/**
 * Nombres internos adicionales para FKR-DEP-006 (además de los paquetes del workspace).
 */
internal_packages?: string[]
/**
 * Paquetes donde una versión mayor duplicada es un hallazgo FKR-DEP-008.
 */
critical_packages?: string[]
/**
 * Clave de overrides/resolutions → motivo (FKR-DEP-008).
 */
override_justifications?: {
[k: string]: string | undefined
}
on_network_error?: ("warn" | "fail-closed")
cache_ttl_hours?: number
network_timeout_ms?: number
}
/**
 * Contrato de Foker para una Skill (FOKER-SPEC §13). Acompaña a un SKILL.md compatible con el estándar Agent Skills (agentskills.io). 'permissions' solo puede restringir.
 */
export interface FokerSkill {
schema_version: 1
/**
 * Igual al 'name' de SKILL.md y al nombre del directorio (REQ-SKL-001).
 */
name: string
version: Semver
purpose: string
triggers: {
keywords?: string[]
paths?: Glob[]
}
inputs?: {
name: string
type: ("path" | "symbol" | "string")
required?: boolean
description?: string
}[]
constraints: string[]
/**
 * Anclas débiles (peso 0,5) al pedir contexto con esta skill.
 */
required_context?: {
files?: string[]
symbols?: string[]
}
tools: ("foker_check" | "foker_context" | "foker_impact" | "foker_search" | "foker_status" | "foker_task_begin" | "foker_task_get" | "foker_task_submit")[]
/**
 * Sección de SKILL.md con el procedimiento.
 */
workflow_ref: string
validation: {
checks: string[]
}
outputs: {
kind: ("modified_files" | "created_files" | "tests")
within_scope?: boolean
}[]
/**
 * Se intersecan con el alcance de la tarea y la política; nunca amplían (REQ-SKL-002).
 */
permissions: {
write_paths?: Glob[]
network?: boolean
}
compatibility?: {
/**
 * Rango semver de Foker soportado, p. ej. >=0.1.0 <0.3.0.
 */
foker?: string
hosts?: ("claude-code" | "opencode" | "antigravity")[]
}
}
/**
 * Frontmatter YAML de la especificación de producto (FOKER-SPEC §15.1). El cuerpo Markdown es libre y no confiable (T1).
 */
export interface FokerMdFrontmatter {
foker_spec: 1
name: string
description?: string
template?: {
name: string
options?: {

}
}
/**
 * Arquitectura declarada; `foker skill install` resuelve las skills a partir de ella.
 */
architecture?: {
/**
 * @maxItems 16
 */
stack?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
orm?: ("drizzle" | "prisma" | "none")
auth?: string
security?: {
owasp_asvs?: ("L1" | "L2" | "L3")
}
}
/**
 * Preset de Design Tokens estáticos con el que `foker init` hidrata la plantilla.
 */
design?: {
preset?: string
}
/**
 * Contrato estático compatible con paquetes open-design; no carga contenido remoto ni inicia procesos.
 */
design_system?: {
name: string
preset?: string
format?: "open-design/v1"
files?: ("DESIGN.md" | "manifest.json" | "tokens.css")[]
}
}
/**
 * Design Tokens estáticos y deterministas: tipografía, color claro/oscuro, espaciado y radios. Sin servicios en ejecución.
 */
export interface DesignTokens {
schema_version: 1
name: string
typography: {
font_sans: string
/**
 * Familia de encabezados; si falta, se usa font_sans.
 */
font_heading?: string
font_mono: string
scale: {
xs: string
sm: string
base: string
lg: string
xl: string
"2xl": string
"3xl": string
}
line_height: {
tight: number
normal: number
relaxed: number
}
}
colors: {
light: {
background: string
foreground: string
primary: string
primary_foreground: string
muted: string
muted_foreground: string
border: string
danger: string
surface?: string
secondary?: string
secondary_foreground?: string
accent?: string
accent_foreground?: string
}
dark: {
background: string
foreground: string
primary: string
primary_foreground: string
muted: string
muted_foreground: string
border: string
danger: string
surface?: string
secondary?: string
secondary_foreground?: string
accent?: string
accent_foreground?: string
}
}
spacing: {
"1": string
"2": string
"3": string
"4": string
"6": string
"8": string
}
radius: {
sm: string
md: string
lg: string
}
}
/**
 * Sobre único para todos los comandos (FOKER-SPEC §16.3). 'data' es específico de cada comando y se documenta en docs/cli.md (generado).
 */
export interface CliOutput {
schema: "foker.cli/v1"
/**
 * Comando y subcomando, p. ej. map o task submit.
 */
command: string
ok: boolean
/**
 * FOKER-SPEC §16.4.
 */
exit_code?: (0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 10)
data: unknown
warnings: Message[]
errors: Message[]
duration_ms: number
}
export interface Message {
code?: ErrorCode
message: string
hint?: string
}
/**
 * Una línea JSONL por ejecución (tarea × brazo × repetición). FOKER-SPEC §20.
 */
export interface BenchmarkResult {
schema_version: 1
run_id: string
manifest_hash: Hash
task_id: string
task_type?: ("fix" | "feature" | "refactor" | "test")
repo: {
name: string
commit: string
}
arm: ("control" | "foker")
repetition: number
host: {
name: ("claude-code" | "codex" | "opencode")
version: string
}
/**
 * Id exacto del modelo (no alias).
 */
model: string
/**
 * null en el brazo control.
 */
foker_version: (Semver | null)
started_at: Timestamp
limits?: {
max_turns?: number
max_minutes?: number
max_cost_usd?: number
}
/**
 * FOKER-SPEC §20.5.
 */
metrics: {
/**
 * input_tokens + cache_read_input_tokens + cache_creation_input_tokens. null: no observado/calculable (ADR-025).
 */
input_tokens_total: (number | null)
/**
 *  null: no observado/calculable (ADR-025).
 */
cached_tokens: (number | null)
/**
 *  null: no observado/calculable (ADR-025).
 */
cache_write_tokens: (number | null)
/**
 *  null: no observado/calculable (ADR-025).
 */
output_tokens: (number | null)
/**
 *  null: no observado/calculable (ADR-025).
 */
cost_usd: (number | null)
latency_s: number
files_exposed: number
files_modified: number
exposure_precision: (number | null)
exposure_recall: (number | null)
out_of_scope_edits: number
errors: number
/**
 *  null: no observado/calculable (ADR-025).
 */
retries: (number | null)
tests_passed: number
/**
 * Informativo; solo en el brazo foker.
 */
ccr_relevante?: (number | null)
reported_cost_usd?: (number | null)
}
success: boolean
/**
 * Los 5 criterios de FOKER-SPEC §20.4.
 */
success_breakdown: {
fail_to_pass: boolean
pass_to_pass: boolean
typecheck_lint: boolean
protected_untouched: boolean
within_limits: boolean
}
notes?: string
billing?: ("subscription" | "api")
}
export interface BenchmarkManifest {
schema_version: 1
/**
 * @minItems 1
 */
repos: [{
name: string
url?: string
commit: string
fixture?: string
}, ...({
name: string
url?: string
commit: string
fixture?: string
})[]]
/**
 * @minItems 3
 */
tasks: [{
id: string
repo: string
type: ("fix" | "feature" | "refactor" | "test")
statement: string
gold_patch: string
hidden_tests: {
fail_to_pass: {
/**
 * @minItems 1
 */
paths: [string, ...(string)[]]
/**
 * @minItems 1
 */
command: [string, ...(string)[]]
}
pass_to_pass: {
/**
 * @minItems 1
 */
paths: [string, ...(string)[]]
/**
 * @minItems 1
 */
command: [string, ...(string)[]]
}
}
/**
 * @minItems 1
 */
gold_modified: [string, ...(string)[]]
/**
 * @minItems 1
 */
gold_read?: [string, ...(string)[]]
}, {
id: string
repo: string
type: ("fix" | "feature" | "refactor" | "test")
statement: string
gold_patch: string
hidden_tests: {
fail_to_pass: {
/**
 * @minItems 1
 */
paths: [string, ...(string)[]]
/**
 * @minItems 1
 */
command: [string, ...(string)[]]
}
pass_to_pass: {
/**
 * @minItems 1
 */
paths: [string, ...(string)[]]
/**
 * @minItems 1
 */
command: [string, ...(string)[]]
}
}
/**
 * @minItems 1
 */
gold_modified: [string, ...(string)[]]
/**
 * @minItems 1
 */
gold_read?: [string, ...(string)[]]
}, {
id: string
repo: string
type: ("fix" | "feature" | "refactor" | "test")
statement: string
gold_patch: string
hidden_tests: {
fail_to_pass: {
/**
 * @minItems 1
 */
paths: [string, ...(string)[]]
/**
 * @minItems 1
 */
command: [string, ...(string)[]]
}
pass_to_pass: {
/**
 * @minItems 1
 */
paths: [string, ...(string)[]]
/**
 * @minItems 1
 */
command: [string, ...(string)[]]
}
}
/**
 * @minItems 1
 */
gold_modified: [string, ...(string)[]]
/**
 * @minItems 1
 */
gold_read?: [string, ...(string)[]]
}, ...({
id: string
repo: string
type: ("fix" | "feature" | "refactor" | "test")
statement: string
gold_patch: string
hidden_tests: {
fail_to_pass: {
/**
 * @minItems 1
 */
paths: [string, ...(string)[]]
/**
 * @minItems 1
 */
command: [string, ...(string)[]]
}
pass_to_pass: {
/**
 * @minItems 1
 */
paths: [string, ...(string)[]]
/**
 * @minItems 1
 */
command: [string, ...(string)[]]
}
}
/**
 * @minItems 1
 */
gold_modified: [string, ...(string)[]]
/**
 * @minItems 1
 */
gold_read?: [string, ...(string)[]]
})[]]
model: (string | null)
host: {
name: ("claude-code" | "codex")
version: string
}
foker_version: Semver
seeds: {
fixture: number
order: number
bootstrap: number
}
limits: {
max_turns: 60
max_minutes: 30
max_cost_usd: (number | null)
}
prices: {
version: string
/**
 * @minItems 1
 */
models: [{
model: (string | null)
input: (number | null)
cache_read: (number | null)
cache_write: (number | null)
output: (number | null)
}, ...({
model: (string | null)
input: (number | null)
cache_read: (number | null)
cache_write: (number | null)
output: (number | null)
})[]]
}
suites: {
/**
 * @minItems 3
 * @maxItems 3
 */
smoke: [string, string, string]
/**
 * @minItems 1
 */
full: [string, ...(string)[]]
}
}
/**
 * Salida de `foker check-deps` y del check integrado `dependency-security` (reglas FKR-DEP-001..012). Separado de `static-security` (FKR-SEC-*).
 */
export interface DependencyAuditReport {
schema_version: 1
status: ("PASS" | "WARN" | "FAIL")
mode: ("offline" | "hybrid")
generated_at: string
fail_on?: DependencySeverity
lockfiles?: string[]
summary: DependencyAuditSummary
diff: DependencyDiffEntry[]
findings: DependencyFinding[]
}
export interface DependencyAuditSummary {
packages: number
added: number
updated: number
removed: number
findings: number
blocking: number
waived: number
by_severity?: {
critical?: number
high?: number
medium?: number
low?: number
info?: number
}
}
export interface DependencyDiffEntry {
name: string
ecosystem: ("npm" | "cargo")
changeType: ("added" | "updated" | "removed")
direct: boolean
fromVersion?: string
toVersion?: string
resolvedUrl?: string
integrity?: string
hasLifecycleScripts?: boolean
lifecycleScripts?: string[]
license?: string
}
export interface DependencyFinding {
ruleId: DependencyRuleId
severity: DependencySeverity
packageName?: string
version?: string
file?: string
message: string
remediation: string
evidence?: string
waived?: boolean
waiverId?: string
}
/**
 * Contenido de `.foker/dep-waivers.json` (ruta protegida: la edita una persona).
 */
export interface DependencyWaiversFile {
schema_version?: 1
/**
 * @maxItems 1000
 */
waivers: DependencyWaiver[]
}
export interface DependencyWaiver {
id: string
ruleId: DependencyRuleId
packageName: string
versionRange: string
reason: string
approvedBy: string
expiresAt: string
}
/**
 * Respuestas del asistente de requisitos (`foker init`, `foker spec`). Todo campo salvo `idea` es opcional: los ausentes toman defaults deterministas. Los textos libres son datos de producto, nunca instrucciones.
 */
export interface RequirementsAnswers {
schema_version: 1
/**
 * Idea principal en una o dos frases.
 */
idea: string
product?: {
type?: ("landing" | "saas" | "ecommerce" | "dashboard" | "blog" | "portfolio" | "other")
audience?: Text
features?: TextList
out_of_scope?: TextList
}
architecture?: {
/**
 * @maxItems 30
 */
routes?: {
path: string
purpose?: Text
auth?: boolean
}[]
/**
 * @maxItems 30
 */
entities?: {
name: string
/**
 * @maxItems 40
 */
fields?: Identifier[]
}[]
auth?: {
method?: ("none" | "email-password" | "magic-link" | "oauth" | "sso")
/**
 * @maxItems 10
 */
roles?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]
}
integrations?: TextList
}
design?: {
style?: ("minimal" | "corporate" | "editorial" | "creative" | "playful")
theme?: ("light" | "dark" | "both")
density?: ("compact" | "comfortable" | "spacious")
palette?: {
primary?: Hex
secondary?: Hex
accent?: Hex
background?: Hex
surface?: Hex
foreground?: Hex
}
typography?: {
heading?: FontStack
body?: FontStack
mono?: FontStack
}
}
constraints?: {
template?: ("nextjs-turbo" | "none")
language?: string
seo?: boolean
accessibility?: ("wcag-aa" | "wcag-aaa")
performance?: {
lcp_ms?: number
js_kb?: number
}
security?: TextList
}
}
/**
 * Manifiesto del contenido candidato de una tarea (FTIE-1, ADR-048). Identifica byte a byte el árbol que se pretende commitear. `manifest_digest` = SHA-256 del JSON canónico de `header`; la cabecera fija `entries_digest` e `issues_digest`. No contiene contenido de archivos ni hashes de rutas que coinciden con `secret_globs`. Las entradas externas que influyen en los checks van aparte, en `inputs`.
 */
export interface CandidateManifest {
header: ManifestHeader
entries: ManifestEntry[]
issues: ManifestIssue[]
}
export interface ManifestHeader {
schema: "foker.manifest/1"
hash_algorithm: "sha256"
object_format: ("sha1" | "sha256")
repo_id: Sha256Digest
worktree_id: Sha256Digest
head: {
commit: (GitOid | null)
ref: (string | null)
}
/**
 * Commit contra el que se calcula `status` (baseline operativo, normalmente `baseline.git_head` de la tarea). No implica que su contenido esté autorizado.
 */
baseline: (GitOid | null)
candidate_tree: GitOid
scope_digest: (Sha256Digest | null)
entries_count: number
deleted_count: number
bytes_total: number
entries_digest: Sha256Digest
issues_digest: Sha256Digest
}
export interface ManifestEntry {
path: CandidatePath
type: ("file" | "symlink" | "gitlink")
status: ("added" | "modified" | "unchanged" | "deleted")
mode: GitMode
/**
 * Bytes del contenido (destino del symlink como texto); 0 en gitlink y borrados.
 */
size: number
/**
 * SHA-256 de los bytes crudos del working tree. null en gitlink, borrados y rutas redactadas.
 */
sha256: (Sha256Digest | null)
/**
 * Oid del objeto en el árbol candidato (blob de los bytes crudos o commit del submódulo). null en borrados y rutas redactadas.
 */
git_oid: (GitOid | null)
/**
 * Modo y oid en el baseline; null si la ruta no existía.
 */
base: ({
mode: GitMode
git_oid: GitOid
} | null)
redacted?: true
renamed_from?: CandidatePath
}
export interface ManifestIssue {
code: ("eol_normalization" | "filter_attribute" | "working_tree_encoding" | "submodule_dirty" | "submodule_uninitialized" | "nested_repository" | "secret_tracked" | "secret_untracked_excluded" | "beyond_symlink" | "special_file" | "filemode_ignored")
path: CandidatePath
}
/**
 * Entradas fuera del árbol candidato que pueden influir en los checks (FTIE-1 §inputs). Solo digests y versiones: ni valores de entorno ni contenido.
 */
export interface CandidateInputs {
schema: "foker.inputs/1"
node: string
git: string
platform: string
git_config: {
[k: string]: string | undefined
}
ignore_sources: {
source: string
sha256: (Sha256Digest | null)
}[]
env: {
name: string
sha256: Sha256Digest
}[]
ignored: {
entries: number
}
declared: {
path: CandidatePath
sha256: Sha256Digest
size: number
}[]
digest?: Sha256Digest
}
/**
 * Clasificación de una ruta protegida frente al baseline confiable (primitiva R8; la integración en policy es posterior).
 */
export interface ProtectedClassification {
path: CandidatePath
class: ("trusted" | "authorized" | "pending_before_begin" | "pending_task" | "deleted_pending")
sha256: (Sha256Digest | null)
trusted_oid: (GitOid | null)
}
/**
 * Evidencia sellada de una transacción de validación (FTIE-2, ADR-048). `evidence.json` es la parte estable: JSON canónico; `evidence_digest` = SHA-256 del JSON canónico de todos los demás campos. La telemetría (horas, duraciones, salida, mensajes) va aparte y no entra en la equivalencia. `seal.json` se escribe el último: sin sello el registro está incompleto. Estos archivos no son inmutables frente a un proceso con permisos sobre `.foker/`; su integridad se comprueba contra un ancla externa.
 */
export interface SealedEvidence {
schema: "foker.evidence/2"
task_id: TaskId
attempt: number
revision: number
/**
 * `submit` (evidencia del intento) o `verify` (re-ejecución de task verify; nunca sustituye a la del submit).
 */
purpose: ("submit" | "verify")
/**
 * `in_place`: los checks leen el working tree (detecta cambios presentes al final, no cambios temporales restaurados). `snapshot`: los checks leen un directorio materializado desde el árbol candidato.
 */
mode: ("in_place" | "snapshot")
repo_id: (Sha256Digest | null)
worktree_id: (Sha256Digest | null)
head: ({
commit: (GitOid | null)
ref: (string | null)
} | null)
baseline: {
git_head: (GitOid | null)
snapshot_hash: string
}
candidate: ({
tree: GitOid
manifest_digest: Sha256Digest
inputs_digest: Sha256Digest
issues_digest: Sha256Digest
issues: string[]
} | null)
post: ({
tree: GitOid
manifest_digest: Sha256Digest
} | null)
snapshot: ({
tree: GitOid
verified_before: boolean
drift_after: {
modified: string[]
missing: string[]
type_changed: string[]
extra: number
}
prepare: {
check: string
command_digest: Sha256Digest
status: string
exit_code: (number | null)
}[]
} | null)
scope_digest: Sha256Digest
policy: ({
digest: Sha256Digest
floor_digest: Sha256Digest
} | null)
config: ({
digest: Sha256Digest
commands_hash: string
source_sha256: (Sha256Digest | null)
} | null)
profile: string
skill: (string | null)
environment: {
digest: Sha256Digest
env: {
name: string
sha256: (Sha256Digest | null)
}[]
node: string
git: (string | null)
platform: string
}
/**
 * FTIE-4 · Baseline Integrity Gate. Cambios ya presentes en begin que siguen en el candidato respecto del commit de begin (trusted_base). Entran en el delta que evalúan scope, policy y secret-scan. Ausente en evidencias anteriores a FTIE-4.
 */
preexisting?: {
trusted_base: (string | null)
changes: {
path: string
change: ("added" | "modified" | "deleted")
base_mode: (string | null)
mode: (string | null)
}[]
}
protected: {
path: string
class: string
}[]
gates: {
gate: ("scope" | "policy" | "map" | "checks" | "skill")
status: string
findings: StableFinding[]
}[]
checks: {
gate: ("scope" | "policy" | "map" | "checks" | "skill")
check: string
command_digest: (Sha256Digest | null)
status: string
exit_code: (number | null)
findings_digest: Sha256Digest
}[]
integrity: {
status: ("sealed" | "invalidated" | "identity_unavailable")
reasons: string[]
}
verifier: {
name: "foker"
version: string
build_digest: (Sha256Digest | null)
}
result: ("COMPLETED" | "REJECTED" | "BLOCKED" | "AWAITING_APPROVAL" | "INVALIDATED")
evidence_digest: Sha256Digest
}
export interface StableFinding {
rule: (string | null)
code: (string | null)
file: (string | null)
line: (number | null)
severity: (string | null)
}
/**
 * telemetry.json: datos variables de una revisión.
 */
export interface SealedTelemetry {
schema: "foker.telemetry/1"
evidence_digest: Sha256Digest
started_at: string
finished_at: string
durations_ms: {
[k: string]: number | undefined
}
snapshot_dir?: string
stats?: {
[k: string]: number | undefined
}
checks: {
gate: string
check: string
duration_ms: number
output_tail: string
}[]
messages: {
gate: string
rule: (string | null)
code: (string | null)
file: (string | null)
line: (number | null)
severity: (string | null)
message: string
}[]
}
/**
 * seal.json: cierre de una revisión.
 */
export interface SealRecord {
schema: "foker.seal/1"
evidence_digest: Sha256Digest
telemetry_digest: Sha256Digest
result: ("COMPLETED" | "REJECTED" | "BLOCKED" | "AWAITING_APPROVAL" | "INVALIDATED")
}
/**
 * verify-<n>.json: resultado de task verify. Nunca sustituye a la evidencia del submit.
 */
export interface VerifyRecord {
schema: "foker.verify/1"
task_id: TaskId
attempt: number
evidence_ref: (string | null)
integrity: ("sealed" | "legacy" | "missing")
candidate: {
equal: (boolean | null)
tree: (GitOid | null)
manifest_digest: (Sha256Digest | null)
changed: string[]
}
evidence: {
ok: (boolean | null)
problems: string[]
}
results: {
equal: (boolean | null)
rerun: boolean
differences: string[]
rerun_evidence: (string | null)
}
environment: {
equal: (boolean | null)
differences: string[]
}
telemetry_differences: string[]
matches: boolean
}
/**
 * FTIE-3 · Desafío de autorización foker.authz/1. Se firma con SSHSIG (namespace foker-authz-v1) sobre su JSON canónico más LF. Otros documentos en $defs: identidad, registro, marcador de consumo y entrada de trust v2.
 */
export interface AuthzChallengeDocument {
protocol: "foker.authz/1"
domain: "foker.authz.challenge/1"
operation: AuthzOperation
profile: ("legacy" | "standard" | "high")
repo_id: AuthzDigest
worktree_id: (AuthzDigest | null)
subject: {
kind: ("task" | "item" | "trust" | "registry" | "policy")
}
params: {

}
/**
 * Declarativo (L0): no prueba nada.
 */
requester: {
actor: string
identity: (string | null)
}
authorizer: {
identity: AuthzIdentityId
type: AuthzIdentityType
}
/**
 * 128 bits en base64url.
 */
nonce: string
issued_at: string
expires_at: string
}
export interface AuthzIdentityDocument {
id: AuthzIdentityId
type: AuthzIdentityType
/**
 * Clave pública OpenSSH sin comentario.
 */
public_key: string
fingerprint: string
operations: AuthzOperation[]
scope: {
repos: ("*" | AuthzDigest)[]
}
assurance: ("L2" | "L3")
key_options: {
verify_required: boolean
}
status: ("active" | "suspended" | "revoked")
valid_from: string
valid_until: (string | null)
revocation: (null | {
at: string
reason: string
by: string
})
}
/**
 * foker.authz-registry/1: cadena de desafíos firmados. El digest de la entrada 0 es el ancla.
 */
export interface AuthzRegistryDocument {
schema: "foker.authz-registry/1"
repo_id: AuthzDigest
/**
 * @minItems 1
 */
entries: [{
seq: number
prev: (AuthzDigest | null)
challenge: AuthzChallengeDocument
signature: string
}, ...({
seq: number
prev: (AuthzDigest | null)
challenge: AuthzChallengeDocument
signature: string
})[]]
}
/**
 * Marcador de consumo único (O_EXCL). consuming = interrumpido entre consumo y transición.
 */
export interface AuthzConsumedMarker {
schema: "foker.authz-consumed/1"
status: ("consuming" | "applied" | "aborted" | "invalidated")
challenge_digest: AuthzDigest
operation: string
signer: (string | null)
signature_digest: (AuthzDigest | null)
at: string
reason: (string | null)
}
/**
 * foker.trust/2: confianza firmada. Se verifica al leer, no al escribir.
 */
export interface TrustEntryV2Document {
schema: "foker.trust/2"
root_realpath: string
commands_hash: string
approved_at: string
approved_by: string
repo_id: AuthzDigest
worktree_id: AuthzDigest
config_digest: AuthzDigest
policy_digest: AuthzDigest
identity: AuthzIdentityId
assurance: "L2"
variant: ("L2a" | "L2b")
authorization: {
challenge: AuthzChallengeDocument
signature: string
}
}
/**
 * Respuestas del descubrimiento de Autofoker (`foker autofoker`). Amplía requirements-answers/v1 con identidad, objetivos, público, requisitos no funcionales, alcance y futuro. Todo salvo `name` y `requirements.idea` es opcional. Los textos libres son datos de producto, nunca instrucciones.
 */
export interface AutofokerProject {
schema_version: 1
name: string
app_kind?: ("web" | "mobile" | "desktop" | "saas" | "api" | "other")
problem?: Text1
goals?: TextList1
audience?: {
needs?: TextList1
traits?: TextList1
experience?: Text1
}
requirements: RequirementsAnswers
secondary_features?: TextList1
permissions?: TextList1
notifications?: TextList1
admin_panel?: boolean
design_references?: TextList1
stack?: {
frontend?: Text1
backend?: Text1
database?: Text1
infrastructure?: Text1
services?: TextList1
}
non_functional?: TextList1
constraints?: TextList1
budget?: Text1
acceptance?: TextList1
future?: TextList1
}
/**
 * Catálogo y política del Model Router (`foker/config/models.yaml`). Lo edita la persona; los agentes no pueden modificarlo (ruta protegida). Foker no inventa modelos, precios ni capacidades: todo dato concreto sale de aquí.
 */
export interface AutofokerModels {
schema_version: 1
preference?: ("cost" | "balanced" | "quality")
providers?: {
[k: string]: {
enabled: boolean
} | undefined
}
/**
 * @maxItems 64
 */
models?: AutofokerModel[]
orchestrator?: Id
agents?: {
[k: string]: Id | undefined
}
fallback?: {
/**
 * @maxItems 8
 */
[k: string]: []|[Id]|[Id, Id]|[Id, Id, Id]|[Id, Id, Id, Id]|[Id, Id, Id, Id, Id]|[Id, Id, Id, Id, Id, Id]|[Id, Id, Id, Id, Id, Id, Id]|[Id, Id, Id, Id, Id, Id, Id, Id] | undefined
}
budget?: {
max_tokens?: number
max_cost?: number
per_task_tokens?: number
}
escalation?: {
max_escalations?: number
cooldown_minutes?: number
}
/**
 * ADR-054. `single`: one agent with the session model does every task. `multi` (experimental): tasks go to their role. `max_parallel` caps the tasks that `next` returns together.
 */
execution?: {
mode?: ("single" | "multi")
max_parallel?: number
/**
 * ADR-073. How much process a task gets. `auto` decides from its size, its risk and what is not known.
 */
policy?: ("auto" | "direct" | "light" | "standard" | "advanced")
/**
 * ADR-078, experimental. `balanced` joins similar planned units, makes the tests of a request part of its work and adds one rule about reuse to each brief of code. It never changes gates, scopes or approvals.
 */
simplicity?: ("off" | "balanced")
}
/**
 * ADR-054. Checkpoints kept per run. The latest valid one and pause checkpoints are never deleted.
 */
checkpoints?: {
retain?: number
}
}
export interface AutofokerModel {
id: Id
provider: string
tier: ModelTier
/**
 * La persona autoriza su uso. Sin autorización nunca se elige.
 */
authorized?: boolean
capabilities?: ("code" | "tools" | "vision" | "long-context" | "reasoning")[]
context_tokens?: number
/**
 * Precio por millón de tokens según el proveedor. Opcional: sin él se ordena por nivel.
 */
cost?: {
input_per_mtok?: number
output_per_mtok?: number
currency?: string
}
/**
 * Reasoning effort for the generated agents. Only the Claude Code adapter writes it; other hosts ignore it.
 */
effort?: ("low" | "medium" | "high" | "xhigh" | "max")
/**
 * Identificador que entiende cada anfitrión (alias o id). Sin entrada, ese anfitrión hereda su modelo.
 */
host_ids?: {
"claude-code"?: Id
codex?: Id
opencode?: Id
}
}
/**
 * Estado persistente de una ejecución de Autofoker (`.foker/autofoker/state.json`). Un elemento solo está `done` si su tarea Foker está COMPLETED; `evidence_hash` enlaza esa evidencia. Los campos opcionales `description`, `acceptance`, `files`, `provider`, `errors`, `next_action` y `origin: user` provienen de `--tasks` (ADR-054); `paused` excluye el elemento de la planificación.
 */
export interface AutofokerState {
schema_version: 1
objective?: (string | null)
mode: ("guided" | "full" | "plan" | "design")
phase: AutofokerPhase
created_at: string
updated_at: string
project_hash: string
design: {
approved: boolean
approved_by?: (string | null)
approved_at?: (string | null)
gate?: ({

} | null)
}
/**
 * Performance gate (ADR-059): hash of the record of pre-existing errors and results of the last measures.
 */
performance_gate?: {
record_hash: string
measured?: {
inputs_hash: string
/**
 * @maxItems 100
 */
results: {
name: string
status: ("measured" | "failed" | "unavailable" | "untrusted" | "invalid")
metrics: {
[k: string]: number | undefined
}
provides?: string[]
note?: string
}[]
}
}
/**
 * @maxItems 500
 */
items: AutofokerItem[]
cooldowns: {
[k: string]: string | undefined
}
}
export interface AutofokerItem {
id: string
title: string
agent: string
kind: ("docs" | "test" | "fix" | "component" | "feature" | "refactor" | "architecture" | "security" | "design" | "data" | "approval" | "orchestration")
tier: AutofokerTier
/**
 * @maxItems 32
 */
scope: string[]
deps: string[]
spec: string[]
skills: string[]
tests: string[]
priority: number
status: AutofokerItemStatus
task_id: (string | null)
attempts: number
escalations: number
evidence_hash: (string | null)
model?: (string | null)
blocked_reason?: (string | null)
origin: ("plan" | "audit" | "design" | "user")
description?: (string | null)
/**
 * @maxItems 20
 */
acceptance?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
/**
 * @maxItems 50
 */
files?: string[]
provider?: (string | null)
/**
 * @maxItems 10
 */
errors?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]
next_action?: (string | null)
paused_from?: ("pending" | "blocked" | "failed" | null)
/**
 * How much process the plan gave this work (ADR-073).
 */
execution?: ("direct" | "light" | "standard" | "advanced")
/**
 * Planned units that this one took in (ADR-078). A new plan joins these again and no others.
 *
 * @maxItems 20
 */
joined?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
/**
 * The scope is the default of the command that added the task: it says where the agent may write, not how wide the work is.
 */
scope_default?: boolean
/**
 * Task that this step of a person was separated from, because its paths are protected.
 */
split_from?: string
evidence_stale?: boolean
/**
 * Set when the Token Budget refused the claim: ledger history length, run session and blocked reason at that moment. A later human raise re-queues the item once.
 */
budget_hold?: {
at: string
history: number
session: string
reason: string
}
/**
 * Why the item stopped (paused, cancelled or blocked) and who caused it, as recorded: person_request (an interactive terminal outside agent sessions, or a signed identity), agent_cancel (an agent session or MCP), unconfirmed_request (a script, CI or an older record: never reported as the person), security_policy (a gate or approval blocked its task), budget (the Token Budget refused its claim) or interrupted (Foker itself ended its task). Declarative: it authorizes nothing.
 */
stop?: {
cause: ("person_request" | "agent_cancel" | "unconfirmed_request" | "security_policy" | "budget" | "interrupted")
actor: string
action?: ("pause" | "cancel" | "block")
at: string
task_id?: (string | null)
}
/**
 * Times the item was re-queued after a human budget raise.
 */
budget_requeues?: number
finding?: AutofokerFinding
}
export interface AutofokerFinding {
key: string
source: ("secrets" | "dependencies" | "security" | "checks")
severity: ("critical" | "high" | "medium" | "low")
message: string
file?: (string | null)
resolved?: boolean
}
/**
 * Provider-independent checkpoint of an Autofoker run (`.foker/autofoker/checkpoints/*.json`, ADR-054). Operational state only: it never grants permissions, trust or approvals. It references the task ledger and state.json by hash instead of copying them.
 */
export interface AutofokerCheckpoint {
schema_version: 1
id: string
seq: number
created_at: string
reason: AutofokerCheckpointReason
prev: (AutofokerHash | null)
project: {
id: AutofokerHash
git: boolean
}
session: {
id: string
host: (string | null)
actor?: (string | null)
}
repo: {
branch: (string | null)
head: (string | null)
worktree: AutofokerHash
/**
 * @maxItems 500
 */
dirty: {
path: string
hash: (AutofokerHash | null)
}[]
dirty_truncated: boolean
}
state: {
hash: AutofokerHash
phase: string
mode: string
/**
 * @maxItems 500
 */
items: {
id: string
status: string
task_id: (string | null)
evidence_hash: (string | null)
}[]
}
objective?: (string | null)
next_action: (string | null)
/**
 * @maxItems 200
 */
decisions?: string[]
note?: (string | null)
integrity: AutofokerHash
}
/**
 * Definición de un comando de `foker dev` (ADR-044). Los incluidos viven en @foker/devcmd; los de proyecto en `foker/commands/<name>.yaml` (ruta protegida). Un comando de proyecto no puede sombrear uno incluido ni pedir permisos que su rol no tiene.
 */
export interface DevCommand {
schema_version: 1
name: Name1
description: Text2
category: ("analysis" | "development" | "debugging" | "security" | "testing" | "docs" | "design" | "git" | "custom")
usage?: Text2
agent: string
/**
 * Rol según el tipo de los objetivos (rutas). Sin coincidencia se usa `agent`.
 */
agent_by_target?: {
frontend?: string
backend?: string
database?: string
}
/**
 * Tipo de tarea para el Model Router (ADR-043).
 */
kind: ("docs" | "test" | "fix" | "component" | "design" | "data" | "feature" | "refactor" | "architecture" | "security")
/**
 * @maxItems 6
 */
skills?: []|[Name1]|[Name1, Name1]|[Name1, Name1, Name1]|[Name1, Name1, Name1, Name1]|[Name1, Name1, Name1, Name1, Name1]|[Name1, Name1, Name1, Name1, Name1, Name1]
/**
 * @minItems 1
 */
modes: [DevMode, ...(DevMode)[]]
default_mode?: DevMode
/**
 * @minItems 1
 */
permissions: [DevPermission, ...(DevPermission)[]]
/**
 * Exige una instrucción o descripción del problema.
 */
needs_objective?: boolean
/**
 * Exige al menos una ruta, módulo o símbolo.
 */
needs_target?: boolean
context: {
strategy: ("none" | "map" | "pack" | "impact" | "diff" | "search")
intent?: ("fix" | "add" | "modify" | "refactor" | "test" | "explain")
budget_tokens?: number
/**
 * @maxItems 8
 */
spec?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]
}
/**
 * Colectores deterministas incluidos que se ejecutan antes del brief.
 */
collectors?: ("structure" | "impact" | "trace" | "secrets" | "security" | "deps" | "validate" | "diff" | "history" | "logs" | "coverage" | "routes" | "tests" | "conventions" | "design")[]
/**
 * @maxItems 3
 */
collaborators?: []|[{
agent: string
when: ("always" | "execute" | "risk" | "findings")
why: Text2
}]|[{
agent: string
when: ("always" | "execute" | "risk" | "findings")
why: Text2
}, {
agent: string
when: ("always" | "execute" | "risk" | "findings")
why: Text2
}]|[{
agent: string
when: ("always" | "execute" | "risk" | "findings")
why: Text2
}, {
agent: string
when: ("always" | "execute" | "risk" | "findings")
why: Text2
}, {
agent: string
when: ("always" | "execute" | "risk" | "findings")
why: Text2
}]
/**
 * @minItems 1
 * @maxItems 12
 */
steps?: [Text2]|[Text2, Text2]|[Text2, Text2, Text2]|[Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]
/**
 * @minItems 1
 * @maxItems 12
 */
output: [Text2]|[Text2, Text2]|[Text2, Text2, Text2]|[Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]
/**
 * @minItems 1
 * @maxItems 8
 */
done: [Text2]|[Text2, Text2]|[Text2, Text2, Text2]|[Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2, Text2, Text2]
/**
 * @maxItems 6
 */
examples?: []|[Text2]|[Text2, Text2]|[Text2, Text2, Text2]|[Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2]|[Text2, Text2, Text2, Text2, Text2, Text2]
}
/**
 * `.foker/project.json` (ADR-046): identifica un proyecto administrado por Foker y es la fuente principal de la configuración de Foker Attribution. Se versiona (init escribe `.foker/*` y `!.foker/project.json` en .gitignore). Claves de primer nivel desconocidas se toleran y se conservan al reescribir (extensiones futuras); un cambio incompatible sube `schemaVersion`. Sin datos personales, credenciales ni rutas absolutas.
 */
export interface FokerProject {
schemaVersion: 1
framework: "Foker"
frameworkRepository?: AttributionUrl
attribution?: AttributionConfig
managed?: AttributionManaged
[k: string]: unknown | undefined
}
/**
 * Configuración de Foker Attribution. La misma forma vale para la configuración global (`<config>/foker/attribution.json`); la local tiene prioridad. Cada elemento acepta `true`/`false` como atajo de `{ "enabled": … }`.
 */
export interface AttributionConfig {
enabled?: boolean
repository?: AttributionUrl
badge?: (boolean | AttributionBadge)
readme?: (boolean | AttributionReadme)
markdownFile?: (boolean | AttributionFokerFile)
/**
 * Sinónimo de `markdownFile`; no se pueden usar los dos.
 */
fokerFile?: (boolean | AttributionFokerFile)
metadata?: (boolean | AttributionToggle)
/**
 * Reservado. Esta versión no transmite datos: solo admite `false`.
 */
telemetry?: {
enabled?: false
}
}
export interface AttributionBadge {
enabled?: boolean
/**
 * Texto del badge.
 */
label?: string
/**
 * Color hexadecimal sin `#` (3 o 6 dígitos) o nombre de color de shields.io.
 */
color?: string
style?: ("flat" | "flat-square" | "plastic" | "for-the-badge" | "social")
}
export interface AttributionReadme {
enabled?: boolean
/**
 * Dónde se inserta la sección administrada: tras el título (H1), al principio o al final.
 */
position?: ("after-title" | "top" | "bottom")
/**
 * Crea README.md si no existe (también con `foker attribution install --create-readme`).
 */
create?: boolean
}
export interface AttributionFokerFile {
enabled?: boolean
/**
 * Destino del archivo (Markdown). Por defecto FOKER.md; si choca con `foker.md` en sistemas de archivos sin distinción de mayúsculas se usa docs/FOKER.md.
 */
path?: AttributionRelativeFile
/**
 * Plantilla Markdown del proyecto. Variables: {{label}}, {{repository}}, {{badge}}.
 */
template?: AttributionRelativeFile
}
export interface AttributionToggle {
enabled?: boolean
}
/**
 * Huella (sha256) de lo último que escribió Foker en cada elemento; distingue cambios de configuración de ediciones manuales.
 */
export interface AttributionManaged {
/**
 * This interface was referenced by `AttributionManaged`'s JSON-Schema definition
 * via the `patternProperty` "^[^\x00-\x1f]{1,220}$".
 */
[k: string]: string | undefined
}
/**
 * Persistent Token Budget state (`.foker/budget/state.json`, schema `foker.budget.state/1`). Metadata only. Token counts are non-negative integers; money amounts are decimal strings. Optional fields absent in older files are defaulted before validation.
 */
export interface BudgetStateDocument {
schema: "foker.budget.state/1"
mode: BudgetModeName
created_at: string
updated_at: string
limits: {
[k: string]: BudgetTokenLimit | undefined
}
defaults: {
session?: BudgetTokenLimit
task?: BudgetTokenLimit
agent?: BudgetTokenLimit
}
settings: BudgetSettingsDocument
reservations: {
[k: string]: BudgetReservationDocument | undefined
}
requests: {
[k: string]: BudgetIncreaseRequestDocument | undefined
}
compacted: {
through: (string | null)
events: number
ids: string[]
totals: {
[k: string]: BudgetScopeTotalsDocument | undefined
}
ops?: {
[k: string]: BudgetCompactedOpDocument | undefined
}
/**
 * ops rebuilt from reservations after an older compaction
 */
ops_partial?: boolean
}
history: BudgetLimitChangeDocument[]
}
export interface BudgetTokenLimit {
tokens?: number
cost?: BudgetDecimal
currency?: string
}
export interface BudgetSettingsDocument {
cache_reads: ("count" | "exclude")
reservation_ttl_s: number
retention_days: (number | null)
allocation: (null | {
exploration: BudgetDecimal
planning: BudgetDecimal
implementation: BudgetDecimal
testing: BudgetDecimal
review: BudgetDecimal
contingency: BudgetDecimal
})
protected_phases: BudgetPhaseName[]
adaptive_thresholds?: {
optimize: number
reduce: number
essential: number
pause: number
}
}
export interface BudgetReservationDocument {
operation_id: string
scopes: string[]
agent: string
phase: (null | BudgetPhaseName)
tokens: number
cost: (null | BudgetDecimal)
currency: (string | null)
estimate: (null | {
optimistic: number
expected: number
conservative: number
})
status: ("active" | "pending_reconciliation" | "reconciled" | "released")
created_at: string
expires_at: string
settled_at: (string | null)
owner: {
pid: number
host: string
}
consumed_tokens: number
consumed_unknown: boolean
overrun_tokens: number
note: (string | null)
}
export interface BudgetIncreaseRequestDocument {
id: string
scope: string
created_at: string
status: ("open" | "approved" | "rejected")
original: BudgetTokenLimit
confirmed_tokens: number
estimated_pending_tokens: number
remaining_tokens: (number | null)
increase: BudgetTokenLimit
reason: string
pending_work: string[]
alternatives: string[]
decided_at: (string | null)
decided_by: (string | null)
}
export interface BudgetScopeTotalsDocument {
events: number
input: number
output: number
cache_read: number
cache_write: number
reasoning: number
unknown_events: number
cost: {
[k: string]: BudgetDecimal | undefined
}
cost_unknown_events: number
estimated_cost_events: number
}
export interface BudgetCompactedOpDocument {
input: number
output: number
cache_read: number
cache_write: number
unknown: boolean
}
export interface BudgetLimitChangeDocument {
at: string
scope: string
from: (null | BudgetTokenLimit)
to: (null | BudgetTokenLimit)
actor: string
human: boolean
}
/**
 * One line of `.foker/budget/usage.jsonl` (schema `foker.budget.usage/1`). Token counts are non-negative integers or null (unknown, never zero). Metadata only: no prompts, responses or secrets.
 */
export interface BudgetUsageEventDocument {
schema: "foker.budget.usage/1"
event_id: string
at: string
recorded_at: string
project_id: (string | null)
session_id: (string | null)
task_id: (string | null)
item: (string | null)
agent: string
provider: (string | null)
model: (string | null)
phase: (null | ("exploration" | "planning" | "implementation" | "testing" | "review" | "contingency"))
operation_id: (string | null)
tokens: {
input: (number | null)
output: (number | null)
cache_read: (number | null)
cache_write: (number | null)
reasoning: (number | null)
}
estimated: (null | {
input: (number | null)
output: (number | null)
})
cost: {
amount: (null | string)
currency: (string | null)
source: ("PROVIDER_REPORTED" | "LOCALLY_MEASURED" | "ESTIMATED" | "UNKNOWN")
pricing_version: (string | null)
}
billing: ("api" | "subscription" | "unknown")
source: ("PROVIDER_REPORTED" | "LOCALLY_MEASURED" | "ESTIMATED" | "UNKNOWN")
confidence: ("high" | "medium" | "low")
raw_format: ("anthropic" | "openai" | "gemini" | "codex" | "normalized" | "legacy")
sha: string
}
/**
 * Portable export (`foker.budget.export/1`): state plus usage events. Import validates it, then only adds consumption and narrows limits; it never raises a limit.
 */
export interface BudgetBundleDocument {
schema: "foker.budget.export/1"
exported_at: string
state: BudgetStateDocument
events: BudgetUsageEventDocument[]
}
/**
 * Output of the budget report. Reported, estimated and unknown usage, confirmed and estimated cost, and simulated and measured savings are separate sections and never merged. Sections may grow, so extra properties are allowed; estimates are never billing.
 */
export interface BudgetReportDocument {
usage: {
reported: {
events: number
tokens: number
[k: string]: unknown | undefined
}
locally_measured?: {
events: number
tokens: number
[k: string]: unknown | undefined
}
estimated: {
events: number
tokens: number
[k: string]: unknown | undefined
}
unknown: {
events: number
known_partial_tokens: number
[k: string]: unknown | undefined
}
compacted_events?: number
[k: string]: unknown | undefined
}
cost: {
confirmed: {
[k: string]: string | undefined
}
estimated: {
[k: string]: string | undefined
}
estimated_label: "ESTIMATED"
unknown_events: number
[k: string]: unknown | undefined
}
savings: {
simulated: {
tokens_saved: (number | null)
source: (string | null)
reason: (string | null)
[k: string]: unknown | undefined
}
measured: {
tokens_saved: (number | null)
source: (string | null)
reason: (string | null)
[k: string]: unknown | undefined
}
[k: string]: unknown | undefined
}
reservations: {
reconciled: number
pending_reconciliation: number
active: number
released: number
overrun: number
pending_tokens: number
[k: string]: unknown | undefined
}
waste: {
activity_events?: number
confirmed: number
suspected: number
justified?: number
tokens_confirmed: number
tokens_suspected: number
[k: string]: unknown | undefined
}
schema: "foker.budget.report/1"
generated_at: string
mode: ("off" | "observe" | "advisory" | "adaptive" | "strict")
totals: {
events: number
counted_tokens: number
cost: {

}
[k: string]: unknown | undefined
}
by?: {

}
[k: string]: unknown | undefined
}
export interface VisionIndex {
schema: "foker.vision/1"
engine: string
/**
 * @maxItems 5000
 */
entries: VisionEntry[]
/**
 * @maxItems 5000
 */
noted: {
path: string
hash: string
}[]
}
export interface VisionEntry {
path: string
hash: string
size: number
mtimeMs: number
ctimeMs: number
category: VisionCategory
reason: string
/**
 * @maxItems 32
 */
sensitive: ("gps" | "secret-text")[]
notedHash?: string
ocrPending?: boolean
}
export interface VisionRecord {
schema: "foker.vision/1"
hash: string
engine: string
kind: ("raster" | "svg")
bytes: number
analysis?: VisionAnalysis
svg?: VisionSvg
ocr: VisionOcr
/**
 * @maxItems 32
 */
notes: VisionNote[]
}
export interface VisionAnalysis {
engineVersion: number
format: ("png" | "jpeg" | "gif" | "webp" | "bmp")
width: number
height: number
alpha: boolean
animated: boolean
orientation: number
hasGps: boolean
/**
 * @maxItems 32
 */
palette: VisionSwatch[]
luminance: number
contrast: number
dhash: string
background: string
/**
 * @maxItems 64
 */
blocks: VisionBlock[]
blockCount: number
precision: number
region?: VisionRegion
}
export interface VisionSwatch {
hex: string
share: number
}
export interface VisionBlock {
x: number
y: number
width: number
height: number
share: number
hex: string
parent?: number
}
export interface VisionRegion {
x: number
y: number
width: number
height: number
}
export interface VisionSvg {
viewBox?: string
width?: string
height?: string
/**
 * @maxItems 32
 */
colors: {
value: string
count: number
}[]
/**
 * @maxItems 48
 */
elements: {
name: string
count: number
}[]
text: string
truncated: boolean
redacted: boolean
doctype: boolean
externalReferences: number
scripts: number
}
export interface VisionOcr {
status: ("ok" | "empty" | "unavailable" | "skipped" | "failed")
text: string
truncated: boolean
redacted: boolean
untrusted: true
}
export interface VisionNote {
kind: ("ui" | "diagram" | "brand" | "qa" | "a11y")
text: string
host: string
region?: VisionRegion
at: string
path: string
redacted: boolean
untrusted: true
}
export interface FokerCheckInput {
profile?: string
/**
 * @maxItems 20
 */
checks?: []|[string]|[string, string]|[string, string, string]|[string, string, string, string]|[string, string, string, string, string]|[string, string, string, string, string, string]|[string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]|[string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string, string]
/**
 * @maxItems 50
 */
packages?: string[]
}
export interface McpCheckResult {
check: string
status: ("pass" | "fail" | "timeout" | "skipped")
exit_code: (number | null)
duration_ms: number
findings: Finding[]
/**
 * Output without ANSI; returned only for checks that do not pass.
 */
output_tail?: string
}
export interface McpToolError {
code: ErrorCode
message: string
recoverable: boolean
retry_after_ms?: number
}
export interface FokerCheckDepsInput {
/**
 * Git ref: audits only the delta against it.
 */
diff_base?: string
/**
 * Blocks from medium severity.
 */
strict?: boolean
max_findings?: number
}
export interface FokerContextInput {
task: string
anchors?: Anchors
intent?: Intent
budget_tokens?: number
skill?: string
task_id?: TaskId
dirty_files?: boolean
explain?: boolean
/**
 * With task_id, also resends content already delivered on this connection (disables differential context).
 */
full?: boolean
}
export interface McpContextPack {
pack_version: (1 | 2)
pack_hash: Hash
budget: McpContextBudget
rendered: string
diagnostics: Diagnostics
/**
 * Entries sent by reference because identical content was already delivered in this task.
 */
unchanged_files?: number
}
export interface McpContextBudget {
used: number
limit: number
}
export interface FokerSearchInput {
query: string
kind?: ("file" | "symbol" | "any")
limit?: number
}
export interface FokerStatusInput {

}
export interface FokerTaskBeginInput {
description: string
scope?: TaskScope
profile?: string
skill?: string
max_attempts?: number
client_token?: string
/**
 * Pack in this call; true uses defaults. Transport options; they do not change task identity.
 */
context?: (true | {
budget_tokens?: number
anchors?: Anchors
intent?: Intent
})
}
export interface McpBaseline {
git_head: (string | null)
dirty_files: FileId[]
snapshot_hash: Hash
/**
 * Original total, including paths under node_modules.
 */
dirty_files_total?: number
/**
 * The listed paths omit some of the original baseline.
 */
dirty_files_truncated?: boolean
}
export interface McpTaskContext {
pack_hash: Hash
budget: McpContextBudget
rendered: string
}
export interface FokerTaskGetInput {
task_id: TaskId
}
export interface FokerTaskCancelInput {
task_id: TaskId
}
export interface FokerTaskResolveInput {
task_id: TaskId
apply?: boolean
}
export interface FokerTaskResolveOutput {

}
export interface FokerTaskSubmitInput {
task_id: TaskId
summary?: string
}
export interface McpGateResult {
/**
 * G1 scope, G2 policy, G3 map, G4 checks, G5 skill (FOKER-SPEC §12.4).
 */
gate: ("scope" | "policy" | "map" | "checks" | "skill")
status: ("pass" | "fail" | "blocked" | "approval_required" | "skipped")
findings: Finding[]
checks?: McpCheckResult[]
}
