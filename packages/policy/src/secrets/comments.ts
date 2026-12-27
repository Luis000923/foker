import type { Finding } from '@foker/schemas';

/**
 * Secrets in the comments of configuration files: `# password: hunter2X`, `// PIN 4821`, `"_comment": "clave: …"`. The
 * rules of `scanText` look for the shape of known keys; what a person writes in a comment is recognized by the name that
 * comes before it. Prose about a secret (`# token: required`, `# the password of the database`) is not one, so a value
 * has to look like a value. A secret made of ordinary words in a sentence, or one without a name before it, is not seen.
 */

const LOCK = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|composer\.lock|[^/]*\.lock)$/i;
const CONFIG =
  /\.(ya?ml|json[5c]?|toml|ini|cfg|conf|cnf|config|properties|env)(?:\.(?:example|sample|template|dist|tpl))?$/i;
const TEMPLATE_FIRST = /(?:^|\/)\.?env(?:\.[\w-]+)*$/i;

/** The family of comments of a file, or null when it is not a configuration file. */
function family(file: string): 'hash' | 'ini' | 'slash' | 'json' | null {
  if (LOCK.test(file)) return null;
  const kind = CONFIG.exec(file)?.[1]?.toLowerCase() ?? (TEMPLATE_FIRST.test(file) ? 'env' : null);
  if (!kind) return null;
  if (/^json/.test(kind)) return 'json';
  if (/^(?:ini|cfg|cnf)$/.test(kind)) return 'ini';
  return /^(?:conf|config)$/.test(kind) ? 'slash' : 'hash';
}

const MARKS = { hash: ['#'], ini: ['#', ';'], slash: ['#', ';', '//', '/*'], json: ['//', '/*'] };

/** The comment of one line, without its mark. A mark counts at the start or after a space, outside quotes. */
function commentOf(line: string, kind: keyof typeof MARKS): string | null {
  if (kind === 'json') {
    const key = /^\s*"(?:_*comments?|\/\/|#|\$comment|_?notes?)"\s*:\s*(.*)$/i.exec(line);
    if (key) return (key[1] as string).replace(/^"|",?\s*$/g, '').replaceAll('\\"', '"');
  }
  const start = line.trimStart();
  // The middle of a block comment.
  if ((kind === 'json' || kind === 'slash') && /^\*(?!\w)/.test(start)) return start.slice(1);
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = '';
      continue;
    }
    const mark =
      i === 0 || /\s/.test(line[i - 1] as string) ? MARKS[kind].find((m) => line.startsWith(m, i)) : undefined;
    if (mark) return line.slice(i + mark.length).replace(/^[#;/*]+/, '');
    // An apostrophe inside a word opens nothing.
    if (c === '"' || (c === "'" && !/\w/.test(line[i - 1] ?? ''))) quote = c;
  }
  return null;
}

const SECRET_WORD =
  /(?:pass(?:word|wd|phrase|code)?|pwd|secret|token|credentials?|clave|contrase[nñ]a|(?:api|access|private|secret)[ _-]?key)$/i;
