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
    .replace(NETRC, (all, before, v) => (isValue(v) ? before + MARK : all))
    .replace(SQL, (all, before, v) => (isValue(v) ? before + MARK : all))
    .replace(COLON, (all, before, v) => (hasDigit(v) && isValue(v) && !WORDS.test(v) ? before + MARK : all))
    .replace(ALONE, (all, before, v) =>
      isValue(v) && (!/[;,]$/.test(v) || (v.endsWith(',') && hasDigit(v))) ? before + MARK : all,
    );
  if (/\bcurl\b/.test(out)) out = out.replace(CURL_USER, (all, before, v) => (isValue(v) ? before + MARK : all));
  return out;
}

const OPENS = new RegExp(
  `^(\\s*)(?:-\\s+)?["']?[\\w.-]{0,40}?${KEY}["']?\\s{0,3}:(?:\\s*([|>][-+\\d]{0,2}))?\\s*$`,
  'i',
);
const FLAG_OPENS =
  /(?<![\w-])--?[\w-]{0,30}(?:password|passwd|pwd|passphrase|secret|token|api-?key)\s+\\$|(?:password|passwd|passphrase|secret|token)\s{0,3}:\s*\\$|authorization["']?\s{0,3}:\s*(?:(?:bearer|basic)\s*)?$/i;
/** No key has a value of more lines. */
const BLOCK_LINES = 200;

/** A value that comes in the lines after its name: a YAML block, a folded JSON or a command in several lines. */
export function redactNextLines(): (line: string) => string {
  let indent = -1;
  let block = 0;
  let next = false;
  return (line) => {
    const width = line.length - line.trimStart().length;
    if (block > 0 && line.trim()) {
      if (width > indent) {
        block--;
        return line.slice(0, width) + MARK;
      }
      block = 0;
    }
    let out = line;
    if (next && line.trim()) {
      next = false;
      const m = /^(\s*["']?)([^\s"']{6,})(["']?[,\\]?\s*\\?)$/.exec(line);
      if (m && width > indent && isValue(m[2] as string) && !/[:{[(]$/.test(m[2] as string))
        out = `${m[1]}${MARK}${m[3]}`;
    }
    const opens = OPENS.exec(line);
    if (opens) {
      indent = (opens[1] as string).length;
      if (opens[2]) block = BLOCK_LINES;
      else next = true;
    } else if (FLAG_OPENS.test(line)) {
      indent = -1;
      next = true;
    }
    return out;
  };
}
