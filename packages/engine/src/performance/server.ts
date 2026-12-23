/** Backend and database heuristics over masked source, SQL migrations and Prisma schemas. */
import type { Collection } from './files.js';
import { finding, RULES, type Rule } from './finding.js';
import { handlerBodies, type Loop, lineAt, lineText, loopBodies, mask } from './scan.js';
import type { Finding } from './types.js';

const CODE = /\.(m?[jt]sx?|cjs|cts)$/i;
const TEST = /(?:(?:^|\/)(?:tests?|__tests__|e2e|fixtures?)\/)|(?:\.(?:test|spec)\.[a-z]+$)/i;
const QUERY =
  /(\bawait\s+)?(?<![\w$.])([A-Za-z_$][\w$]{0,40}(?:\??\.[\w$]{1,40}){0,5}?)\??\.(findUnique|findFirst|findMany|findOne|findById|\$queryRaw|query|execute|aggregate|count|create|update|delete|upsert|save|insertOne|updateOne|deleteOne)\s*(?:<[^<>]{0,80}>)?\(/g;
/** Method names that only a data layer uses; the others need a receiver that looks like one. */
const DATA_METHOD = /^(findUnique|findFirst|findMany|findOne|findById|\$queryRaw|insertOne|updateOne|deleteOne)$/;
const DATA_RECEIVER =
  /(^|\.)(db|prisma|pool|client|conn|connection|knex|tx|trx|database|\w*[Rr]epo(sitory)?|\w*Model)(\??\.|$)/;
const IO = /\bawait\s+(?:fetch|axios(?:\.\w+)?|got(?:\.\w+)?|readFile|fs\.\w+|request)\s*\(/;
const HANDLER_PATH = /(^|\/)(api|routes?|controllers?|handlers?)(\/|\.)/i;
const HANDLER_CODE =
  /\(\s*(req|request)\b[^)]{0,60},\s*(res|response|reply)\b|export\s+(async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE)\b/;

/** First database call of a loop body, if any. */
function queryIn(block: string): number | null {
  for (const m of block.matchAll(QUERY)) {
    const data = DATA_RECEIVER.test(m[2] as string);
    const method = m[3] as string;
    if (DATA_METHOD.test(method) || data || (m[1] && /^(query|execute)$/.test(method))) return m.index;
  }
  return null;
}

/** Independent I/O awaited one by one: not a retry, not pagination, not a chain of dependent calls. */
function independentIo(loop: Loop, block: string): number | null {
  if (loop.kind !== 'for' || /attempt|retr|tries/i.test(loop.head) || /\bbreak\b/.test(block)) return null;
  const call = IO.exec(block);
  if (!call) return null;
  const args = block.slice(call.index, call.index + 300).split(';')[0] as string;
  // A variable of an outer scope reassigned in the body and used by the call carries state between iterations.
  for (const m of block.matchAll(/(?<!(?:const|let|var)\s)(?<![\w$.])([A-Za-z_$][\w$]{0,40})\s*=(?![=>])/g))
    if (new RegExp(`(?<![\\w$])${(m[1] as string).replaceAll('$', '\\$')}(?![\\w$])`).test(args)) return null;
  return call.index;
}

export async function analyzeServer(c: Collection): Promise<Finding[]> {
  const findings: Finding[] = [];
  const add = (rule: Rule, path: string, text: string, index: number) => {
    findings.push(finding(rule, { path, line: lineAt(text, index), evidence: lineText(text, index) }));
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
    // Only a literal that is a query: prose mentioning SELECT * is not one.
    for (const m of strings.matchAll(/["'`]\s*SELECT\s+\*\s+FROM\b/gi)) add(RULES.selectStar, file.path, text, m.index);
    const handler = HANDLER_PATH.test(file.path) || HANDLER_CODE.test(code);
    const reported = new Set<number>();
    const once = (rule: Rule, index: number) => {
      if (reported.has(index)) return;
      reported.add(index);
      add(rule, file.path, text, index);
    };
    for (const loop of loopBodies(code)) {
      const block = code.slice(loop.start, loop.end + 1);
      const query = queryIn(block);
      if (query !== null) once(RULES.queryInLoop, loop.start + query);
      else if (handler) {
        const io = independentIo(loop, block);
        if (io !== null) once(RULES.awaitInLoop, loop.start + io);
      }
    }
    // Inside a request handler only: module setup and factories run once.
    for (const body of handlerBodies(code)) {
      const block = code.slice(body.start, body.end);
      for (const m of block.matchAll(
        /(?<![\w$])(read|write|append|exists|stat|readdir|mkdir|pbkdf2|scrypt)\w{0,30}Sync\s*\(/g,
      ))
        once(RULES.syncInHandler, body.start + m.index);
      for (const m of block.matchAll(/\b(randomBytes|generateKey\w{0,20})Sync\s*\(/g))
        once(RULES.syncInHandler, body.start + m.index);
      for (const m of block.matchAll(/\bnew\s+(PrismaClient|Pool|Client)\s*\(|\bcreateConnection\s*\(/g))
        if (!/\?\?=|\|\|=/.test(lineText(code, body.start + m.index)))
          once(RULES.clientPerRequest, body.start + m.index);
    }
    if (handler)
      for (const m of code.matchAll(/\.findMany\s*\(\s*(\)|\{)/g)) {
        const call = code.slice(m.index, m.index + 600);
        if (!/\b(take|limit|first|cursor)\b/.test(call.slice(0, call.indexOf(')') + 1 || 600)))
          once(RULES.noPagination, m.index);
      }
    for (const m of code.matchAll(/\bexpress\.static\s*\(/g))
      if (!/maxAge|setHeaders|immutable/.test(code.slice(m.index, m.index + 300).split(';')[0] as string))
        once(RULES.staticCache, m.index);
    for (const m of code.matchAll(
      /\bPromise\.all(Settled)?\s*\(\s*(req|request|body|input|params|ids)\b[\w.]{0,60}\.map\(/g,
    ))
      once(RULES.unboundedAll, m.index);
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

/** Splits a statement at commas, and at the parenthesis opening the column list, in one pass. */
function definitions(statement: string): { text: string; at: number }[] {
  const out: { text: string; at: number }[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= statement.length; i++) {
    const c = statement[i];
    if (c === '(') {
      if (depth++ === 0) {
        out.push({ text: statement.slice(from, i), at: from });
        from = i + 1;
      }
    } else if (c === ')') depth--;
    else if ((c === ',' && depth <= 1) || c === undefined) {
      out.push({ text: statement.slice(from, i), at: from });
      from = i + 1;
    }
  }
  return out;
}

const COLUMN = /^\s*([\w"`[\]]+)\s+\w/;
const CONSTRAINT_WORD = /^(constraint|primary|unique|index|key|foreign|check|alter|create|add)$/i;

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
      const name = /\b(?:CREATE|ALTER)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:ONLY\s+)?([\w."`[\]]{1,200})/i.exec(
        statement,
      );
      if (name) table = ident(name[1] as string);
      const created =
        /\bCREATE\s{1,20}(?:UNIQUE\s{1,20})?INDEX\b[^(]{0,300}?\bON\s{1,20}(?:ONLY\s{1,20})?([\w."`[\]]{1,200})[^(]{0,200}\(\s*([\w"`[\]]{1,200})/i.exec(
          statement,
        );
      if (created) indexed.add(`${ident(created[1] as string)}.${ident(created[2] as string)}`);
      if (name) {
        for (const m of statement.matchAll(
          /\b(?:PRIMARY\s+KEY|UNIQUE|INDEX|KEY)\b\s*(?:[\w"`]{1,100}\s*)?\(\s*([\w"`[\]]{1,200})/gi,
        ))
          if (!/FOREIGN\s+$/i.test(statement.slice(Math.max(0, m.index - 20), m.index)))
            indexed.add(`${table}.${ident(m[1] as string)}`);
        for (const part of definitions(statement)) {
          const add = (column: string) =>
            foreign.push({ table, column: ident(column), path, line: lineAt(text, offset + part.at + 1) });
          const key = /\bFOREIGN\s+KEY\s*$/i.test(part.text)
            ? /^\s*([\w"`[\]]{1,200})\s*\)/.exec(
                statement.slice(part.at + part.text.length + 1, part.at + part.text.length + 260),
              )
            : null;
          if (key) add(key[1] as string);
          const column = COLUMN.exec(part.text)?.[1];
          if (!column || CONSTRAINT_WORD.test(column)) continue;
          if (/\b(PRIMARY\s+KEY|UNIQUE)\b/i.test(part.text)) indexed.add(`${table}.${ident(column)}`);
          if (/\bREFERENCES\b/i.test(part.text)) add(column);
        }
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
  for (const model of schema.matchAll(/^[ \t]*model[ \t]+(\w+)[ \t]*\{([^{}]{0,20000})\}/gm)) {
    const body = model[2] as string;
    const covered = new Set<string>();
    for (const m of body.matchAll(/@@(?:index|id|unique)\s{0,20}\(\s{0,20}(?:fields:\s{0,20})?\[\s{0,20}(\w+)/g))
      covered.add(m[1] as string);
    for (const m of body.matchAll(/^[ \t]*(\w+)[ \t]+[^\n]*@(?:id|unique)\b/gm)) covered.add(m[1] as string);
    for (const relation of body.matchAll(/@relation\([^()]{0,200}?fields:\s{0,20}\[\s{0,20}(\w+)/g))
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
