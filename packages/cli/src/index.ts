/** Nombre del paquete npm. */
export const PACKAGE_NAME = '@foker/cli';
export { LANGUAGE_PROMPT, parseChoice } from './commands/language.js';
export { formatValidation, usefulTail } from './commands/report.js';
export { runSync } from './commands/sync.js';
export { type IO, main } from './main.js';
export { commands, globalFlags } from './registry.js';
