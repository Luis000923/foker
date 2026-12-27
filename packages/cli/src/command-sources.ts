import { agentCommands } from './commands/agent.js';
import { attributionCommand } from './commands/attribution.js';
import { authCommands } from './commands/auth.js';
import { autofokerCommand } from './commands/autofoker.js';
import { autonomyCommands } from './commands/autonomy.js';
import { budgetCommands } from './commands/budget.js';
import { compactCommand } from './commands/compact.js';
import { contextCommand } from './commands/context.js';
import { checkDepsCommand } from './commands/deps.js';
import { detectCommand } from './commands/detect.js';
import { devCommand } from './commands/dev.js';
import { doctorCommand } from './commands/doctor.js';
import { execCommand, logCommand } from './commands/exec.js';
import { gitSanitizerCommand } from './commands/git-sanitizer.js';
import { initCommand } from './commands/init.js';
import { languageCommand } from './commands/language.js';
import { mapCommand } from './commands/map.js';
import { mcpCommand } from './commands/mcp.js';
import { migrateCommand } from './commands/migrate.js';
import { modelsCommand } from './commands/models.js';
import { optimizeCommand } from './commands/optimize.js';
import { pendingCommands } from './commands/pending.js';
import { policyCheckCommand } from './commands/policy.js';
import { promptCommand } from './commands/prompt.js';
import { requirementsCommand } from './commands/requirements.js';
import { resolveCommands } from './commands/resolve.js';
import { checkSecurityCommand } from './commands/security.js';
import { skillCommands, skillInstallCommand, skillUpdateCommand } from './commands/skills.js';
import { snapshotCommand } from './commands/snapshot.js';
import { specCommand } from './commands/spec.js';
import { syncCommand } from './commands/sync.js';
import { commitVerifyCommand, recoverCommand, taskCommands, validateCommand } from './commands/tasks.js';
import { trustCommand } from './commands/trust.js';
import { visionCommands } from './commands/vision.js';
import type { Command } from './types.js';
/**
 * Eager command list: every command object, with its implementation module loaded.
 * Only the manifest generator and the drift test import this file; the CLI start-up path uses the lazy registry.
 */
export const eagerCommands: Command[] = [
  initCommand,
  specCommand,
  requirementsCommand,
  autofokerCommand,
  promptCommand,
  ...autonomyCommands,
  ...budgetCommands,
  detectCommand,
  migrateCommand,
  devCommand,
  optimizeCommand,
  gitSanitizerCommand,
  attributionCommand,
  mapCommand,
  contextCommand,
  ...visionCommands,
  mcpCommand,
  ...pendingCommands
    .filter((c) => c.name !== 'validate' && !c.name.startsWith('task') && !c.name.startsWith('skill'))
    .map((c) => (c.name === 'trust' ? trustCommand : c)),
  validateCommand,
  ...taskCommands,
  ...resolveCommands,
  commitVerifyCommand,
  recoverCommand,
  ...skillCommands,
  skillInstallCommand,
  skillUpdateCommand,
  checkSecurityCommand,
  checkDepsCommand,
  syncCommand,
  languageCommand,
  modelsCommand,
  policyCheckCommand,
  doctorCommand,
  execCommand,
  logCommand,
  compactCommand,
  snapshotCommand,
  ...authCommands,
  ...agentCommands,
];
