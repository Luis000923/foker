import { posix } from 'node:path';
import { parse } from 'yaml';
import { languageOf } from '../technology/index.js';
import { importsOf } from './discovery.js';

/**
 * Where an application starts. A plan that leaves that file out migrates parts that nobody runs, so several signs are
 * read: what the manifests and the deployment files execute, what the code itself does, and what frameworks agree on.
 * Nothing is executed, and a sign that cannot be read gives nothing.
 */

export interface Entry {
  file: string;
  /** `server` answers requests; `program` runs and ends, or its use cannot be told. */
  kind: 'server' | 'program';
  /** The signs that name it, as `package.json:scripts.start`. */
  evidence: string[];
}

export interface Entries {
  entries: Entry[];
  /** Files that a manifest executes and the project does not have: often the output of a build. */
  absent: { name: string; evidence: string }[];
}

/** Files that are not source code and say what is executed. */
export const RUNS =
  /(^|\/)(package\.json|composer\.json|pyproject\.toml|Dockerfile[^/]*|Containerfile|Procfile|(docker-)?compose[^/]*\.ya?ml|[^/]+\.service|ecosystem\.config\.(c?js|json)|\.htaccess|web\.config|app\.ya?ml|fly\.toml|render\.yaml|Makefile|setup\.cfg|serverless\.ya?ml)$/i;

const TEST = /(^|\/)(tests?|__tests__|specs?|e2e|cypress|fixtures|examples?|docs?)\/|\.(test|spec)\.\w+$|_test\.\w+$/i;
/** Scripts that work on the code instead of running the application. */
const TOOLING =
  /^(pre|post)|test|lint|format|build|compile|check|clean|types|coverage|prepare|release|deploy|doc|migrat|seed|e2e|install|bundle/i;
const JAVASCRIPT = new Set(['javascript', 'typescript']);
const SHEBANG = /^#!.*\b(node|deno|bun|python[\d.]*|php|ruby|perl|bash|sh)\b/;

