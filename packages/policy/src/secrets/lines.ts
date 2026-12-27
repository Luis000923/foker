import { redactSecrets } from './index.js';

const BEGIN = /-{4,5} ?BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)? ?-{4,5}/;
const END = /-{4,5} ?END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)? ?-{4,5}/;
const MARK = '[REDACTED:private-key-pem]';
/** Doubtful lines that are hidden after a BEGIN. The lines that have the shape of a key do not count: they have no limit. */
const KEY_LINES = 400;
/** With nothing like a key in this many lines, it was only named in a message, or its end is missing. */
const PATIENCE = 12;
/** Environment variables and headers, as a program prints them. For output only: in source they are mostly names. */
const NAMED =
  /\b([A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN|API_KEY|ACCESS_KEY|PRIVATE_KEY) {0,3}= {0,3}["']?|(?:Bearer|Basic) {1,3})([^\s"'$<>*[\]{}()]{12,})/g;
const WORDS = /^[A-Za-z]?[a-z]+(?:[-_.][a-z]+)*[-_.]?v?\d{1,4}$/;
/** Two folders or more, and none with the look of a random value. */
const isPath = (v: string) =>
  /^\.{0,2}\/[^/]+\//.test(v) &&
  !v.split('/').some((part) => /[A-Z]/.test(part) && /[a-z]/.test(part) && /\d/.test(part));
/** After the name of a variable almost everything is a secret. After `Bearer`, in a sentence, a word may come. */
const isSecret = (name: string, v: string) =>
  /\d/.test(v) && !isPath(v) && !v.startsWith('process.env.') && (name.includes('=') || !WORDS.test(v));
/** The rules for one line of the output of a program, over those that `text` already went through. */
export function redactOutputLine(text: string): string {
  return text
    .replace(GCP_KEY, '$1[REDACTED:gcp-service-account]')
    .replace(NAMED, (all, name, value) => (isSecret(name, value) ? `${name}[REDACTED:named-secret]` : all));
}
/**
 * How the DER or OpenSSH body of a private key begins, for the output that lost the BEGIN line: PKCS#1, PKCS#8, SEC 1 and
 * `openssh-key-v1`. Certificates and public keys begin in another way.
 */
const KEY_START =
  /(?<![A-Za-z0-9+/])(?:MII[A-Za-z0-9+/]{3}(?:IBAAK[BC]|IBADANBgkqhkiG9w0BAQEFAASC)|MI[GH][A-Za-z0-9+/]AgEAMB|MHcCAQEE|MIGkAgEBBD|MC4CAQAwBQYDK2Vw|b3BlbnNzaC1rZXktdjE)[A-Za-z0-9+/=]*/;
/** A whole line of a PEM body: the widths that the usual programs write. */
const BODY = /(?:^|[^A-Za-z0-9+/=])([A-Za-z0-9+/]{64}|[A-Za-z0-9+/]{70}|[A-Za-z0-9+/]{76})(?:\\[nr]|["'`,;\s])*$/;
const PUBLIC = /^-{4,5} ?BEGIN (?!(?:[A-Z0-9]+ )*PRIVATE)[A-Z0-9 ]{3,60}-{4,5}$/;
/** The first part of a token with a known beginning, cut by the end of the line. */
const CUT_TOKEN =
  /(?<![A-Za-z0-9])(?:gh[opsur]_|github_pat_|glpat-|xox[abpr]-|sk-ant-|sk-proj-|AKIA|ASIA|eyJ(?=[\w-]{10}))([A-Za-z0-9_.-]{0,400}?)(\\?)$/;
const CUT_REST = /^(\s*["']?)([A-Za-z0-9_.-]{6,})/;
const PEM_HEADER = /\b(?:Proc-Type|DEK-Info|Comment|Version|Subject):/;
/** One field of a service account, whatever line its other fields are on. */
const GCP_KEY = /("private_key"\s*:\s*")([^"]{16,})/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: colors that a tool adds inside or around the key.
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const LONG = /[A-Za-z0-9+/]{32,}/;
/** A commit or a digest. No line of a key has only these. */
const HEX = /(?<![A-Za-z0-9+/])[0-9a-f]{7,128}(?![A-Za-z0-9+/=])/g;
const TOKEN = /[A-Za-z0-9+/]{2,}(?:={1,2}(?![\w=]))?/g;
/** The end of a key with more text after it: with padding, or long and mixed as no word is. */
const keyEnd = (line: string) =>
  (line.match(TOKEN) ?? []).some(
    (t) => t.endsWith('=') || (t.length >= 12 && /\d/.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t)),
  );

/** The base64 that ends the line, after whatever a log, `grep -n` or a quote put before or after it. */
function ending(line: string): string {
  const text = line.trimEnd();
  let end = text.length;
  for (;;) {
    if (/["'`,;]/.test(text[end - 1] ?? '')) end--;
    else if (text[end - 2] === '\\' && /[nr]/.test(text[end - 1] ?? '')) end -= 2;
    else break;
  }
  const close = end;
  while (end > 0 && text[end - 1] === '=') end--;
  let start = end;
  while (start > 0 && /[A-Za-z0-9+/]/.test(text[start - 1] as string)) start--;
  return text.slice(start, close);
}
/** Letters that mix as those of a key do, and not as those of a word. */
const mixed = (run: string) => run.length >= 8 && (/[0-9+/=]/.test(run) || /[a-z][A-Z]|[A-Z]{2}[a-z]/.test(run));

/**
 * Redacts a stream line by line. {@link redactSecrets} needs the BEGIN and END marks of a private key in the same text;
 * this one remembers that a key is open, so its body never reaches a log or a summary. Use one for each stream.
 *
 * While a key is open it prefers to hide too much. A BEGIN mark without a key after it closes soon, so that a message that
 * only names it does not hide the errors that follow.
 */
export function lineRedactor(redactLine: (line: string) => string = redactSecrets): (line: string) => string {
  let left = 0;
  let seen = false;
  let quiet = 0;
  /** A key began and its end did not come: its lines are still looked for, but only by their exact shape. */
  let pending = false;
  let published = false;
  /** The line before was a piece of a key without its BEGIN. */
  let piece = false;
  let cut = false;
  const single = (line: string) => {
    let out = redactOutputLine(redactLine(line));
    if (cut)
      out = out.replace(CUT_REST, (all, before, rest) => (/\d/.test(rest) ? `${before}[REDACTED:cut-token]` : all));
    const part = CUT_TOKEN.exec(out);
    cut = part !== null;
    // With the prefix alone, all of the secret is in the next line.
    return part?.[1] ? `${out.slice(0, part.index)}[REDACTED:cut-token]${part[2]}` : out;
  };
  const open = (line: string): string => {
    const begin = BEGIN.exec(line);
    if (!begin) return single(line);
    const before = single(line.slice(0, begin.index));
    const rest = line.slice(begin.index + begin[0].length);
    const end = END.exec(rest);
    if (end) return `${before}${MARK}${open(rest.slice(end.index + end[0].length))}`;
    left = KEY_LINES;
    seen = false;
    quiet = 0;
    pending = false;
    return `${before}${MARK}`;
  };
  /** Outside a key, or where one was left without an end. */
  const outside = (raw: string, line: string): string => {
    const start = KEY_START.exec(line);
    if (start) {
      const rest = line.slice(start.index + start[0].length);
      const text = `${single(line.slice(0, start.index))}${MARK}${single(rest)}`;
      left = KEY_LINES;
      seen = true;
      quiet = 0;
      return text;
    }
    const found = BODY.exec(line);
    const body = found && !published && !/^[0-9a-f]+$/.test(found[1] as string) ? found : null;
    // Only what follows its mark at once is public.
    published = PUBLIC.test(line.trim()) || (published && found !== null);
    if (body && /\d/.test(body[1] as string) && /[a-z]/.test(body[1] as string) && /[A-Z]/.test(body[1] as string)) {
      piece = true;
      const at = line.indexOf(body[1] as string, body.index);
      return `${single(line.slice(0, at))}${MARK}${line.slice(at + (body[1] as string).length)}`;
    }
    // The short line that ends the body.
    const last = (piece || pending) && /^[A-Za-z0-9+/]{2,75}={1,2}$/.test(line.trim());
    piece = false;
    return last ? MARK : single(raw);
  };
  return (raw) => {
    const line = raw.includes('\u001b') ? raw.replace(ANSI, '') : raw;
    const end = END.exec(line);
    if (end && !BEGIN.test(line.slice(0, end.index))) {
      left = 0;
      pending = false;
      piece = false;
      // What comes before the mark in its line is the end of the key only if one is open.
      return `${MARK}${open(line.slice(end.index + end[0].length))}`;
    }
    if (BEGIN.test(line)) return open(line);
    if (left <= 0) return outside(raw, line);
    const text = line.replace(HEX, ' ');
    const run = ending(text);
    const alone = seen && run !== '' && /^[^A-Za-z0-9]*$/.test(text.trimEnd().slice(0, -run.length || undefined));
    const digest = seen && /^[0-9a-f]+$/.test(line.trim());
    if (LONG.test(text) || mixed(run) || alone || digest || run.endsWith('=') || PEM_HEADER.test(line)) {
      if (!LONG.test(text) && !(alone && run.length >= 12)) left--;
      seen ||= LONG.test(text) || (run.length >= 16 && !run.includes('/'));
      quiet = 0;
      pending = seen;
      return MARK;
    }
    left--;
    if (++quiet > PATIENCE) left = 0;
    return seen && keyEnd(text) ? MARK : single(raw);
  };
}
