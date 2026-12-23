export {
  isHumanTerminal,
  type Language,
  type Options,
  offerTrust,
  type Report,
  session,
  setup,
  status,
  trustStatus,
  uninstall,
  VERSION,
} from './bootstrap.js';
export { declaresInstaller, isUnsafeRoot, PACKAGE_NAME, resolveProjectRoot } from './environment.js';
export { cachedSession } from './fast.js';
export { ACTIVE_SIGNALS, activeHosts, type HostReport, parseHosts, reportHosts, selectTargets } from './hosts.js';
export {
  detectPackageManager,
  nodeSupported,
  type PackageManager,
  packageName,
  planProvision,
  provision,
} from './provision.js';
export { SESSION_HOOKS, type SessionHook } from './session-hooks.js';
export { acquireLock, type InstallState, readState, STATE_FILE } from './state.js';