/** What the code of a language does when it is the start of a program. `true` when it answers requests. */
const STARTS: readonly [ReadonlySet<string>, RegExp, boolean][] = [
  [
    JAVASCRIPT,
    /\b(?:createServer|createSecureServer)\s*\(|\bBun\.serve\s*\(|\bDeno\.serve\s*\(|\b\w+\s*\.\s*listen\s*\(\s*(?:process\.env|Number\s*\(|\+|\d|\{|PORT\b|port\b|\w+\.port\b)/,
    true,
  ],
  [new Set(['python']), /\buvicorn\.run\s*\(|\bapp\.run\s*\(|\bserve_forever\s*\(|\bweb\.run_app\s*\(/, true],
  [new Set(['python']), /^if\s+__name__\s*==\s*['"]__main__['"]/m, false],
  [new Set(['go']), /\bhttp\.ListenAndServe(?:TLS)?\s*\(/, true],
  [new Set(['go']), /^func\s+main\s*\(\s*\)/m, false],
  [new Set(['java', 'kotlin']), /\bSpringApplication\.run\s*\(|\brunApplication\s*</, true],
  [new Set(['java']), /\bpublic\s+static\s+void\s+main\s*\(/, false],
  [new Set(['kotlin']), /^fun\s+main\s*\(/m, false],
  [new Set(['csharp']), /\bWebApplication\.CreateBuilder\s*\(|\bWebHost\.CreateDefaultBuilder\s*\(/, true],
  [new Set(['csharp']), /\bstatic\s+(?:async\s+)?(?:void|int|Task(?:<int>)?)\s+Main\s*\(/, false],
  [new Set(['rust']), /\bHttpServer::new\s*\(|\baxum::serve\s*\(/, true],
  [new Set(['rust']), /^[ \t]*(?:pub\s+)?(?:async\s+)?fn\s+main\s*\(/m, false],
];
/** Names on which a framework or a web server agrees. */
const AGREED =
  /(^|\/)(artisan|manage\.py|wsgi\.py|asgi\.py|config\.ru)$|^(public\/|web\/|public_html\/|www\/)?index\.php$/;

export function findEntries(
  files: readonly string[],
  /** Text of the source files, and of those that `RUNS` names. */
  texts: ReadonlyMap<string, string>,
): Entries {
  const present = new Set(files);
  const found = new Map<string, Entry>();
  const absent = new Map<string, string>();
  const add = (file: string, kind: Entry['kind'], evidence: string): void => {
    const entry = found.get(file);
    if (!entry) found.set(file, { file, kind, evidence: [evidence] });
    else {
      if (kind === 'server') entry.kind = 'server';
      if (!entry.evidence.includes(evidence) && entry.evidence.length < 8) entry.evidence.push(evidence);
    }
  };
  /** The file that a word of a command means, from the folder of the manifest. */
  const resolve = (word: string, folder: string): string | undefined => {
    const path = posix.normalize(posix.join(folder, word.replace(/^\/(?:usr\/src\/app|app|srv|code|workspace)\//, '')));
    if (path.startsWith('../')) return undefined;
    const source = path.replace(/^((?:[^/]+\/)*?)(?:dist|build|lib|out)\//, '$1src/');
    const bare = (p: string) => p.replace(/\.(c|m)?js$/, '');
    return [
      path,
      ...['.js', '.ts', '.mjs', '.cjs', '/index.js', '/index.ts'].map((e) => `${path}${e}`),
      ...['.ts', '.tsx', '.mts'].flatMap((e) => [`${bare(path)}${e}`, `${bare(source)}${e}`]),
    ].find((p) => present.has(p));
  };
  /** Files that a command executes. Options and the names of the tools are not files. */
  const command = (text: string, folder: string, evidence: string, kind: Entry['kind']): void => {
    for (const part of text.split(/&&|\|\||;|\|/)) {
      const words = part.trim().match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      let before = '';
      for (const [i, raw] of words.entries()) {
        const tool = before;
        if (!raw.startsWith('-')) before = raw;
        const word = raw.replace(/^['"]|['",]$/g, '');
        if (!word || word.startsWith('-') || word.includes('$')) continue;
        // `-m package.module` and `module:attribute` of the servers of Python.
        const module = words[i - 1] === '-m' ? word : /^([A-Za-z_][\w.]*):[A-Za-z_]\w*(?:\(\))?$/.exec(word)?.[1];
        if (module) {
          const path = posix.join(folder, module.replaceAll('.', '/'));
          const file = [`${path}.py`, `${path}/__main__.py`, `${path}/__init__.py`].find((p) => present.has(p));
          if (file) add(file, 'server', evidence);
          continue;
        }
        if (word === '.' && /^(node|bun|deno|nodemon)$/.test(words[i - 1] ?? '')) {
          const file = resolve('index.js', folder);
          if (file) add(file, kind, evidence);
          continue;
        }
        const runs = /^(node|bun|deno|nodemon|tsx|ts-node|php|python[\d.]*|ruby|perl|sh|bash|run|watch)$/.test(tool);
        const script = /\.(m|c)?(j|t)sx?$|\.(php|py|rb|pl|sh|go)$/i.test(word);
        if (!script && !(runs && /[/]/.test(word)) && !/^\.\//.test(word)) continue;
        // A configuration that a tool reads is not what starts.
        if (/\.config\.\w+$/.test(word)) continue;
        const file = resolve(word, folder);
        if (file && (languageOf(file) || SHEBANG.test(texts.get(file) ?? '') || runs)) add(file, kind, evidence);
        else if (!file && script && runs && absent.size < 50) absent.set(word, evidence);
      }
    }
  };

  for (const [path, text] of texts) {
    const name = posix.basename(path);
    const folder = posix.dirname(path);
    if (!RUNS.test(path) || TEST.test(path)) continue;
    try {
      if (name === 'package.json') {
        const data = JSON.parse(text) as Record<string, unknown>;
        const scripts = (data['scripts'] ?? {}) as Record<string, unknown>;
        for (const [id, value] of Object.entries(scripts))
          if (typeof value === 'string' && !TOOLING.test(id))
            command(value, folder, `${path}:scripts.${id}`, 'program');
        if (typeof data['main'] === 'string') {
          const file = resolve(data['main'], folder);
          if (file) add(file, 'program', `${path}:main`);
        }
        const bin = data['bin'];
        for (const value of typeof bin === 'string' ? [bin] : Object.values((bin ?? {}) as Record<string, unknown>)) {
          const file = typeof value === 'string' ? resolve(value, folder) : undefined;
          if (file) add(file, 'program', `${path}:bin`);
        }
      } else if (name === 'composer.json') {
        const data = JSON.parse(text) as Record<string, unknown>;
        for (const value of [data['bin'] ?? []].flat()) {
          const file = typeof value === 'string' ? resolve(value, folder) : undefined;
          if (file) add(file, 'program', `${path}:bin`);
        }
        for (const [id, value] of Object.entries((data['scripts'] ?? {}) as Record<string, unknown>))
          if (!TOOLING.test(id))
            for (const line of [value].flat())
              if (typeof line === 'string') command(line, folder, `${path}:scripts.${id}`, 'program');
      } else if (name === 'pyproject.toml' || name === 'setup.cfg') {
        for (const match of text.matchAll(
          /^[ \t]*[\w.-]+[ \t]*=[ \t]*["']?([A-Za-z_][\w.]*:[A-Za-z_]\w*)["']?[ \t]*\r?$/gm,
        )) {
          const file = [`${folder}/`, `${folder}/src/`]
            .map((f) => posix.normalize(`${f}${(match[1] ?? '').split(':')[0]?.replaceAll('.', '/')}`))
            .flatMap((p) => [`${p}.py`, `${p}/__init__.py`])
            .find((p) => present.has(p));
          if (file) add(file, 'program', `${path}:scripts`);
        }
      } else if (/^(Dockerfile|Containerfile)/i.test(name)) {
        for (const match of text.matchAll(/^[ \t]*(?:CMD|ENTRYPOINT)[ \t]+(.+(?:\\\n.+)*)$/gim)) {
          const value = (match[1] ?? '').replace(/\\\n/g, ' ').trim();
          const list = value.startsWith('[') ? (JSON.parse(value) as unknown[]).map(String).join(' ') : value;
          command(list, folder, `${path}:CMD`, 'server');
        }
      } else if (name === 'Procfile') {
        for (const match of text.matchAll(/^([\w-]+):\s*(.+)$/gm))
          command(match[2] ?? '', folder, `${path}:${match[1]}`, match[1] === 'web' ? 'server' : 'program');
      } else if (name.endsWith('.service')) {
        for (const match of text.matchAll(/^ExecStart=(.+)$/gm))
          command(match[1] ?? '', '.', `${path}:ExecStart`, 'server');
      } else if (/^ecosystem\.config\./.test(name)) {
        for (const match of text.matchAll(/\bscript["']?\s*:\s*["']([^"']+)["']/g)) {
          const file = resolve(match[1] ?? '', folder);
          if (file) add(file, 'server', `${path}:script`);
        }
      } else if (name === '.htaccess' || name === 'web.config') {
        for (const match of text.matchAll(
          /(?:RewriteRule\s+\S+\s+|FallbackResource\s+|<action\b[^>]*\burl=")\/?([\w./-]+\.php)/gi,
        )) {
          const file = resolve(match[1] ?? '', folder);
          if (file) add(file, 'server', `${path}:front controller`);
        }
      } else if (name === 'Makefile') {
        for (const match of text.matchAll(/^(run|start|serve|dev)\s*:.*\n((?:\t.*(?:\n|$))+)/gm))
          for (const line of (match[2] ?? '').split('\n'))
            command(line.replace(/^\t@?/, ''), folder, `${path}:${match[1]}`, 'program');
      } else if (/\.ya?ml$/i.test(name) || name === 'fly.toml') {
        const texts: string[] = [];
        if (name === 'fly.toml')
          for (const m of text.matchAll(/^[ \t]*\w+[ \t]*=[ \t]*"([^"\n]+)"/gm)) texts.push(m[1] ?? '');
        else {
          const walk = (value: unknown, key = ''): void => {
            if (Array.isArray(value)) {
              if (/^(command|entrypoint)$/i.test(key)) texts.push(value.map(String).join(' '));
              else for (const v of value) walk(v);
            } else if (value !== null && typeof value === 'object')
              for (const [k, v] of Object.entries(value)) walk(v, k);
            else if (typeof value === 'string' && /^(command|entrypoint|startCommand)$/i.test(key)) texts.push(value);
          };
          walk(parse(text, { maxAliasCount: 100, merge: true, logLevel: 'silent' }));
        }
        for (const value of texts) command(value, folder, `${path}:command`, 'server');
      }
    } catch {
      // A manifest that cannot be read names no entry; the code still can.
    }
  }

  for (const file of files) if (AGREED.test(file)) add(file, 'server', 'convention');
  for (const [path, text] of texts) {
    if (TEST.test(path)) continue;
    const language = languageOf(path)?.id ?? '';
    for (const [languages, pattern, server] of STARTS)
      if (languages.has(language) && pattern.test(text)) add(path, server ? 'server' : 'program', 'code');
    // A file without an extension is a program when it says who runs it.
    if (!language && SHEBANG.test(text)) add(path, 'program', 'shebang');
  }
  return {
    entries: [...found.values()].sort(
      (a, b) => Number(b.kind === 'server') - Number(a.kind === 'server') || (a.file < b.file ? -1 : 1),
    ),
    absent: [...absent].map(([name, evidence]) => ({ name, evidence })),
  };
}

const COMPONENT = /\.(jsx|tsx|vue|svelte|astro)$/i;
const BROWSER =
  /\b(?:document|window)\s*\.|\blocalStorage\b|\bsessionStorage\b|\bjQuery\b|\$\(\s*(?:['"`#.]|document|function|\(\s*\)|this)|\baddEventListener\s*\(\s*['"](?:DOMContentLoaded|click|submit|load|change)|\bangular\.module\b/;
const NODE =
  /\bmodule\.exports\b|\bexports\.\w+\s*=|\brequire\s*\(|\bprocess\.(?:env|argv|exit|cwd|on)\b|\bfrom\s+['"]node:|\b__dirname\b|\bimport\.meta\.dirname\b|\bfrom\s+['"](?:fs|path|http|https|crypto|os|child_process|url|express|fastify|koa)['"]/;

export interface Sides {
  /** Runs in the browser. */
  client: Set<string>;
  /** Runs in the server, or in a program. */
  server: Set<string>;
}

/** Where each JavaScript file runs. A file that both sides load is in both. */
export function sidesOf(
  texts: ReadonlyMap<string, string>,
  files: ReadonlySet<string>,
  entries: readonly Entry[],
  /** The project has a front end that is written in JavaScript. */
  frontend: boolean,
): Sides {
  const scripts = new Set(
    [...texts.keys()].filter((p) => JAVASCRIPT.has(languageOf(p)?.id ?? '') || COMPONENT.test(p) || !languageOf(p)),
  );
  const needs = new Map<string, string[]>();
  const pages = new Set<string>();
  for (const [path, text] of texts) {
    const { includes, tags } = importsOf(path, text, files);
    if (scripts.has(path)) needs.set(path, includes);
    for (const t of tags) pages.add(t);
  }
  const reach = (from: Iterable<string>): Set<string> => {
    const seen = new Set<string>();
    const queue = [...from].filter((f) => scripts.has(f));
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(...(needs.get(next) ?? []).filter((f) => scripts.has(f)));
    }
    return seen;
  };
  const inBrowser = (p: string) => COMPONENT.test(p) || (BROWSER.test(texts.get(p) ?? '') && !pages.has(p));
  // `main` of a front end names a file of the browser: an entry only counts here when it does not use the page.
  const server = reach(entries.map((e) => e.file).filter((f) => !pages.has(f) && !inBrowser(f)));
  const client = reach([...pages, ...[...scripts].filter((p) => COMPONENT.test(p))]);
  const hasServer = entries.some((e) => e.kind === 'server' && scripts.has(e.file));
  for (const path of scripts) {
    if (client.has(path) || server.has(path)) continue;
    const text = texts.get(path) ?? '';
    if (COMPONENT.test(path) || BROWSER.test(text)) client.add(path);
    else if (NODE.test(text)) server.add(path);
    else (frontend || !hasServer ? client : server).add(path);
  }
  return { client, server };
}
