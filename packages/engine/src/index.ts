/** Nombre del paquete npm. */
export const PACKAGE_NAME = '@foker/engine';
export type { ContextRequest, Engine } from '@foker/core';
// Primitivas compartidas por los adaptadores; la lógica sigue en core/policy.
export { FokerError, hashCanonicalJson, matchGlobs, normalizePath, openEngine } from '@foker/core';
export {
  type AgentMention,
  assertCanTrust,
  buildSpawnCommand,
  checkDependencies,
  DEFAULT_SANITIZER_AGENTS,
  describeEnv,
  type EnvEntry,
  findAgentMentions,
  isBlocking as isDependencyBlocking,
  isTrusted,
  redactSecrets,
  renderSafeEnv,
  resolveSanitizerSettings,
  runCheck,
  type SanitizeResult,
  type SanitizerSettings,
  SECURITY_RULES,
  sanitizeCommitMessage,
  scanText as scanSecretText,
  TrustStore,
  windowsExecutable,
} from '@foker/policy';
export * from './attribution/index.js';
export * from './authz/index.js';
export * from './compressor/index.js';
export { loadConfig, resolveConfig } from './config.js';
export { gatherContextInputs } from './context.js';
export {
  checkDependenciesInRepo,
  dependencyGateFindings,
  runDependencyCheck,
  summarize as summarizeDependencyReport,
  toGateFinding as toDependencyGateFinding,
} from './dependencies.js';
export { renderTokensCss } from './design/tokens.js';
export * from './exec/index.js';
export * from './findings/index.js';
export { drainGitWarnings, GIT_UNAVAILABLE_WARNING, gitDirtyFiles, gitRead } from './git.js';
export * from './git-hooks.js';
export * from './integrity/index.js';
export * from './requirements/index.js';
export { gatherRequirements, REQUIREMENTS_FILES, selectRequirements, splitSections } from './requirements.js';
export * from './resolve/index.js';
export {
  assertUnprotectedScope,
  deriveScopePaths,
  directoryScope,
  nonexistentScopePaths,
  protectedPathsInScope,
  rankPackFiles,
} from './scope.js';
export { checkSecurity, type SecurityReport } from './security.js';
export * from './skills/index.js';
export * from './tasks/index.js';
