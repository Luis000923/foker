/**
 * Read rules of OpenCode from `secret_globs` (issue #24). In its patterns `*` also crosses `/` and `**` is not
 * special, so `.env` matches only the file of the root and `**\/secrets/**` needs a directory before `secrets`.
 * Each glob therefore gets the form that covers the other depth. The last matching rule wins: the templates, which
 * document variables without values, are allowed after the denials, except inside a secret directory.
 */
export function readRules(secretGlobs: string[]): [string, 'allow' | 'deny'][] {
  const denied = new Set<string>();
  for (const glob of secretGlobs) {
    denied.add(glob);
    if (glob.startsWith('**/')) denied.add(glob.slice(3));
    else if (!glob.includes('/')) denied.add(`*/${glob}`);
  }
  const rules: [string, 'allow' | 'deny'][] = [...denied].map((glob) => [glob, 'deny']);
  if (denied.has('.env.*')) {
    const templates = ['example', 'sample', 'template'];
    for (const suffix of templates)
      for (const name of [`.env.${suffix}`, `.env.*.${suffix}`]) rules.push([name, 'allow'], [`*/${name}`, 'allow']);
    // A template inside a secret directory stays denied. Keys of their own, so that they follow the allows also in
    // an opencode.json that already held the directory rule.
    for (const glob of secretGlobs.filter((g) => g.endsWith('/**'))) {
      const directory = glob.replace(/^\*\*\//, '').slice(0, -3);
      for (const suffix of templates)
        rules.push([`${directory}/*.${suffix}`, 'deny'], [`*/${directory}/*.${suffix}`, 'deny']);
    }
  }
  return rules;
}
