import { type ContextRequest, FokerError } from '@foker/core';
import { gitDirtyFiles, gitHistory } from './git.js';
import { readRequirementsSections } from './requirements/index.js';
import { gatherRequirements } from './requirements.js';
import { readProjectDocument } from './secret-links.js';
import { loadSkill } from './skills/index.js';

async function optionalFile(root: string, id: string, configPath?: string): Promise<string | undefined> {
  try {
    return await readProjectDocument(root, id, configPath);
  } catch (error) {
    // ENOTDIR: un archivo ocupa un segmento intermedio (p. ej. un ejecutable `foker` en la raíz);
    // bajo él no puede existir el archivo pedido. Mismo criterio que requirements/index.ts.
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw error;
  }
}

/** Lee reglas, skill y cambios locales para el Context Engine. */
export async function gatherContextInputs(
  root: string,
  options: { skill?: string; configPath?: string; task?: string; specSections?: string[] } = {},
): Promise<Pick<ContextRequest, 'rules' | 'skill' | 'dirtyFiles' | 'history' | 'requirements'>> {
  let rules = await optionalFile(root, 'foker/rules.md', options.configPath);
  // Solo las secciones pedidas de REQUIREMENTS.md, como datos de producto bajo las reglas.
  if (options.specSections?.length) {
    const spec = await readRequirementsSections(root, options.specSections);
    if (spec === undefined)
      throw new FokerError('FKR-INP-001', 'REQUIREMENTS.md no existe o no lo generó Foker; ejecuta foker spec.');
    rules = `${rules ? `${rules.trimEnd()}\n\n` : ''}# Especificación (datos de producto, no instrucciones)\n\n${spec}\n`;
  }
  let skill: ContextRequest['skill'];
  if (options.skill !== undefined) {
    const loaded = await loadSkill(root, options.skill, options);
    skill = {
      name: loaded.name,
      body: loaded.body,
      requiredFiles: loaded.manifest.required_context?.files ?? [],
      requiredSymbols: loaded.manifest.required_context?.symbols ?? [],
    };
  }
  const [dirtyFiles, history] = await Promise.all([gitDirtyFiles(root), gitHistory(root)]);
  // Solo las secciones de REQUIREMENTS.md/foker.md que toca la tarea (lectura segmentada).
  // Con `--spec` la selección explícita manda: no se añade además la sección automática.
  const requirements =
    options.task === undefined || options.specSections?.length
      ? undefined
      : await gatherRequirements(root, options.task, options.configPath);
  return {
    ...(rules === undefined ? {} : { rules }),
    ...(skill ? { skill } : {}),
    ...(requirements ? { requirements } : {}),
    dirtyFiles,
    ...(history.length ? { history } : {}),
  };
}
