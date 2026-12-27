import { redactSecrets } from './index.js';

const BEGIN = /-{4,5} ?BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)? ?-{4,5}/;
const END = /-{4,5} ?END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)? ?-{4,5}/;
const MARK = '[REDACTED:private-key-pem]';
/** Lines that may still belong to a key after its BEGIN: a 16384-bit RSA key has fewer than 200. */
const KEY_LINES = 400;
/** With nothing like a key in this many lines, it was only named in a message, or its end is missing. */
const PATIENCE = 12;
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
    (t) =>
      t.endsWith('=') || (t.length >= 12 && !t.includes('/') && /\d/.test(t) && /[a-z]/.test(t) && /[A-Z]/.test(t)),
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
  const single = (line: string) => redactLine(line).replace(GCP_KEY, '$1[REDACTED:gcp-service-account]');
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
    return `${before}${MARK}`;
  };
  return (raw) => {
    const line = raw.includes('\u001b') ? raw.replace(ANSI, '') : raw;
    if (left <= 0) return BEGIN.test(line) ? open(line) : single(raw);
    left--;
    const end = END.exec(line);
    if (end) {
      left = 0;
      return `${MARK}${open(line.slice(end.index + end[0].length))}`;
    }
    if (BEGIN.test(line)) return open(line);
    const text = line.replace(HEX, ' ');
    const run = ending(text);
    const alone = seen && run !== '' && /^[^A-Za-z0-9]*$/.test(text.trimEnd().slice(0, -run.length || undefined));
    const digest = seen && /^[0-9a-f]+$/.test(line.trim());
    if (LONG.test(text) || mixed(run) || alone || digest || run.endsWith('=') || PEM_HEADER.test(line)) {
      seen ||= LONG.test(text) || (run.length >= 16 && !run.includes('/'));
      quiet = 0;
      return MARK;
    }
    if (++quiet > PATIENCE) left = 0;
    return seen && keyEnd(text) ? MARK : single(raw);
  };
}
