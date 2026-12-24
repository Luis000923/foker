import { SYNTAX_CHECKERS, type SyntaxChecker } from '@foker/engine';

/**
 * What Foker can do with each language. A capability is declared only when code of this repository provides it:
 * recognising an extension is not support.
 */
export type SymbolDepth = 'grammar' | 'outline' | 'references' | 'text' | 'none';

export interface LanguageAdapter {
  id: string;
  name: string;
  extensions: readonly string[];
  /** Depth of the project map (ADR-064). */
  symbols: SymbolDepth;
  /** How its syntax is checked without running it: with the parser of the map, or with its own interpreter. */
  syntax?: 'map' | SyntaxChecker;
  /** Programming language of an application, as opposed to its pages, styles, data and scripts. */
  programming: boolean;
}

/** Languages whose files the map parses with a complete grammar, and reports when it cannot. */
const PARSED_BY_MAP = new Set(['typescript', 'javascript', 'rust']);

function syntaxOf(id: string): Pick<LanguageAdapter, 'syntax'> {
  const checker = SYNTAX_CHECKERS.find((c) => c.language === id);
  return PARSED_BY_MAP.has(id) ? { syntax: 'map' } : checker ? { syntax: checker } : {};
}

const adapter = (
  id: string,
  name: string,
  extensions: string,
  symbols: SymbolDepth,
  programming = true,
): LanguageAdapter => ({
  id,
  name,
  extensions: extensions.split(' '),
  symbols,
  programming,
  ...syntaxOf(id),
});

export const LANGUAGE_ADAPTERS: readonly LanguageAdapter[] = [
  adapter('typescript', 'TypeScript', '.ts .tsx .mts .cts', 'grammar'),
  adapter('javascript', 'JavaScript', '.js .jsx .mjs .cjs', 'grammar'),
  adapter('php', 'PHP', '.php .phtml .inc .php3 .php4 .php5', 'grammar'),
  adapter('python', 'Python', '.py .pyw', 'grammar'),
  adapter('rust', 'Rust', '.rs', 'grammar'),
  adapter('vue', 'Vue', '.vue', 'grammar'),
  adapter('svelte', 'Svelte', '.svelte', 'grammar'),
  adapter('astro', 'Astro', '.astro', 'grammar'),
  adapter('java', 'Java', '.java', 'outline'),
  adapter('kotlin', 'Kotlin', '.kt .kts', 'outline'),
  adapter('csharp', 'C#', '.cs', 'outline'),
  adapter('go', 'Go', '.go', 'outline'),
  adapter('ruby', 'Ruby', '.rb .rake', 'outline'),
  adapter('dart', 'Dart', '.dart', 'outline'),
  adapter('swift', 'Swift', '.swift', 'outline'),
  adapter('c', 'C', '.c .h', 'outline'),
  adapter('cpp', 'C++', '.cc .cpp .cxx .hpp .hh .hxx', 'outline'),
  adapter('shell', 'Shell', '.sh .bash .zsh', 'outline', false),
  adapter('powershell', 'PowerShell', '.ps1 .psm1', 'outline', false),
  adapter('sql', 'SQL', '.sql', 'outline', false),
  adapter(
    'html',
    'HTML',
    '.html .htm .xhtml .twig .hbs .ejs .njk .tpl .cshtml .razor .jsp .asp .aspx .erb .jinja .jinja2 .j2',
    'references',
    false,
  ),
  adapter('css', 'CSS', '.css .scss .sass .less', 'references', false),
  // Named so that a person recognises their project; the map reads them as text.
  adapter('cobol', 'COBOL', '.cbl .cob .cpy', 'text'),
  adapter('perl', 'Perl', '.pl .pm', 'text'),
  adapter('visual-basic', 'Visual Basic', '.vb .vbs .bas .frm', 'text'),
  adapter('delphi', 'Delphi / Pascal', '.pas .dpr .dfm', 'text'),
  adapter('elixir', 'Elixir', '.ex .exs', 'text'),
  adapter('scala', 'Scala', '.scala', 'text'),
  adapter('lua', 'Lua', '.lua', 'text'),
  adapter('r', 'R', '.r', 'text'),
  adapter('haskell', 'Haskell', '.hs', 'text'),
  adapter('groovy', 'Groovy', '.groovy .gradle', 'text', false),
  adapter('coldfusion', 'ColdFusion', '.cfm .cfc', 'text'),
];

const BY_EXTENSION = new Map(LANGUAGE_ADAPTERS.flatMap((a) => a.extensions.map((e) => [e, a] as const)));

/** Extensions that are never source code: they do not count as an unknown language. */
const NOT_CODE =
  /^\.(md|markdown|txt|rst|json|jsonc|ya?ml|toml|xml|ini|cfg|conf|lock|log|csv|tsv|map|svg|png|jpe?g|gif|webp|avif|ico|bmp|pdf|docx?|xlsx?|pptx?|odt|zip|gz|tar|7z|rar|mp[34]|webm|ogg|wav|woff2?|ttf|eot|otf|exe|dll|so|dylib|node|wasm|bin|dat|db|sqlite3?|properties|editorconfig|gitignore|gitattributes|gitkeep|htaccess|example|sample|dist|bak|old|orig|pot?|mo|snap|sum|mod|csproj|sln|vbproj|resx|plist|pbxproj|storyboard|xib|iml|tla|proto|graphql|prisma|webmanifest|url|lnk|psd|ai|eps|typed|bat|cmd|sketch|fig)$/;

export function languageOf(path: string): LanguageAdapter | undefined {
  const lower = path.toLowerCase();
  if (lower.endsWith('.blade.php')) return BY_EXTENSION.get('.html');
  const dot = lower.lastIndexOf('.');
  return dot > lower.lastIndexOf('/') ? BY_EXTENSION.get(lower.slice(dot)) : undefined;
}

/** Extension of a file that may be source code in a language without an adapter. */
export function unknownExtension(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return undefined;
  const extension = name.slice(dot);
  return BY_EXTENSION.has(extension) || NOT_CODE.test(extension) || extension.length > 8 ? undefined : extension;
}
