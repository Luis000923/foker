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
  ENV_TEMPLATE_MAX_CHARS,
  ENV_TEMPLATE_NAME_RE,
  type EnvEntry,
  findAgentMentions,
  findJwtSpans,
  isBlocking as isDependencyBlocking,
  realValues,
  redactFreeText,
  redactSecrets,
  renderSafeEnv,
  resolveSanitizerSettings,
  runCheck,
  type SanitizeResult,
  type SanitizerSettings,
  SECRET_KEY_NAMES,
  SECURITY_RULES,
  sanitizeCommitMessage,
  scanText as scanSecretText,
  TrustStore,
  windowsExecutable,
} from '@foker/policy';
export * from './attribution/index.js';
export * from './authz/index.js';

import { isTrustedAuthorized } from './authz/trust.js';

export * from './capabilities.js';
export {
  ABSENT_DIGEST,
  assertBindingVerifiable,
  BINDING_SCHEMA,
  type BindingInput,
  type BindingKind,
  type BindingValidation,
  bindingSources,
  type CheckBinding,
  type CommandBinding,
  diffBindingSources,
  resolveCommandBinding,
} from './command-binding.js';
export * from './compressor/index.js';
export { loadConfig, resolveConfig } from './config.js';
export { gatherContextInputs } from './context.js';
export {
  checkState,
  type LanguageCoverage,
  languageCoverage,
  summarizeCoverage,
  VALIDATION_STATES,
  type ValidationState,
} from './coverage.js';
export * from './delivery/index.js';
export {
  checkDependenciesInRepo,
  type DependencyRequirements,
  dependencyGateFindings,
  dependencyRequirements,
  runDependencyCheck,
  summarize as summarizeDependencyReport,
  toGateFinding as toDependencyGateFinding,
} from './dependencies.js';
export { renderTokensCss } from './design/tokens.js';
export * from './exec/index.js';
export * from './findings/index.js';
export { drainGitWarnings, GIT_UNAVAILABLE_WARNING, gitDirtyFiles, gitIgnoredPaths, gitRead } from './git.js';
export * from './git-hooks.js';
export * from './integrity/index.js';
export * from './performance/index.js';
export * from './personal.js';
export * from './requirements/index.js';
export { gatherRequirements, REQUIREMENTS_FILES, selectRequirements, splitSections } from './requirements.js';
export * from './resolve/index.js';
export {
  assertUnprotectedScope,
  deriveScopePaths,
  directoryScope,
  nonexistentScopePaths,
  pathInScope,
  protectedPathsInScope,
  rankPackFiles,
  type ScopeAccess,
  type SplitScope,
  scopeAccess,
  splitScope,
} from './scope.js';
export { readProjectDocument } from './secret-links.js';
export { checkSecurity, type SecurityReport } from './security.js';
export * from './skills/index.js';
export {
  checkSyntax,
  findInterpreter,
  SYNTAX_CHECKERS,
  type SyntaxChecker,
  type SyntaxReport,
  sourceFiles,
  summarizeSyntax,
} from './syntax.js';
export * from './tasks/index.js';

/**
 * Binding-aware trust check (ADR-056). Replaces the former re-export of the policy store's `isTrusted`, which
 * compared only the root and the commands hash.
 */
export async function isTrusted(root: string, commandsHash: string, trustBaseDir?: string): Promise<boolean> {
  return isTrustedAuthorized(root, commandsHash, trustBaseDir ? { trustBaseDir } : {});
}
export { type Refusal, standingRefusal } from './tasks/repeat.js';
export * from './vision/index.js';
