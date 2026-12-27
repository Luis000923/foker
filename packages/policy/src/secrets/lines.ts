import { redactSecrets } from './index.js';

const BEGIN = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/;
const END = /-----END (?:[A-Z0-9]+ )?PRIVATE KEY-----/;
const MARK = '[REDACTED:private-key-pem]';
/** Lines that may still belong to a key after its BEGIN: a 16384-bit RSA key has fewer than 200. */
const KEY_LINES = 400;
const PEM_HEADER = /\b(?:Proc-Type|DEK-Info):/;
/** One field of a service account, whatever line its other fields are on. */
const GCP_KEY = /("private_key"\s*:\s*")([^"]{16,})/g;

/** What a log puts around a line of a key: quotes, a diff sign, a gutter, an escaped line end. */
const bare = (word: string) => word.replace(/^[+\-"'`|>]+/, '').replace(/(?:\\[nr]|["'`,;])+$/, '');
const words = (text: string) => text.split(/\s+/).map(bare).filter(Boolean);
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Redacts a stream line by line. {@link redactSecrets} needs the BEGIN and END marks of a private key in the same text;
 * this one remembers that a key is open, so its body never reaches a log or a summary. Use one for each stream.
 *
 * A BEGIN mark without a key after it (a message that names it) hides nothing else: only lines with the shape of a key
 * body are replaced, and only for a bounded number of lines.
 */
export function lineRedactor(redactLine: (line: string) => string = redactSecrets): (line: string) => string {
  let left = 0;
  let before = 0;
  /** The line before this one was a full line of the key. */
  let inside = false;
  const single = (line: string) => redactLine(line).replace(GCP_KEY, '$1[REDACTED:gcp-service-account]');
  const open = (line: string): string => {
    // Keys that begin and end in this line are for the rules of one text.
    let from = 0;
    for (;;) {
      const begin = BEGIN.exec(line.slice(from));
      if (!begin) return single(line);
      const at = from + begin.index;
      const end = END.exec(line.slice(at));
      if (!end) {
        left = KEY_LINES;
        inside = false;
        before = words(line.slice(0, at)).length;
        return `${single(line.slice(0, at))}${MARK}`;
      }
      from = at + end.index + end[0].length;
    }
  };
  return (line) => {
    if (left <= 0) return open(line);
    left--;
    const end = END.exec(line);
    if (end) {
      left = 0;
      return `${MARK}${open(line.slice(end.index + end[0].length))}`;
    }
    if (BEGIN.test(line)) return open(line);
    const all = words(line);
    const full = all.some((w) => w.length >= 32 && BASE64.test(w));
    // The last line of a key is short: it comes after a full one, with the same prefix that BEGIN had.
    const tail = inside && all.length === before + 1 && BASE64.test(all.at(-1) ?? '');
    const body = full || tail || PEM_HEADER.test(line);
    inside = full;
    return body ? MARK : single(line);
  };
}
