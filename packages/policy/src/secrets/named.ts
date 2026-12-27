/**
 * Secrets that are known by their name or their place, not by their shape: `client_secret: x`, `--password x`,
 * `https://user:x@host`, headers. For the output of programs only: in source code those names are mostly variables.
 *
 * A value without a name next to it cannot be told from other text. These rules do not try.
 */
const MARK = '[REDACTED:named-secret]';
const KEY =
  '(?:pass(?:word|wd|phrase)|(?:db|database|smtp|mail|ftp|redis|mysql|pg|postgres|mongo|user|admin|root)_?pass|pwd|secret(?:[_-]?key(?:[_-]?base)?)?|token|(?:api|access|private|encryption|signing|app|account)[_-]?key|credentials?|connection[_-]?string|_auth)';
const NAME = `(?<![\\w-])[\\w.-]{0,40}?${KEY}`;
/** `"a"`, `'a'` or the `\"a\"` of a JSON inside a string. */
const QUOTED = `(?:"((?:[^"\\\\]|\\\\.){4,400})"|'((?:[^'\\\\]|\\\\.){4,400})'|\\\\{1,3}"([^"\\\\]{4,400})\\\\{1,3}")`;

const ANY =
  /pass|pwd|secret|token|key|credential|connection|auth|cookie|bearer|basic|identified|signature|sig=|:\/\/|curl/i;
const NAMED_QUOTED = new RegExp(`(${NAME}\\\\{0,3}["']?\\s{0,3}(?:=>|[:=])\\s{0,3})${QUOTED}`, 'gi');
const ASSIGNED = new RegExp(`(${NAME})(\\s{0,3}=\\s{0,3})(["']?)([^\\s"'&]{6,})`, 'gi');
/** `key: value` alone in its line: YAML, a header, or what a program prints with one of its usual prefixes. */
const ALONE = new RegExp(
  `^(\\s*(?:[-<>*+]\\s+|\\d+[:|]\\s*)?["']?[\\w.-]{0,40}?${KEY}["']?\\s{0,3}:\\s{1,8})([^\\s"'{}[\\]|>&*!][^\\s"']{5,})(?=\\s*(?:#.*)?$)`,
  'i',
);
const COLON = new RegExp(`(${NAME}\\s{0,3}:\\s{0,3})([^\\s"',;{}()[\\]]{8,})`, 'gi');
const FLAG =
  /((?<![\w-])--?[\w-]{0,30}(?:password|passwd|pwd|passphrase|secret|token|api-?key|access-?key)(=|\s{1,4}))(?:"([^"]{3,400})"|'([^']{3,400})'|([^\s"']{4,}))/gi;
