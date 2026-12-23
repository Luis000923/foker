/** Backend and database heuristics over masked source, SQL migrations and Prisma schemas. */
import type { Collection } from './files.js';
import { finding, RULES, type Rule } from './finding.js';
import { lineAt, loopBodies, mask } from './scan.js';
import type { Finding } from './types.js';

const CODE = /\.(m?[jt]sx?|cjs|cts)$/i;
const TEST = /(^|\/)(tests?|__tests__|e2e|fixtures?)\/|\.(test|spec)\.[a-z]+$/i;
const QUERY =
  /\bawait\s+[\w.$?]*\.(findUnique|findFirst|findMany|findOne|findById|query|execute|aggregate|count|\$queryRaw)\s*(<[^>]{0,80}>)?\s*\(/;
const IO = /\bawait\s+(fetch|axios(\.\w+)?|got(\.\w+)?|readFile|fs\.\w+|request)\s*\(/;
const HANDLER_PATH = /(^|\/)(api|routes?|controllers?|handlers?)(\/|\.)/i;
const HANDLER_CODE =
  /\(\s*(req|request)\b[^)]{0,60},\s*(res|response|reply)\b|export\s+(async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/;

export async function analyzeServer(c: Collection): Promise<Finding[]> {
  const findings: Finding[] = [];
  const add = (rule: Rule, path: string, text: string, index: number) => {
    const line = lineAt(text, index);
    const evidence = text.split('\n')[line - 1] ?? '';
    findings.push(finding(rule, { path, line, evidence }));
  };
  const sql: { path: string; text: string }[] = [];
  for (const file of c.files) {
    if (TEST.test(file.path)) continue;
    if (/\.sql$/i.test(file.path)) {
      const text = await c.read(file.path);
      if (text !== null) sql.push({ path: file.path, text });
      continue;
    }
    if (/\.prisma$/i.test(file.path)) {
      const text = await c.read(file.path);
      if (text !== null) findings.push(...prismaIndexes(file.path, text));
      continue;
    }
    if (!CODE.test(file.path)) continue;
    const text = await c.read(file.path);
    if (text === null) continue;
    const code = mask(text);
    const strings = mask(text, false);
    for (const m of strings.matchAll(/\bSELECT\s+\*\s+FROM\b/gi)) add(RULES.selectStar, file.path, text, m.index);
    const reported = new Set<number>();
    for (const body of loopBodies(code)) {
      const block = code.slice(body.start, body.end);
      const query = QUERY.exec(block);
      const hit = query ?? IO.exec(block);
      if (!hit || reported.has(body.start + hit.index)) continue;
      reported.add(body.start + hit.index);
      add(query ? RULES.queryInLoop : RULES.awaitInLoop, file.path, text, body.start + hit.index);
    }
    const handler = HANDLER_PATH.test(file.path) || HANDLER_CODE.test(code);
    if (handler) {
      for (const m of code.matchAll(/\b\w+Sync\s*\(/g))
        if (/^(read|write|append|exists|stat|readdir|mkdir|pbkdf2|scrypt|randomBytes|generateKey)/.test(m[0]))
          add(RULES.syncInHandler, file.path, text, m.index);
      for (const m of code.matchAll(/\.findMany\s*\(\s*(\)|\{)/g)) {
        const call = code.slice(m.index, m.index + 600);
        if (!/\b(take|limit|first|cursor)\b/.test(call.slice(0, call.indexOf(')') + 1 || 600)))
          add(RULES.noPagination, file.path, text, m.index);
      }
    }
    for (const m of code.matchAll(/\bexpress\.static\s*\(([^()]*(\([^()]*\))?[^()]*)\)/g))
      if (!/maxAge|setHeaders|immutable/.test(m[1] ?? '')) add(RULES.staticCache, file.path, text, m.index);
    for (const m of code.matchAll(
      /\bPromise\.all(Settled)?\s*\(\s*(req|request|body|input|params|ids)\b[\w.]*\.map\(/g,
    ))
      add(RULES.unboundedAll, file.path, text, m.index);
    // A client built inside an indented block of a handler file is built on every request.
    if (handler)
      for (const m of code.matchAll(
        /^[ \t]{2,}[^\n]*?\b(new\s+(PrismaClient|Pool|Client)\s*\(|createConnection\s*\()/gm,
      ))
        add(RULES.clientPerRequest, file.path, text, m.index + m[0].length - 1);
  }
  findings.push(...sqlIndexes(sql));
  return findings;
}

const ident = (value: string) =>
  value
    .replace(/["`[\]]/g, '')
    .toLowerCase()
    .split('.')
    .pop() ?? '';

/** Foreign key columns of SQL migrations that no index, primary key or unique constraint starts with. */
export function sqlIndexes(files: { path: string; text: string }[]): Finding[] {
  const indexed = new Set<string>();
  const foreign: { table: string; column: string; path: string; line: number }[] = [];
  for (const { path, text } of files) {
    const sql = mask(
      text.replace(/--[^\n]*/g, (c) => ' '.repeat(c.length)),
      false,
    );
    let table = '';
    let offset = 0;
    for (const statement of sql.split(';')) {
      const name = /\b(?:CREATE|ALTER)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?([\w."`[\]]+)/i.exec(
        statement,
      );
      if (name) table = ident(name[1] as string);
      const index = /\bCREATE\s+(?:UNIQUE\s+)?INDEX\b[\s\S]*?\bON\s+(?:ONLY\s+)?([\w."`[\]]+)[^(]*\(\s*([\w"`[\]]+)/i;
      const created = index.exec(statement);
      if (created) indexed.add(`${ident(created[1] as string)}.${ident(created[2] as string)}`);
      if (name) {
        for (const m of statement.matchAll(/\b(?:PRIMARY\s+KEY|UNIQUE|INDEX|KEY)\s*(?:[\w"`]+\s*)?\(\s*([\w"`[\]]+)/gi))
          if (!/FOREIGN\s+$/i.test(statement.slice(0, m.index))) indexed.add(`${table}.${ident(m[1] as string)}`);
        for (const m of statement.matchAll(/(?:^|[(,])\s*([\w"`[\]]+)\s+[^,]*?\b(?:PRIMARY\s+KEY|UNIQUE)\b/gi))
          indexed.add(`${table}.${ident(m[1] as string)}`);
        const keys = [
          ...statement.matchAll(/\bFOREIGN\s+KEY\s*\(\s*([\w"`[\]]+)\s*\)/gi),
          ...statement.matchAll(/(?:^|[(,])\s*([\w"`[\]]+)\s+[\w]+(?:\(\d+\))?[^,()]*?\bREFERENCES\b/gi),
        ];
        for (const m of keys)
          foreign.push({
            table,
            column: ident(m[1] as string),
            path,
            line: lineAt(text, offset + m.index + m[0].length),
          });
      }
      offset += statement.length + 1;
    }
  }
  return foreign
    .filter((f) => !indexed.has(`${f.table}.${f.column}`))
    .map((f) => finding(RULES.missingIndex, { path: f.path, line: f.line, evidence: `${f.table}.${f.column}` }));
}

/** Prisma relation scalars without `@@index`, `@id` or `@unique` on their first column. */
export function prismaIndexes(path: string, text: string): Finding[] {
  const out: Finding[] = [];
  const schema = text.replace(/\/\/[^\n]*/g, (c) => ' '.repeat(c.length));
  for (const model of schema.matchAll(/\bmodel\s+(\w+)\s*\{([^}]*)\}/g)) {
    const body = model[2] as string;
    const covered = new Set<string>();
    for (const m of body.matchAll(/@@(?:index|id|unique)\s*\(\s*(?:fields:\s*)?\[\s*(\w+)/g))
      covered.add(m[1] as string);
    for (const m of body.matchAll(/^\s*(\w+)\s+[^\n]*@(?:id|unique)\b/gm)) covered.add(m[1] as string);
    for (const relation of body.matchAll(/@relation\([^)]*fields:\s*\[\s*(\w+)/g))
      if (!covered.has(relation[1] as string))
        out.push(
          finding(RULES.missingIndex, {
            path,
            line: lineAt(text, model.index + model[0].indexOf(relation[0])),
            evidence: `${model[1]}.${relation[1]}`,
          }),
        );
  }
  return out;
}
