import type { Finding } from '@foker/schemas';
import { scanConfigComments } from './comments.js';

/** What {@link matches} needs from a rule: a global `RegExp`, or a linear scanner with the same shape. */
interface Pattern {
  lastIndex: number;
  exec(text: string): { 0: string; index: number; [group: number]: string | undefined } | null;
}

interface Span {
  index: number;
  value: string;
}

/** Adapts a whole-text scanner to the `lastIndex`/`exec` loop of the regular expressions. */
function scanner(find: (text: string) => Span[]): Pattern {
  let text: string | undefined;
  let spans: Span[] = [];
  const pattern: Pattern = {
    lastIndex: 0,
    exec(input) {
      if (pattern.lastIndex === 0 || input !== text) {
        text = input;
        spans = find(input);
      }
      const span = spans[pattern.lastIndex];
      if (!span) {
        pattern.lastIndex = 0;
        return null;
      }
      pattern.lastIndex++;
      return { 0: span.value, index: span.index };
    },
  };
  return pattern;
}

/**
 * JSON Web Tokens: `eyJ<head>.<part>.<part>` with minimum lengths, as the regular expression
 * `\beyJ[\w-]{head,}\.[\w-]{part,}\.[\w-]{part,}` (plus a final `\b` when `wordEnd`), but in linear time:
 * the expression is quadratic on long runs such as `eyJ-eyJ-eyJ-…`.
 */
export function findJwtSpans(text: string, head: number, part: number, wordEnd: boolean): Span[] {
  const found: Span[] = [];
  for (const run of text.matchAll(/[A-Za-z0-9_.-]+/g)) {
    const segments = run[0].split('.');
    const starts: number[] = [];
    let offset = run.index;
    for (const segment of segments) {
      starts.push(offset);
      offset += segment.length + 1;
    }
    for (let i = 0; i + 2 < segments.length; i++) {
      const [first, second, third] = [segments[i], segments[i + 1], segments[i + 2]] as [string, string, string];
      let length = third.length;
      // A final word boundary leaves trailing hyphens out.
      if (wordEnd) while (length > 0 && third[length - 1] === '-') length--;
      if (second.length < part || length < part) continue;
      let at = first.indexOf('eyJ');
      while (at > 0 && first[at - 1] !== '-') at = first.indexOf('eyJ', at + 1);
      if (at < 0 || first.length - at - 3 < head) continue;
      const index = (starts[i] as number) + at;
      found.push({ index, value: text.slice(index, (starts[i + 2] as number) + length) });
      i += 2;
    }
  }
  return found;
}

/** PEM private keys, up to their first END marker when there is one; one pass for any number of markers. */
const PEM_REST =
  /(?:(?:(?:\\r)?(?:\\n|\r?\n)[ \t]*)+(?:(?:Proc-Type|DEK-Info|Version|Comment): [^\r\n\\]*|[A-Za-z0-9+/=]{16,}|[A-Za-z0-9+/]{2,15}={1,2}(?![\w=])|=[A-Za-z0-9+/]{4}(?![\w=])))+/y;