const PIN_WORD = /(?:^|[^a-z])(?:pin|pw|otp)$/i;
const PASSWORD_WORD = /(?:pass(?:word|wd|phrase|code)?|pwd|clave|contrase[nñ]a|(?:^|[^a-z])(?:pin|pw|otp))$/i;
const PLACEHOLDER =
  /^(?:<.*>?|\$.*|%.*%?|\{\{.*|\[.*|x{3,}|\*{3,}|\.{2,}|_{2,}|(?:change|your|replace|insert|put|example|dummy|sample|fake|placeholder|foo|bar|todo|tbd|redacted)[\w-]*)$/i;
/** Credentials that every installation has are no secret, and these words say what goes there. */
const PUBLIC =
  /^(?:root|admin|administrator|postgres|mysql|mariadb|guest|user|username|test|testing|demo|default|local|secret|password|passwd|token|string|text|number|integer|boolean|bool|required|optional|requerid[oa]|opcional|none|null|nil|empty|vac[ií][oa]|true|false|yes|no|hash|hashed|plain|encrypted|bearer|basic|base64|bcrypt|argon2(?:id?)?|scrypt|unused|disabled|enabled|deprecated|generated|hidden|unset|missing|here|see|the|this|same|only|not?|and|or|for|de|del|la|el|para)$/i;
/** `sha256`, `utf8`, `30min`, `v2`, `32-byte`, `s3`, `127.0.0.1`: letters and digits that name something public. */
const TECHNICAL =
  /^(?:(?:sha|md|utf|base|oauth|aes|rsa|hmac|hs|rs|es|ps|ed|pbkdf|ipv|http|tls|ssl|v|s|x|p|ec|id|web|node|php|python|java)[-_]?\d+(?:[-_.]\w{1,8})?|utf8mb\d\w*|log4j2?|k8s|i18n|l10n|\d+[-_.]?[a-z]{1,6}|v?\d+(?:\.\d+)+(?:-\w{1,12})?)$/i;
const publicWord = (word: string) => PLACEHOLDER.test(word) || PUBLIC.test(word) || TECHNICAL.test(word);

/** Whether a word that comes after the name of a secret looks like the secret. */
function valueLike(word: string, name: string, how: { quoted: boolean; told: boolean; alone: boolean }): boolean {
  if (word.length < 4 || publicWord(word)) return false;
  // `HS256/RS256`
  if (/[/|,]/.test(word) && word.split(/[/|,]/).every(publicWord)) return false;
  // `pin` and `pass` are verbs and nouns of other things: `pin v4`, `Max pass 1000`.
  if (
    !how.told &&
    (/^(?:pin|pw|otp)$/i.test(name)
      ? !/^[A-Z]+$/.test(name) || !/^\d{4,8}$/.test(word)
      : /^pass$/i.test(name) && /^\d+$/.test(word))
  )
    return false;
  // A place where it is kept: a path, an address, the name of a variable or of a file.
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|\.{0,2}\/|~|@)/i.test(word) || /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(word))
    return false;
  if (/^[\w./-]+\.(?:[a-z]{2,5}|[a-z]+\d?)$/.test(word) && !/\d/.test(word)) return false;
  if (/^\d+$/.test(word)) return PASSWORD_WORD.test(name);
  if (/\p{L}/u.test(word) && /\p{N}/u.test(word)) return true;
  if (/[\p{L}\p{N}][@$%^&*!~+#]+[\p{L}\p{N}]?/u.test(word)) return true;
  // An ordinary word is one when it is written as one: quoted, or as the only value of a setting that is off.
  return how.told && PASSWORD_WORD.test(name) && /^[\p{L}\p{N}_-]+$/u.test(word) && (how.quoted || how.alone);
}

/** `scheme://user:password@host` with a password that is not an example. */
function credentialsInUrl(text: string): boolean {
  for (const m of text.matchAll(/:\/\/[^\s:/@]{1,64}:([^\s/@]{1,128})@/g))
    if (!PLACEHOLDER.test(m[1] as string) && !PUBLIC.test(m[1] as string)) return true;
  return false;
}

/** Whether a comment of a configuration file gives a secret away. It never says which one. */
export function commentTellsSecret(comment: string): boolean {
  if (comment.length > 2000) return false; // not written by hand; the rules of known keys still apply
  if (credentialsInUrl(comment)) return true;
  // Words, and the separators of an assignment as words of their own.
  const words = comment
    .replace(/(^|[^:/]):(?=[^/:]|$)|=+>?|->/g, (m, before = '') => `${before} ${m.includes('>') ? '=' : m.slice(-1)} `)
    .split(/\s+/)
    .filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const name = (words[i] as string).replace(/^["'`(]+|["'`)]+$/g, '');
    const pair = i > 0 ? `${words[i - 1]} ${name}` : name;
    if (!SECRET_WORD.test(name) && !SECRET_WORD.test(pair) && !PIN_WORD.test(name)) continue;
    const next = words[i + 1];
    if (next === undefined) continue;
    const told = /^[:=]$/.test(next) || /^(?:is|was|es|era)$/i.test(next);
    const raw = told ? words[i + 2] : next;
    if (raw === undefined) continue;
    const word = raw.replace(/^["'`(]+|["'`),;.]+$/g, '');
    const how = { quoted: /^["'`]/.test(raw), told, alone: /^[:=]$/.test(next) && i === 0 && words.length === 3 };
    if (valueLike(word, name, how)) return true;
  }
  return false;
}

/** Comments of a configuration file that may give a secret away. The finding has the line and never the content. */
export function scanConfigComments(text: string, file: string): Finding[] {
  const kind = family(file);
  if (!kind) return [];
  const found: Finding[] = [];
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    const comment = line.length > 4000 ? null : commentOf(line, kind);
    if (comment === null || !commentTellsSecret(comment)) continue;
    found.push({
      rule: 'secret/config-comment',
      file,
      line: i + 1,
      col: 1,
      severity: 'warning',
      message: 'Posible secreto en un comentario (config-comment): bórralo o escribe un marcador como <valor>.',
    });
  }
  return found;
}
