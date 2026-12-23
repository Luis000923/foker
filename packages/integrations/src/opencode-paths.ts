/**
 * Read rules of OpenCode from `secret_globs` (issue #24). In its patterns `*` also crosses `/` and `**` is not
 * special, so `.env` matches only the file of the root and `**\/secrets/**` needs a directory before `secrets`.
 * Each glob therefore gets the form that covers the other depth. The last matching rule wins: the templates, which
 * document variables without values, are allowed after the denials.
 */
export function readRules(secretGlobs: string[]): [string, 'allow' | 'deny'][] {
  const denied = new Set<string>();
  for (const glob of secretGlobs) {
    denied.add(glob);
    if (glob.startsWith('**/')) denied.add(glob.slice(3));
    else if (!glob.includes('/')) denied.add(`*/${glob}`);
  }
  const rules: [string, 'allow' | 'deny'][] = [...denied].map((glob) => [glob, 'deny']);
  if (denied.has('.env.*'))
    for (const suffix of ['example', 'sample', 'template'])
      rules.push([`.env.${suffix}`, 'allow'], [`*/.env.${suffix}`, 'allow']);
  return rules;
}