function findPemSpans(text: string): Span[] {
  const ends = [...text.matchAll(/-----END (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----/g)];
  const found: Span[] = [];
  let next = 0;
  let consumed = 0;
  for (const begin of text.matchAll(/-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY(?: BLOCK)?-----/g)) {
    if (begin.index < consumed) continue;
    const body = begin.index + begin[0].length;
    while (next < ends.length && (ends[next] as RegExpExecArray).index < body) next++;
    const end = ends[next];
    // Without its end the text was cut: the key is what follows with the shape of one.
    PEM_REST.lastIndex = body;
    consumed = end ? end.index + end[0].length : body + (PEM_REST.exec(text)?.[0].length ?? 0);
    found.push({ index: begin.index, value: text.slice(begin.index, consumed) });
  }
  return found;
}

const rules: [string, Pattern, number?][] = [
  ['aws-access-key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['aws-secret-key', /aws_secret_access_key["']?\s*[:=]\s*["']?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi, 1],
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{82})\b/g],
  ['gitlab-pat', /\bglpat-[A-Za-z0-9_-]{20,}\b/g],
  ['slack-token', /\bxox[abpr]-[A-Za-z0-9-]{20,}\b/g],
  // It looks for the secret anywhere in a text, also inside another URL, so it has no anchors on purpose: it trusts no
  // address because of a match. The path is the secret, whatever the scheme, the port or how the text escapes it.
  [
    'slack-webhook',
    /hooks\.slack(?:-gov)?\.com(?::\d{1,5})?(?:(?:\\?\/|%2F)(?:services|triggers|workflows))(?:(?:\\?\/|%2F)[A-Z0-9]{1,40}){2,3}(?:\\?\/|%2F)[A-Z0-9]{24,}/gi,
  ],
  ['stripe-secret', /\b[sr]k_live_[A-Za-z0-9]{24,}\b/g],
  ['google-api-key', /\bAIza[A-Za-z0-9_-]{35}\b/g],
  ['gcp-service-account', /"private_key_id"\s*:\s*"[^"]+"[\s\S]{0,4096}?"private_key"\s*:\s*"([^"\n]+)"/g, 1],
  ['gcp-service-account', /"private_key"\s*:\s*"([^"\n]+)"(?=[\s\S]{0,4096}?"private_key_id"\s*:\s*"[^"]+")/g, 1],
  ['private-key-pem', scanner(findPemSpans)],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['pypi-token', /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{30,}\b/g],
  ['openai-key', /\bsk-(?:proj-[A-Za-z0-9_-]{48,}|[A-Za-z0-9]{48})\b/g],
  ['anthropic-key', /\bsk-ant-[A-Za-z0-9_-]{40,}\b/g],
  ['azure-storage-key', /AccountKey=([A-Za-z0-9+/]{86}==)(?![A-Za-z0-9+/=])/g, 1],
  ['twilio-key', /\bSK[a-fA-F0-9]{32}\b/g],
  ['sendgrid-key', /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g],
  ['mailgun-key', /\bkey-[a-fA-F0-9]{32}\b/g],
  ['jwt', scanner((text) => findJwtSpans(text, 13, 16, true))],
  ['discord-bot-token', /\b[A-Za-z0-9_-]{24,26}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,38}\b/g],
  ['telegram-bot-token', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g],
  [
    'heroku-api-key',
    /heroku(?:_api_key)?\s*[:=]\s*["']?([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})/gi,
    1,
  ],
  ['databricks', /\bdapi[a-f0-9]{32}\b/g],
  ['generic-password-assignment', /\b(?:password|secret|token|api_key)["']?\s*[:=]\s*["']?([^\s"';,}]{12,})/gi, 1],
];
function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let result = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    result -= p * Math.log2(p);
  }
  return result;
}
interface Match {
  start: number;
  end: number;
  rule: string;
}
function matches(text: string): Match[] {
  const found: Match[] = [];
  for (const [rule, regex, group] of rules) {
    regex.lastIndex = 0;
    for (let m = regex.exec(text); m; m = regex.exec(text)) {
      const value = m[group ?? 0];
      // El placeholder de Foker solo exime cuando es el valor completo: `"__FOKER_SECRET_A__<secreto>"` no.
      if (!value || /^__FOKER_SECRET_[A-Za-z0-9_]+__$/.test(value)) continue;
      if (/EXAMPLE|xxxx|placeholder|<[^<>]*>|\$\{|process\.env/i.test(m[0])) continue;
      if (rule === 'generic-password-assignment' && entropy(value) < 3.5) continue;
      const start = m.index + (group ? m[0].indexOf(value) : 0);
      found.push({ start, end: start + value.length, rule });
    }
  }
  // Una coincidencia específica prevalece sobre la heurística y sobre coincidencias internas.
  found.sort(
    (a, b) =>
      a.start - b.start ||
      (a.rule === 'generic-password-assignment' ? 1 : b.rule === 'generic-password-assignment' ? -1 : b.end - a.end),
  );
  const selected: Match[] = [];
  for (const match of found) {
    const prior = selected.at(-1);
    if (!prior || prior.end <= match.start) selected.push(match);
    else prior.end = Math.max(prior.end, match.end);
  }
  return selected;
}
export function scanText(text: string, { file }: { file?: string } = {}): Finding[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  const known: Finding[] = matches(text).map((m) => {
    let lo = 0;
    let hi = starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if ((starts[mid] ?? 0) <= m.start) lo = mid;
      else hi = mid;
    }
    return {
      rule: `secret/${m.rule}`,
      ...(file ? { file } : {}),
      line: lo + 1,
      col: m.start - (starts[lo] ?? 0) + 1,
      severity: m.rule === 'generic-password-assignment' ? 'warning' : 'error',
      message: `Secreto detectado (${m.rule}).`,
    };
  });
  if (!file) return known;
  // One finding for a line is enough: the rule of a known key says more.
  const lines = new Set(known.map((f) => f.line));
  return [...known, ...scanConfigComments(text, file).filter((f) => !lines.has(f.line))];
}
export function scanAddedLines(diff: { file: string; lines: { line: number; text: string }[] }[]): Finding[] {
  return diff.flatMap(({ file, lines }) => {
    const text = lines.map((entry) => entry.text).join('\n');
    return scanText(text, { file }).map((finding) => ({
      ...finding,
      line: lines[(finding.line ?? 1) - 1]?.line ?? 1,
    }));
  });
}
export function redactSecrets(text: string): string {
  // Matches are sorted and disjoint: the output is assembled once, whatever their number.
  const out: string[] = [];
  let at = 0;
  for (const m of matches(text)) {
    out.push(text.slice(at, m.start), `[REDACTED:${m.rule}]`);
    at = m.end;
  }
  out.push(text.slice(at));
  return out.join('');
}
