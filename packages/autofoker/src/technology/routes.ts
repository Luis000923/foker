/** Public addresses of an application, found by reading the source. Dynamic registration is not followed. */
export interface Route {
  method: string;
  path: string;
  /** `file:line`. */
  source: string;
  via: string;
}

interface RoutePattern {
  via: string;
  within: RegExp;
  /** Groups: method (may be empty) and path. */
  pattern: RegExp;
}

const PATTERNS: readonly RoutePattern[] = [
  {
    via: 'laravel',
    within: /(^|\/)routes\/[^/]+\.php$/,
    pattern: /\bRoute::(get|post|put|patch|delete|any|view|redirect|resource|apiResource)\s*\(\s*['"]([^'"]*)['"]/g,
  },
  { via: 'symfony', within: /\.php$/, pattern: /#\[Route\((?:[^)]*?methods:\s*\[['"](\w+))?[^'"]*['"](\/[^'"]*)['"]/g },
  {
    via: 'express',
    within: /\.(m|c)?(j|t)s$/,
    pattern: /\b(?:app|router|server|fastify)\.(get|post|put|patch|delete|all)\s*\(\s*['"`](\/[^'"`]*)['"`]/g,
  },
  { via: 'nestjs', within: /\.ts$/, pattern: /@(Get|Post|Put|Patch|Delete)\(\s*(?:['"`]([^'"`]*)['"`])?\s*\)/g },
  { via: 'django', within: /(^|\/)urls\.py$/, pattern: /\b(?:re_)?(path|url)\s*\(\s*r?['"]([^'"]*)['"]/g },
  {
    via: 'python',
    within: /\.py$/,
    pattern: /@\w+\.(get|post|put|patch|delete|route)\(\s*['"]([^'"]*)['"]/g,
  },
  {
    via: 'spring',
    within: /\.(java|kt)$/,
    pattern: /@(Get|Post|Put|Patch|Delete|Request)Mapping\(\s*(?:value\s*=\s*)?['"]([^'"]*)['"]/g,
  },
  { via: 'aspnet', within: /\.cs$/, pattern: /\[Http(Get|Post|Put|Patch|Delete)\(\s*"([^"]*)"/g },
  {
    via: 'rails',
    within: /(^|\/)config\/routes\.rb$/,
    pattern: /^[ \t]*(get|post|put|patch|delete|resources?)\s+[:'"]([\w/:-]+)/gm,
  },
  {
    via: 'wordpress',
    within: /\.php$/,
    pattern: /\b(register_rest_route)\s*\(\s*['"]([^'"]+)['"]/g,
  },
  { via: 'apache', within: /(^|\/)\.htaccess$/, pattern: /^[ \t]*(RewriteRule)\s+(\S+)/gm },
];

/** A server without a framework: it compares the address by itself. */
const OWN_SERVER = /\bcreateServer\s*\(|\b(?:Bun|Deno)\.serve\s*\(/;
const COMPARED: readonly RegExp[] = [
  /\b(?:url|pathname|path)\s*===?\s*['"`](\/[^'"`\s]{0,200})['"`]/g,
  /\b(?:url|pathname|path)\.startsWith\(\s*['"`](\/[^'"`\s]{0,200})['"`]/g,
  /\bcase\s+['"`](?:[A-Z]+ )?(\/[^'"`\s]{0,200})['"`]\s*:/g,
];

const lineAt = (text: string, index: number): number => {
  let line = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < index; i = text.indexOf('\n', i + 1)) line++;
  return line;
};

export function routesIn(path: string, text: string): Route[] {
  const found: Route[] = [];
  for (const { via, within, pattern } of PATTERNS) {
    if (!within.test(path)) continue;
    for (const match of text.matchAll(pattern)) {
      const method = (match[1] ?? '').toUpperCase();
      found.push({
        method: /^(GET|POST|PUT|PATCH|DELETE|ALL|ANY)$/.test(method) ? method : 'ANY',
        path: match[2] ?? '',
        source: `${path}:${lineAt(text, match.index)}`,
        via,
      });
    }
  }
  if (/\.(m|c)?(j|t)s$/.test(path) && OWN_SERVER.test(text))
    for (const pattern of COMPARED)
      for (const match of text.matchAll(pattern)) {
        const line = text.slice(text.lastIndexOf('\n', match.index) + 1).split('\n', 1)[0] ?? '';
        const method = /\bmethod\s*===?\s*['"](\w+)['"]/.exec(line)?.[1]?.toUpperCase() ?? 'ANY';
        const address = match[1] ?? '';
        if (!found.some((r) => r.path === address && r.method === method))
          found.push({ method, path: address, source: `${path}:${lineAt(text, match.index)}`, via: 'http' });
      }
  return found;
}

/** Address of a page that the web server runs directly. */
export function pageRoute(path: string, webRoot: string): Route | undefined {
  if (!/\.(php|html?|aspx?|jsp|cfm)$/i.test(path) || !path.startsWith(webRoot)) return undefined;
  const local = path.slice(webRoot.length);
  // Folders and names that hold parts of pages, not pages.
  if (
    /(^|\/)(includes?|inc|partials?|templates?|views?|layouts?|lib|libs|classes|config|models?|controllers?|core|system|application|app|src|tests?|vendor|migrations?|lang|locale|cron|_[^/]*)\//i.test(
      local,
    )
  )
    return undefined;
  if (
    /(^|\/)(config|connection|conexion|connect|db|database|functions?|funciones|header|footer|nav|navbar|sidebar|menu|head)\.(php|inc)$/i.test(
      local,
    )
  )
    return undefined;
  const address = `/${local.replace(/(^|\/)index\.(php|html?)$/i, '$1')}`;
  return { method: 'ANY', path: address, source: `${path}:1`, via: 'file' };
}

export { lineAt };
