/** Nombre del paquete npm. */
export const PACKAGE_NAME = '@foker/integrations';

export { antigravity, RULE_MAX_BYTES } from './adapters/antigravity.js';
export { claudeCode, claudeDenyRules } from './adapters/claude-code.js';
export {
  ANTHROPIC_CATALOG_DATE,
  ANTHROPIC_MIN_CLAUDE_CODE,
  ANTHROPIC_MODELS,
  anthropicPreset,
  claudeDelegation,
  claudeModelAlias,
  type Delegation,
  EFFORT_LEVELS,
  type Effort,
} from './adapters/claude-models.js';
export { codex } from './adapters/codex.js';
export { opencode } from './adapters/opencode.js';
export {
  agentsBlock,
  CLAUDE_LANGUAGE,
  devCommandFile,
  executionInstruction,
  LANGUAGE_INSTRUCTION,
  MCP_ARGS,
} from './content.js';
export * from './execution.js';
export { formatJson } from './json.js';
export {
  EXTERNAL_COMMAND,
  externalText,
  FIND_RUNNER,
  LAUNCHERS,
  type Launcher,
  RUNNER_PATH,
  runnerSource,
  runtimeDir,
  textFor,
} from './launcher.js';
export { findBlock, removeBlock, upsertBlock } from './markdown.js';
export { OPENCODE_PLUGIN_PATH } from './opencode-plugin.js';
export { loadRoles, parseRole } from './roles.js';
export {
  ADAPTERS,
  type Conflict,
  detectHosts,
  emptyManifest,
  formatManifest,
  MANIFEST_PATH,
  type ManifestEntry,
  parseManifest,
  planHost,
  planSync,
  type SyncManifest,
  type SyncPlan,
} from './sync.js';
export {
  HOST_IDS,
  type HostAdapter,
  type HostId,
  LANGUAGES,
  type Language,
  MODEL_TIERS,
  type ModelTier,
  type Role,
  type SkillFile,
  type SkillInput,
  type SyncInput,
} from './types.js';
