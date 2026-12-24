//! Outline of languages without a grammar in Foker: declarations and imports found by pattern.
//!
//! Comments and strings are blanked first and block depth is tracked, so a declaration inside a comment or a
//! string is not reported. It is an approximation: macros, multi-line headers and unusual styles are missed, and
//! nothing here validates syntax. `docs/compatibility.md` lists these languages as L2 heuristic.

use std::collections::{BTreeMap, HashMap};

use regex::Regex;

use crate::discover::Language;
use crate::parse::{
    Exported, Import, ImportKind, MAX_SIGNATURE_CHARS, Position, Range, Symbol, SymbolKind,
    collapse, truncate,
};
use crate::web::pattern;

pattern!(
    TYPE_DECL,
    r"(?m)^[ \t]*(?:@\w+(?:\([^)\n]*\))?[ \t]*)*(?:(?:public|private|protected|internal|abstract|final|sealed|static|partial|open|data|inner|export|default|readonly|fileprivate|indirect|value|unsafe|inline|annotation|base|mixin|companion)[ \t]+)*(class|interface|enum|struct|record|object|protocol|extension|actor|trait|namespace|union|mixin)(?:[ \t]+(?:class|struct))?[ \t]+([A-Za-z_][\w.:]*)"
);
pattern!(
    FN_KEYWORD,
    r"(?m)^[ \t]*(?:@\w+(?:\([^)\n]*\))?[ \t]*)*(?:(?:public|private|protected|internal|open|override|static|class|final|suspend|inline|mutating|operator|infix|tailrec|abstract|fileprivate|async|local)[ \t]+)*(?:func|fun|function|def|sub|proc)[ \t]+(?:<[^>\n]*>[ \t]*)?(?:\(([^)\n]*)\)[ \t]*)?(?:[A-Za-z_]\w*\.)?([A-Za-z_][\w]*[?!=]?)"
);
pattern!(
    C_FUNCTION,
    r"(?m)^[ \t]*(?:\[[^\]\n]*\][ \t]*)?(?:@\w+(?:\([^)\n]*\))?[ \t]*)*((?:[A-Za-z_][\w:<>,\[\]?*&. \t]*?[ \t*&]+)?)(~?[A-Za-z_][\w:~]*)[ \t]*\(([^;{}]*)\)[ \t\n]*(?:(?:const|noexcept|override|final|async|throws[ \t]+[\w., \t]+|where[^{;]+|:[^{;]+)[ \t\n]*)*(\{|=>|;)"
);
pattern!(
    SHELL_FUNCTION,
    r"(?m)^[ \t]*(?:function[ \t]+)?([A-Za-z_][\w:-]*)[ \t]*\(\)"
);
pattern!(
    SHELL_KEYWORD,
    r"(?mi)^[ \t]*function[ \t]+([A-Za-z_][\w:-]*)"
);
pattern!(RUBY_TYPE, r"(?m)^[ \t]*(class|module)[ \t]+([A-Z][\w:]*)");
pattern!(
    GO_TYPE,
    r"(?m)^type[ \t]+([A-Za-z_]\w*)(?:\[[^\]\n]*\])?[ \t]+(struct|interface|\S+)"
);
pattern!(
    SQL_OBJECT,
    r#"(?im)^[ \t]*create[ \t]+(?:or[ \t]+replace[ \t]+)?(?:definer[ \t]*=[ \t]*\S+[ \t]+)?(?:temporary[ \t]+|unique[ \t]+|materialized[ \t]+)*(table|view|procedure|function|trigger)[ \t]+(?:if[ \t]+not[ \t]+exists[ \t]+)?([\w`"\[\].]+)"#
);
pattern!(
    IMPORT_DOTTED,
    r"(?m)^[ \t]*import[ \t]+(?:static[ \t]+)?([A-Za-z_][\w.]*)"
);
pattern!(
    IMPORT_QUOTED,
    r#"(?m)^[ \t]*(?:import|export|part)[ \t]+(?:\w+[ \t]+)?["']([^"'\n]+)["']"#
);
pattern!(GO_IMPORT_BLOCK, r"(?ms)^import[ \t]*\((.*?)^\)");
pattern!(QUOTED, r#""([^"\n]+)""#);
pattern!(C_INCLUDE, r#"(?m)^[ \t]*#[ \t]*include[ \t]+"([^"\n]+)""#);
pattern!(
    RUBY_REQUIRE,
    r#"(?m)^[ \t]*(require_relative|require)[ \t(]+["']([^"'\n]+)["']"#
);
pattern!(
    SHELL_SOURCE,
    r#"(?m)^[ \t]*(?:source|\.)[ \t]+["']?([\w./-]+)["']?"#
);
pattern!(
    REWRITE,
    r"(?mi)^[ \t]*RewriteRule[ \t]+\S+[ \t]+/?([\w./-]+\.\w+)"
);

/// Words followed by `(` that are not functions.
const NOT_FUNCTIONS: [&str; 24] = [
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "return",
    "else",
    "do",
    "using",
    "lock",
    "foreach",
    "new",
    "throw",
    "sizeof",
    "when",
    "synchronized",
    "fixed",
    "nameof",
    "typeof",
    "await",
    "super",
    "this",
    "base",
    "try",
];

struct Style {
    line: &'static [&'static str],
    block: Option<(&'static str, &'static str)>,
    quotes: &'static [u8],
}

fn style(language: Language) -> Style {
    match language {
        Language::Ruby | Language::Shell | Language::Config => Style {
            line: &["#"],
            block: None,
            quotes: b"\"'",
        },
        Language::PowerShell => Style {
            line: &["#"],
            block: Some(("<#", "#>")),
            quotes: b"\"'",
        },
        Language::Sql => Style {
            line: &["--", "#"],
            block: Some(("/*", "*/")),
            quotes: b"'",
        },
        Language::Go => Style {
            line: &["//"],
            block: Some(("/*", "*/")),
            quotes: b"\"`",
        },
        _ => Style {
            line: &["//"],
            block: Some(("/*", "*/")),
            quotes: b"\"",
        },
    }
}

/// Blanks comments and, if `strings`, the content of strings. Offsets and lines do not move.
fn blank(text: &str, style: &Style, strings: bool) -> String {
    let bytes = text.as_bytes();
    let mut out = bytes.to_vec();
    let wipe = |out: &mut Vec<u8>, from: usize, to: usize| {
        for byte in &mut out[from..to] {
            if *byte != b'\n' {
                *byte = b' ';
            }
        }
    };
    let mut at = 0;
    while at < bytes.len() {
        let rest = &bytes[at..];
        if let Some((open, close)) = style.block
            && rest.starts_with(open.as_bytes())
        {
            let end = text
                .get(at + open.len()..)
                .and_then(|t| t.find(close))
                .map_or(bytes.len(), |n| at + open.len() + n + close.len());
            wipe(&mut out, at, end);
            at = end;
        } else if style.line.iter().any(|mark| {
            rest.starts_with(mark.as_bytes())
                // `$#`, `${#x}` and `Foo#bar` are not comments.
                && (*mark != "#" || at == 0 || bytes[at - 1].is_ascii_whitespace())
        }) {
            let end = rest
                .iter()
                .position(|b| *b == b'\n')
                .map_or(bytes.len(), |n| at + n);
            wipe(&mut out, at, end);
            at = end;
        } else if style.quotes.contains(&bytes[at]) {
            let quote = bytes[at];
            let mut end = at + 1;
            while end < bytes.len() && bytes[end] != quote {
                // An unbalanced quote must not hide the rest of the file.
                if bytes[end] == b'\n' && quote != b'`' {
                    break;
                }
                end += if bytes[end] == b'\\' { 2 } else { 1 };
            }
            let end = end.min(bytes.len());
            if strings {
                wipe(&mut out, at + 1, end);
            }
            at = end + 1;
        } else {
            at += 1;
        }
    }
    // Only whole ASCII bytes or whole ranges were replaced; a range can still cut a character.
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

struct Lines(Vec<usize>);

impl Lines {
    fn new(text: &str) -> Self {
        let mut starts = vec![0];
        starts.extend(
            text.bytes()
                .enumerate()
                .filter(|(_, b)| *b == b'\n')
                .map(|(i, _)| i + 1),
        );
        Lines(starts)
    }

    fn position(&self, at: usize) -> Position {
        let line = self.0.partition_point(|s| *s <= at).saturating_sub(1);
        Position {
            line: u32::try_from(line).unwrap_or(u32::MAX),
            col: u32::try_from(at - self.0[line]).unwrap_or(u32::MAX),
        }
    }
}

struct Found {
    start: usize,
    end: usize,
    name: String,
    kind: SymbolKind,
    signature: String,
    public: bool,
    container: bool,
}

/// End of the block that opens at or after `from`: matching brace, or the end of the line.
fn block_end(text: &str, from: usize) -> usize {
    let bytes = text.as_bytes();
    let line_end = |at: usize| {
        bytes[at.min(bytes.len())..]
            .iter()
            .position(|b| *b == b'\n')
            .map_or(bytes.len(), |n| at + n)
    };
    let mut at = from;
    let mut parens = 0usize;
    while at < bytes.len() && !matches!(bytes[at], b'{' | b';') {
        match bytes[at] {
            b'(' => parens += 1,
            b')' => parens = parens.saturating_sub(1),
            // `data class Note(val id: Int)` has no body: the next brace belongs to something else.
            b'\n' if parens == 0 => {
                let next = text.get(at..).unwrap_or("").trim_start();
                let goes_on = [
                    "{",
                    ":",
                    ",",
                    "extends",
                    "implements",
                    "where",
                    "throws",
                    "with",
                ]
                .iter()
                .any(|word| next.starts_with(word));
                if !goes_on {
                    return at;
                }
            }
            _ => {}
        }
        at += 1;
    }
    if at >= bytes.len() || bytes[at] == b';' {
        return line_end(from);
    }
    let mut depth = 0usize;
    while at < bytes.len() {
        match bytes[at] {
            b'{' => depth += 1,
            b'}' => {
                depth = depth.saturating_sub(1);
                if depth == 0 {
                    return at + 1;
                }
            }
            _ => {}
        }
        at += 1;
    }
    bytes.len()
}

/// End of a Ruby or Shell block: the first later line that closes at the same indentation.
fn indented_end(text: &str, start: usize, closers: &[&str]) -> usize {
    let line_start = text[..start].rfind('\n').map_or(0, |n| n + 1);
    let first = text[line_start..].lines().next().unwrap_or("");
    let indent = first.len() - first.trim_start().len();
    let mut at = line_start + first.len();
    for line in text[at..].split_inclusive('\n').skip(1) {
        at += line.len();
        let trimmed = line.trim_start();
        if line.len() - trimmed.len() == indent
            && closers.iter().any(|c| trimmed.trim_end().starts_with(c))
        {
            return (at + 1).min(text.len());
        }
    }
    text.len()
}

fn signature(source: &str, start: usize, end: usize) -> String {
    let raw = source.get(start..end).unwrap_or("");
    truncate(
        collapse(raw)
            .trim_end_matches([' ', '{', ';', ':'])
            .trim_end_matches("=>")
            .trim_end()
            .to_owned(),
        MAX_SIGNATURE_CHARS,
    )
}

fn type_kind(word: &str) -> SymbolKind {
    match word.to_ascii_lowercase().as_str() {
        "interface" | "protocol" => SymbolKind::Interface,
        "enum" => SymbolKind::Enum,
        "struct" | "union" | "record" => SymbolKind::Struct,
        "trait" | "mixin" => SymbolKind::Trait,
        "namespace" | "module" => SymbolKind::Namespace,
        _ => SymbolKind::Class,
    }
}

fn leading(text: &str, start: usize) -> usize {
    start + text[start..].len() - text[start..].trim_start().len()
}

fn is_private(header: &str) -> bool {
    header
        .split_whitespace()
        .any(|w| matches!(w, "private" | "fileprivate"))
}

fn declarations(language: Language, source: &str, code: &str) -> Vec<Found> {
    let mut out = Vec::new();
    let mut push = |start: usize,
                    header_end: usize,
                    end: usize,
                    name: &str,
                    kind: SymbolKind,
                    container: bool| {
        let start = leading(code, start);
        let signature = signature(source, start, header_end);
        let public = !is_private(&signature);
        out.push(Found {
            start,
            end: end.max(header_end),
            name: name.replace("::", "."),
            kind,
            signature,
            public,
            container,
        });
    };
    let header_end = |from: usize| {
        code[from..]
            .find(['{', '\n'])
            .map_or(code.len(), |n| from + n)
    };
    match language {
        Language::Sql => {
            for c in SQL_OBJECT.captures_iter(code) {
                let (Some(all), Some(what), Some(name)) = (c.get(0), c.get(1), c.get(2)) else {
                    continue;
                };
                let end = code[all.end()..]
                    .find(';')
                    .map_or(code.len(), |n| all.end() + n + 1);
                let name = name.as_str().replace(['`', '"', '[', ']'], "");
                let kind = match what.as_str().to_ascii_lowercase().as_str() {
                    "table" | "view" => SymbolKind::Struct,
                    _ => SymbolKind::Function,
                };
                push(all.start(), end, end, &name, kind, false);
            }
        }
        Language::Shell | Language::PowerShell => {
            let mut seen = std::collections::BTreeSet::new();
            for pattern in [&*SHELL_FUNCTION, &*SHELL_KEYWORD] {
                for c in pattern.captures_iter(code) {
                    let (Some(all), Some(name)) = (c.get(0), c.get(1)) else {
                        continue;
                    };
                    let start = leading(code, all.start());
                    if seen.insert(start) {
                        let end = block_end(code, all.end());
                        push(
                            start,
                            header_end(all.end()),
                            end,
                            name.as_str(),
                            SymbolKind::Function,
                            false,
                        );
                    }
                }
            }
        }
        Language::Ruby => {
            for c in RUBY_TYPE.captures_iter(code) {
                if let (Some(all), Some(word), Some(name)) = (c.get(0), c.get(1), c.get(2)) {
                    push(
                        all.start(),
                        header_end(all.end()),
                        indented_end(code, leading(code, all.start()), &["end"]),
                        name.as_str(),
                        type_kind(word.as_str()),
                        true,
                    );
                }
            }
            for c in FN_KEYWORD.captures_iter(code) {
                if let (Some(all), Some(name)) = (c.get(0), c.get(2)) {
                    push(
                        all.start(),
                        header_end(all.end()),
                        indented_end(code, leading(code, all.start()), &["end"]),
                        name.as_str(),
                        SymbolKind::Function,
                        false,
                    );
                }
            }
        }
        _ => {
            if language == Language::Go {
                for c in GO_TYPE.captures_iter(code) {
                    if let (Some(all), Some(name), Some(what)) = (c.get(0), c.get(1), c.get(2)) {
                        let kind = match what.as_str() {
                            "struct" => SymbolKind::Struct,
                            "interface" => SymbolKind::Interface,
                            _ => SymbolKind::TypeAlias,
                        };
                        let end = if kind == SymbolKind::TypeAlias {
                            header_end(all.end())
                        } else {
                            block_end(code, all.start())
                        };
                        push(
                            all.start(),
                            header_end(all.end()),
                            end,
                            name.as_str(),
                            kind,
                            false,
                        );
                    }
                }
            } else {
                for c in TYPE_DECL.captures_iter(code) {
                    if let (Some(all), Some(word), Some(name)) = (c.get(0), c.get(1), c.get(2)) {
                        let end = block_end(code, all.end());
                        push(
                            all.start(),
                            header_end(all.end()),
                            end,
                            name.as_str(),
                            type_kind(word.as_str()),
                            true,
                        );
                    }
                }
            }
            if matches!(
                language,
                Language::Go | Language::Kotlin | Language::Swift | Language::Text
            ) {
                for c in FN_KEYWORD.captures_iter(code) {
                    if let (Some(all), Some(name)) = (c.get(0), c.get(2)) {
                        // A Go receiver, `func (c *Cart) Add`, names its type.
                        let receiver = c.get(1).and_then(|r| {
                            r.as_str()
                                .rsplit([' ', '*'])
                                .next()
                                .map(|t| t.split('[').next().unwrap_or(t).to_owned())
                        });
                        let name = match receiver.filter(|r| !r.is_empty()) {
                            Some(r) if language == Language::Go => {
                                format!("{r}.{}", name.as_str())
                            }
                            _ => name.as_str().to_owned(),
                        };
                        push(
                            all.start(),
                            header_end(all.end()),
                            block_end(code, all.end()),
                            &name,
                            SymbolKind::Function,
                            false,
                        );
                    }
                }
            } else {
                for c in C_FUNCTION.captures_iter(code) {
                    let (Some(all), Some(before), Some(name), Some(close)) =
                        (c.get(0), c.get(1), c.get(2), c.get(4))
                    else {
                        continue;
                    };
                    let last = before.as_str().split_whitespace().last().unwrap_or("");
                    let plain = NOT_FUNCTIONS.contains(&name.as_str())
                        || NOT_FUNCTIONS.contains(&last)
                        || before.as_str().contains('=');
                    // `f(x);` is a call; `int f(x);` is a prototype, also inside an interface.
                    if plain || (close.as_str() != "{" && before.as_str().trim().is_empty()) {
                        continue;
                    }
                    let end = match close.as_str() {
                        "{" => block_end(code, close.start()),
                        _ => header_end(close.start()),
                    };
                    push(
                        all.start(),
                        close.start(),
                        end,
                        name.as_str(),
                        SymbolKind::Function,
                        false,
                    );
                }
            }
        }
    }
    out.sort_by(|a, b| {
        (a.start, std::cmp::Reverse(a.end)).cmp(&(b.start, std::cmp::Reverse(b.end)))
    });
    out.dedup_by(|a, b| a.start == b.start);
    out
}

fn grab(
    text: &str,
    pattern: &Regex,
    group: usize,
    prefix: &str,
    out: &mut BTreeMap<String, usize>,
) {
    for c in pattern.captures_iter(text) {
        if let Some(m) = c.get(group) {
            out.entry(format!("{prefix}{}", m.as_str()))
                .or_insert(m.start());
        }
    }
}

fn references(language: Language, text: &str) -> BTreeMap<String, usize> {
    let mut out = BTreeMap::new();
    match language {
        Language::Java | Language::Kotlin => grab(text, &IMPORT_DOTTED, 1, "java:", &mut out),
        Language::Go => {
            for block in GO_IMPORT_BLOCK.captures_iter(text).filter_map(|c| c.get(1)) {
                for m in QUOTED
                    .captures_iter(block.as_str())
                    .filter_map(|c| c.get(1))
                {
                    out.insert(format!("go:{}", m.as_str()), block.start() + m.start());
                }
            }
            grab(text, &IMPORT_QUOTED, 1, "go:", &mut out);
        }
        Language::Dart => grab(text, &IMPORT_QUOTED, 1, "dart:", &mut out),
        Language::C | Language::Cpp => grab(text, &C_INCLUDE, 1, "url:", &mut out),
        Language::Shell => grab(text, &SHELL_SOURCE, 1, "url:", &mut out),
        Language::Config => grab(text, &REWRITE, 1, "url:", &mut out),
        Language::Ruby => {
            for c in RUBY_REQUIRE.captures_iter(text) {
                if let (Some(form), Some(path)) = (c.get(1), c.get(2)) {
                    let prefix = if form.as_str() == "require_relative" {
                        "rb:./"
                    } else {
                        "rb:"
                    };
                    out.insert(format!("{prefix}{}", path.as_str()), path.start());
                }
            }
        }
        _ => {}
    }
    out
}

/// Symbols and references of a file in a language without grammar.
pub(crate) fn extract(language: Language, text: &str) -> (Vec<Symbol>, Vec<Import>) {
    let style = style(language);
    let commented = blank(text, &style, false);
    let code = blank(text, &style, true);
    // Blanking keeps offsets only when it keeps the length.
    if code.len() != text.len() || commented.len() != text.len() {
        return (Vec::new(), Vec::new());
    }
    let lines = Lines::new(text);
    let mut names: HashMap<String, u32> = HashMap::new();
    let mut open: Vec<(usize, String)> = Vec::new();
    let mut symbols: Vec<Symbol> = Vec::new();
    for found in declarations(language, text, &code) {
        while open.last().is_some_and(|(end, _)| *end <= found.start) {
            open.pop();
        }
        let parent = open.last().map(|(_, q)| q.clone());
        let base = parent
            .as_ref()
            .map_or_else(|| found.name.clone(), |p| format!("{p}.{}", found.name));
        let count = names.entry(base.clone()).or_insert(0);
        *count += 1;
        let qualified = if *count == 1 {
            base
        } else {
            format!("{base}~{count}")
        };
        if found.container {
            open.push((found.end, qualified.clone()));
        }
        let kind = if parent.is_some() && found.kind == SymbolKind::Function {
            SymbolKind::Method
        } else {
            found.kind
        };
        symbols.push(Symbol {
            qualified,
            name: found.name,
            kind,
            tags: Vec::new(),
            heritage: Vec::new(),
            exported: if found.public {
                Exported::Named
            } else {
                Exported::None
            },
            signature: found.signature,
            doc: None,
            range: Range {
                start: lines.position(found.start),
                end: lines.position(found.end),
            },
            parent,
        });
    }
    let imports = references(language, &commented)
        .into_iter()
        .map(|(specifier, at)| Import {
            specifier,
            kind: ImportKind::Dynamic,
            type_only: false,
            bindings: Vec::new(),
            line: lines.position(at).line,
        })
        .collect();
    (symbols, imports)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(language: Language, text: &str) -> Vec<String> {
        extract(language, text)
            .0
            .into_iter()
            .map(|s| format!("{} {}", s.kind.as_str(), s.qualified))
            .collect()
    }

    #[test]
    fn java_classes_and_methods() {
        let text = "package a.b;\nimport a.c.Money;\n/** class Fake {} */\n@Service\npublic class Cart {\n  private final int n = 1;\n  public Money total(int id) throws IOException {\n    if (id > 0) { return calc(id); }\n    return new Money(\"class X {\");\n  }\n  private void hide() {}\n}\ninterface Priced { Money price(); }\n";
        assert_eq!(
            names(Language::Java, text),
            [
                "class Cart",
                "method Cart.total",
                "method Cart.hide",
                "interface Priced"
            ]
        );
        let (symbols, imports) = extract(Language::Java, text);
        assert_eq!(imports[0].specifier, "java:a.c.Money");
        assert_eq!(
            symbols[1].signature,
            "public Money total(int id) throws IOException"
        );
        assert_eq!(symbols[2].exported, Exported::None);
        assert_eq!(
            (symbols[1].range.start.line, symbols[1].range.end.line),
            (6, 9)
        );
    }

    #[test]
    fn csharp_go_kotlin_and_c() {
        assert_eq!(
            names(
                Language::CSharp,
                "namespace Shop {\n  public partial class Orders : Page {\n    protected void Page_Load(object sender, EventArgs e)\n    {\n      Save();\n    }\n  }\n}\n"
            ),
            [
                "namespace Shop",
                "class Shop.Orders",
                "method Shop.Orders.Page_Load"
            ]
        );
        assert_eq!(
            names(
                Language::Go,
                "package main\ntype Cart struct {\n\tN int\n}\nfunc (c *Cart) Add(n int) {\n}\nfunc main() {}\n"
            ),
            ["struct Cart", "function Cart.Add", "function main"]
        );
        assert_eq!(
            names(
                Language::Kotlin,
                "data class Note(val id: Int)\nfun save(n: Note) {\n}\n"
            ),
            ["class Note", "function save"]
        );
        assert_eq!(
            names(
                Language::C,
                "#include \"cart.h\"\nstatic int add(int a, int b)\n{\n  return max(a, b);\n}\n"
            ),
            ["function add"]
        );
    }

    #[test]
    fn ruby_shell_powershell_and_sql() {
        assert_eq!(
            names(
                Language::Ruby,
                "class Order < Base\n  def total\n    1\n  end\nend\ndef helper; end\n"
            ),
            ["class Order", "method Order.total", "function helper"]
        );
        assert_eq!(
            names(
                Language::Shell,
                "deploy() {\n  echo hi\n}\nfunction undo {\n}\n"
            ),
            ["function deploy", "function undo"]
        );
        assert_eq!(
            names(
                Language::PowerShell,
                "<# function Fake #>\nfunction Get-Item2 {\n}\n"
            ),
            ["function Get-Item2"]
        );
        let (symbols, _) = extract(
            Language::Sql,
            "-- create table fake (id int);\nCREATE TABLE IF NOT EXISTS `users` (\n  id INT\n);\n",
        );
        assert_eq!(symbols.len(), 1);
        assert_eq!(symbols[0].name, "users");
        assert_eq!(
            symbols[0].signature,
            "CREATE TABLE IF NOT EXISTS `users` ( id INT )"
        );
    }

    #[test]
    fn broken_input_does_not_panic() {
        for language in Language::ALL {
            for text in [
                "", "\"", "class", "/*", "é\"ñ", "func (", "{{{{", "}\n}\n", "'\\",
            ] {
                let _ = extract(language, text);
            }
        }
    }
}