const URL_PASSWORD = /(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/@:"'<>[]{0,100}:)([^\s/@"'<>]{1,200})(?=@)/gi;
const URL_TOKEN = /(\bhttps?:\/\/)([^\s/@:."'<>]{16,200})(?=@)/gi;
const SIGNATURE = /([?&,\s](?:sig|signature|x-amz-signature|key|auth|response)=["']?)([^\s&"'<>#,]{8,})/gi;
const HEADER =
  /(\b(?:proxy-)?authorization["']?\s{0,3}:\s{0,3}["']?(?:(?:bearer|basic|token|apikey|negotiate)\s{1,3})?|\bx-[\w-]{0,40}(?:key|token|secret|auth)\s{0,3}:\s{0,3})([^\s"',]{6,})/gi;
const SCHEME = /(\b(?:Bearer|Basic) {1,3})([^\s"'$<>*[\]{}()]{12,})/g;
const COOKIE = /\b(?:set-)?cookie["']?\s{0,3}:.*/i;
const CURL_USER = /(\s(?:-u|--user)[\s=]{0,3}["']?[^\s:"']{1,100}:)([^\s"']{3,})/g;
const TAG = new RegExp(`(<[\\w.:-]{0,40}?${KEY}>)([^\\s<]{4,400})(?=</)`, 'gi');
const NETRC = /(\blogin\s+\S{1,100}\s+password\s+)(\S{3,})/gi;
const SQL = /(\bidentified\s+(?:with\s+\S{1,60}\s+)?by\s+')([^']{3,400})(?=')/gi;

const WORDS = /^[A-Za-z]?[a-z]+(?:[-_.][a-z]+)*[-_.]?v?\d{1,4}$/;
/** What stands for a value, says something about it, or is code that reads it. */
const NO_VALUE =
  /^(?:[*xX.•_-]+|(?:null|undefined|none|true|false|string|number|boolean|object|text|value|example|password|passwd|pass|secret|token|required|optional|missing|invalid|incorrect|expired|empty|unauthorized|changed|updated|hidden|masked|redacted|include|omit|same-origin|expected|unexpected|received|rejected|accepted|generated|created|revoked|refreshed|identifier|option|flag|cannot|should|stdin|prompt|default|does|with|from|that|must|will|when|were|have|this|using|based|authentication|authorization|failed|mismatch|not[_-]?\w*|bearer|basic|digest|negotiate|aws4-hmac-sha256)[.,:;!]?)$/i;
const REFERENCE =
  /^(?:\[|<|\$|%|\{\{|=|\/\/|(?:process|import|config|env|options?|this|self|args|req|request|props|ctx|secrets|vars|data|os|settings)\b[.[(])|\w\(/;
/** Two folders or more, and none with the look of a random value. */
const isPath = (v: string) =>
  /^(?:\.{0,2}\/[^/]+\/|[A-Za-z]:\\)/.test(v) &&
  !v.split('/').some((part) => /[A-Z]/.test(part) && /[a-z]/.test(part) && /\d/.test(part));
const isValue = (v: string) => !NO_VALUE.test(v) && !REFERENCE.test(v) && !isPath(v);
const hasDigit = (v: string) => /\d/.test(v);

/** The rules for one line, over the text that the rules by shape already went through. */
export function redactNamed(line: string): string {
  if (!ANY.test(line)) return line;
  let out = line
    .replace(URL_PASSWORD, (all, before, v) => (isValue(v) ? before + MARK : all))
    .replace(URL_TOKEN, (all, before, v) => (hasDigit(v) && isValue(v) ? before + MARK : all))
    .replace(NAMED_QUOTED, (all, before, a, b, c) => {
      const v = (a ?? b ?? c) as string;
      // A sentence about the field, such as those of a form that was refused.
      if (!isValue(v) || (/\s/.test(v) && !hasDigit(v))) return all;
      return before + all.slice(before.length).replace(v, () => MARK);
    })
    .replace(ASSIGNED, (all, name, equals, quote, v) => {
      if (!isValue(v) || /^(?:OLD)?PWD$/.test(name)) return all;
      // With spaces and no digit it is more often source code than a value.
      const sure = hasDigit(v) || name === name.toUpperCase() || (equals === '=' && !/[;,)]$/.test(v));
      return sure ? `${name}${equals}${quote}${MARK}` : all;
    })
    .replace(FLAG, (all, before, equals, a, b, c) => {
      const v = (a ?? b ?? c) as string;
      if (!isValue(v) || (equals !== '=' && (v.length < 6 || v.startsWith('-')) && a === undefined && b === undefined))
        return all;
      return before + all.slice(before.length).replace(v, () => MARK);
    })
    .replace(HEADER, (all, before, v) => (isValue(v) && (v.length >= 8 || hasDigit(v)) ? before + MARK : all))
    .replace(SCHEME, (all, before, v) =>
      (hasDigit(v) || v.length >= 20) && !isPath(v) && !WORDS.test(v) && isValue(v) ? before + MARK : all,
    )
    .replace(SIGNATURE, (all, before, v) => (hasDigit(v) && isValue(v) ? before + MARK : all))
    .replace(COOKIE, (all) => all.replace(/=([^;\s"',]{8,})/g, (_, v) => (isValue(v) ? `=${MARK}` : `=${v}`)))
    .replace(TAG, (all, before, v) => (isValue(v) ? before + MARK : all))
    .replace(NETRC, (all, before, v) => (isValue(v) ? before + MARK : all))
    .replace(SQL, (all, before, v) => (isValue(v) ? before + MARK : all))
    .replace(COLON, (all, before, v) => (hasDigit(v) && isValue(v) && !WORDS.test(v) ? before + MARK : all))
    .replace(ALONE, (all, before, v) =>
      isValue(v) && (!/[;,]$/.test(v) || (v.endsWith(',') && hasDigit(v))) ? before + MARK : all,
    );
  if (/\bcurl\b/.test(out)) out = out.replace(CURL_USER, (all, before, v) => (isValue(v) ? before + MARK : all));
  return out;
}

/** What CI, `docker compose` and a diff put before the text of a line. */
const PREFIX =
  /^(?:(?:[^\t]{0,200}\t[^\t]{0,200}\t)?\uFEFF?\d{4}-\d\d-\d\dT[\d:.]{5,20}Z ?)?(?:[\w.-]{1,60} {0,20}\| )?(?:\+|-(?=\S| {2}))?/;
const START = `^(\\s*(?:-\\s+)?)(?:export\\s+)?["']?[\\w.-]{0,40}?${KEY}s?["']?\\s{0,3}(?::|=>?)`;
/** The name alone: its value is in the next line, or in a YAML block. */
const OPENS = new RegExp(`${START}(?:\\s{0,40}([|>][-+\\d]{0,2}|\\\\|\\[))?$`, 'i');
/** A quote that does not close in its line. */
const QUOTE_OPENS = new RegExp(`${START}\\s{0,3}("""|'''|"|')(.*)$`, 'i');
const FLAG_OPENS =
  /(?<![\w-])--?[\w-]{0,30}(?:password|passwd|pwd|passphrase|secret|token|api-?key)\s{1,40}\\$|(?:password|passwd|passphrase|secret|token)\s{0,3}:\s{0,40}\\$|authorization["']?\s{0,3}:\s{0,40}(?:bearer|basic)?$/i;
const TAG_OPENS = new RegExp(`<[\\w.:-]{0,40}?${KEY}>$`, 'i');
const ITEM = /^(\s*(?:-\s+["']?|["']))([^\s"']{6,})(["']?\s{0,9},?)$/;
/** No key has a value of more lines. */
const BLOCK_LINES = 200;
/** After an open quote or in a list: what comes may be the output of the program. */
const LOOSE_LINES = 20;
/** Error codes, names of exceptions, versions and places: all of them have to be seen. */
const DIAGNOSTIC = /^[A-Z]+\d{0,5}$|^(?:[A-Z][a-z]+){2,}$|(?:Error|Exception|Failure)$|^v?\d+(?:\.\d+)+$|:\d+:?$/;

/** A lone word may be the next message of the program, so it has to look like a value. */
const isLoneValue = (v: string) =>
  isValue(v) &&
  !WORDS.test(v) &&
  !DIAGNOSTIC.test(v) &&
  !/^[A-Za-z_][\w.-]*(?:=(?!=*$)|:)/.test(v) &&
  // The name of a variable without a value, or an error code.
  !/^(?:[A-Z][A-Z0-9_]*=|[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)$/.test(v) &&
  (hasDigit(v) || (v.length >= 12 && !/[-_./:]/.test(v)));

/**
 * A value that comes in the lines after its name: a YAML block or list, a folded JSON, a quoted text or a command in
 * several lines. A line that does not look like a part of the value ends it, so that a stray quote hides no diagnostics.
 */
export function redactNextLines(): (line: string) => string {
  let indent = -1;
  let left = 0;
  let mode: 'none' | 'block' | 'next' | 'list' | 'quote' = 'none';
  let quote = '';
  const inside = (line: string): string | undefined => {
    if (mode === 'none' || left-- <= 0) return undefined;
    if (!line.trim()) return line;
    const width = line.length - line.trimStart().length;
    if (mode === 'block') return width > indent ? line.slice(0, width) + MARK : undefined;
    if (mode === 'quote') {
      const end = line.indexOf(quote);
      const text = (end < 0 ? line : line.slice(0, end)).trim();
      const closes = end >= 0 && /^[\s,;]*$/.test(line.slice(end + quote.length));
      if (/\s/.test(text) || !(text === '' ? end >= 0 : closes ? isValue(text) : isLoneValue(text))) return undefined;
      if (end >= 0) mode = 'none';
      return (text ? line.slice(0, width) + MARK : '') + (end < 0 ? '' : line.slice(end));
    }
    const item = ITEM.exec(line.trimEnd());
    if (item && (mode === 'list' || (width >= indent && /^\s*-/.test(line)))) {
      if (mode !== 'list') left = LOOSE_LINES;
      mode = 'list';
      return isLoneValue(item[2] as string) ? `${item[1]}${MARK}${item[3]}` : line;
    }
    if (mode === 'list') return undefined;
    const m = /^(\s*["']?)([^\s"']{6,})(["']?[,\\]?\s{0,40}\\?)$/.exec(line.trimEnd());
    const v = m?.[2] ?? '';
    if (!m || /[:{[(]$/.test(v) || !(width > indent ? isValue(v) : isLoneValue(v))) return undefined;
    mode = 'none';
    return `${m[1]}${MARK}${m[3]}`;
  };
  return (whole) => {
    const before = PREFIX.exec(whole)?.[0] ?? '';
    const line = whole.slice(before.length);
    const hidden = inside(line);
    if (hidden !== undefined) return before + hidden;
    mode = 'none';
    left = BLOCK_LINES;
    const end = line.trimEnd();
    const opens = OPENS.exec(end);
    if (opens) {
      indent = (opens[1] as string).length;
      if (opens[2] === '[') left = LOOSE_LINES;
      mode = opens[2] === '[' ? 'list' : /^[|>]/.test(opens[2] ?? '') ? 'block' : 'next';
      return whole;
    }
    const quoted = QUOTE_OPENS.exec(line);
    if (quoted) {
      quote = quoted[2] as string;
      const text = quoted[3] as string;
      if (text.includes(quote) || /\s/.test(text.trim())) return whole;
      mode = 'quote';
      left = LOOSE_LINES;
      return text.trim() && isValue(text) ? whole.slice(0, whole.length - text.length) + MARK : whole;
    }
    if (FLAG_OPENS.test(end) || TAG_OPENS.test(end)) {
      indent = -1;
      mode = 'next';
    }
    return whole;
  };
}
