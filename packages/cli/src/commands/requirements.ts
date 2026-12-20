import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FokerError, writeFileAtomic } from '@foker/engine';
import { type Command, flag } from '../types.js';

/**
 * `foker requirements init` (issue #19, ADR-054). Requirements are optional: Autofoker also starts from natural
 * language, `--tasks`, issues or project docs. This command only writes a template for people who want one.
 * `REQUIREMENTS.md` is the canonical name (the one `foker spec` writes); `REQUERIMIENTOS.md` is accepted too.
 */

export const REQUIREMENTS_NAMES = ['REQUIREMENTS.md', 'REQUERIMIENTOS.md'] as const;

const TEMPLATES = {
  en: `# Requirements

<!-- Optional. Autofoker reads this file when it exists; delete what does not apply. -->

## Goal
What the product or change must achieve, in one or two sentences.

## Users
Who uses it and what they need.

## Features
- Feature 1
- Feature 2

## Acceptance criteria
- Observable result that proves the work is done.

## Constraints
Technology, security, performance or compatibility limits.

## Out of scope
What must not change.
`,
  es: `# Requerimientos

<!-- Opcional. Autofoker lee este archivo si existe; borra lo que no aplique. -->

## Objetivo
Qué debe lograr el producto o el cambio, en una o dos frases.

## Usuarios
Quién lo usa y qué necesita.

## Funcionalidades
- Funcionalidad 1
- Funcionalidad 2

## Criterios de aceptación
- Resultado observable que demuestra que el trabajo está hecho.

## Restricciones
Límites de tecnología, seguridad, rendimiento o compatibilidad.

## Fuera de alcance
Lo que no debe cambiar.
`,
} as const;

export const requirementsCommand: Command = {
  name: 'requirements',
  description: 'Optional requirements template: foker requirements init [--lang en|es] [--file REQUERIMIENTOS.md]',
  maxArgs: 1,
  flags: [
    flag('lang', 'string', 'Template language: en|es (default en)'),
    flag('file', 'string', 'REQUIREMENTS.md (default) or REQUERIMIENTOS.md'),
    flag('force', 'boolean', 'Overwrite an existing requirements file'),
  ],
  async run(ctx) {
    const [verb] = ctx.args;
    if (verb !== 'init') throw new FokerError('FKR-INP-001', 'Usage: foker requirements init [--lang en|es]');
    const root = resolve(ctx.cwd);
    // String flags default to '' (see flag()), so `??` would never reach the fallback.
    const lang = String(ctx.flags['lang'] || 'en');
    if (lang !== 'en' && lang !== 'es') throw new FokerError('FKR-INP-001', '--lang must be en|es');
    const file = String(ctx.flags['file'] || (lang === 'es' ? 'REQUERIMIENTOS.md' : 'REQUIREMENTS.md'));
    if (!(REQUIREMENTS_NAMES as readonly string[]).includes(file))
      throw new FokerError('FKR-INP-001', `--file must be ${REQUIREMENTS_NAMES.join(' or ')}`);
    const existing = REQUIREMENTS_NAMES.filter((name) => existsSync(join(root, name)));
    if (existing.length && !ctx.flags['force'])
      return {
        data: { written: false, existing },
        warnings: [{ code: 'FKR-INP-001', message: `${existing.join(', ')} already exists; use --force to overwrite` }],
        exitCode: 0,
        human: `${existing.join(', ')} already exists: nothing written.\n`,
      };
    if (ctx.flags['dry-run'])
      return {
        data: { written: false, dryRun: true, file },
        warnings: [],
        exitCode: 0,
        human: `Would write ${file}.\n`,
      };
    await writeFileAtomic(root, file, TEMPLATES[lang]);
    return {
      data: { written: true, file },
      warnings: [],
      exitCode: 0,
      human: `${file} written. It is optional: foker autofoker --tasks "..." works without it.\n`,
    };
  },
};
