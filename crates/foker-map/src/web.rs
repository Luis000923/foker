//! Links between pages, scripts, styles and server code, and the text that is left when a file mixes languages.
//!
//! Everything here is heuristic: attributes and string literals are read with patterns, not with an HTML parser.
//! A reference that matches no project file is dropped without a diagnostic.

use std::collections::BTreeMap;

use regex::Regex;

use crate::parse::{Import, ImportKind};

/// Pattern compiled once. The patterns are constants covered by the tests of this crate.
macro_rules! pattern {
    ($name:ident, $text:expr) => {
        #[allow(clippy::expect_used)]
        static $name: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($text).expect("constant pattern"));
    };
}
pub(crate) use pattern;

pattern!(
    ATTRIBUTE,
    r#"(?i)<(?:script|link|form|a|iframe|frame|area|embed)\b[^>]*?\s(?:src|href|action)\s*=\s*["']([^"'<>\s]+)["']"#
);
pattern!(
    TEMPLATE,
    r#"(?:@(?:extends|include|includeIf|includeWhen|component|livewire|each)\s*\(\s*|\{%-?\s*(?:extends|include|import|from|embed)\s+)["']([\w./:-]+)["']"#
);
pattern!(
    SERVER_URL,
    r#"["'`]([\w./-]+\.(?:php|aspx?|ashx|jsp|cgi|cfm))(?:\?[^"'`]*)?["'`]"#
);
pattern!(SCRIPT, r"(?is)<script\b([^>]*)>(.*?)</script\s*>");
pattern!(CSS_IMPORT, r#"@import\s+(?:url\(\s*)?["']?([^"')\s;]+)"#);

fn line_at(text: &str, at: usize) -> u32 {
    let lines = text.as_bytes()[..at.min(text.len())]
        .iter()
        .filter(|b| **b == b'\n')
        .count();
    u32::try_from(lines).unwrap_or(u32::MAX)
}

fn local(target: &str) -> bool {
    !target.contains("://")
        && !target.starts_with("//")
        && !target.starts_with('#')
        && !["mailto:", "tel:", "javascript:", "data:"]
            .iter()
            .any(|scheme| target.starts_with(scheme))
}

fn collect(text: &str, pattern: &Regex, prefix: &str, found: &mut BTreeMap<String, u32>) {
    for captures in pattern.captures_iter(text) {
        if let Some(target) = captures.get(1).filter(|m| local(m.as_str())) {
            found
                .entry(format!("{prefix}{}", target.as_str()))
                .or_insert_with(|| line_at(text, target.start()));
        }
    }
}

fn imports(found: BTreeMap<String, u32>) -> Vec<Import> {
    found
        .into_iter()
        .map(|(specifier, line)| Import {
            specifier,
            kind: ImportKind::Dynamic,
            type_only: false,
            bindings: Vec::new(),
            line,
        })
        .collect()
}

/// References of a page or template: scripts, styles, forms, links and parent templates.
pub(crate) fn page_references(text: &str) -> Vec<Import> {
    let mut found = BTreeMap::new();
    collect(text, &ATTRIBUTE, "url:", &mut found);
    collect(text, &TEMPLATE, "view:", &mut found);
    imports(found)
}

/// Server scripts named in a string literal (`$.post('api/save.php')`, `location.href = "list.php"`).
pub(crate) fn server_urls(text: &str) -> Vec<Import> {
    let mut found = BTreeMap::new();
    collect(text, &SERVER_URL, "url:", &mut found);
    imports(found)
}

/// `@import` of a style sheet.
pub(crate) fn style_imports(text: &str) -> Vec<Import> {
    let mut found = BTreeMap::new();
    collect(text, &CSS_IMPORT, "url:", &mut found);
    imports(found)
}

/// The same text with everything outside `<script>` blanked, so that positions do not move.
/// `None` when no script has code.
pub(crate) fn scripts_only(text: &str) -> Option<String> {
    let mut out: Vec<u8> = text
        .bytes()
        .map(|b| if b == b'\n' { b'\n' } else { b' ' })
        .collect();
    let mut any = false;
    for captures in SCRIPT.captures_iter(text) {
        let attributes = captures.get(1).map_or("", |m| m.as_str());
        // Templates and data (`type="application/ld+json"`) are not code.
        let data = attributes.contains("json") || attributes.contains("template");
        let Some(body) = captures.get(2).filter(|b| !data && !b.is_empty()) else {
            continue;
        };
        any |= !body.as_str().trim().is_empty();
        out[body.range()].copy_from_slice(body.as_str().as_bytes());
    }
    any.then(|| String::from_utf8(out).unwrap_or_default())
}

/// The front matter of an Astro component, with the rest blanked.
pub(crate) fn front_matter(text: &str) -> Option<String> {
    let start = text.find("---")?;
    if !text[..start].trim().is_empty() {
        return None;
    }
    let end = start + 3 + text[start + 3..].find("\n---")?;
    let mut out: Vec<u8> = text
        .bytes()
        .map(|b| if b == b'\n' { b'\n' } else { b' ' })
        .collect();
    out[start + 3..end].copy_from_slice(&text.as_bytes()[start + 3..end]);
    String::from_utf8(out).ok()
}

/// Replaces the rows of a SQL dump with their count. Rows are data of real people more often than not, and they
/// say nothing about the structure. Line numbers do not change.
pub fn without_rows(text: &str) -> String {
    pattern!(
        ROWS,
        r"(?is)\b((?:insert(?:\s+ignore)?|replace)\s+into\s+[^;(]{1,200}?(?:\([^;)]*\))?\s*values)\b"
    );
    if !ROWS.is_match(text) {
        return text.to_owned();
    }
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len() / 2);
    let mut at = 0;
    while let Some(found) = ROWS.captures_at(text, at).and_then(|c| c.get(1)) {
        out.push_str(&text[at..found.end()]);
        // End of the statement: `;` outside quotes.
        let mut end = found.end();
        let mut quote = None;
        let mut rows = 0u32;
        let mut depth = 0i32;
        while end < bytes.len() {
            let byte = bytes[end];
            match quote {
                Some(_) if byte == b'\\' => end += 1,
                Some(q) if byte == q => quote = None,
                Some(_) => {}
                None => match byte {
                    b'\'' | b'"' => quote = Some(byte),
                    b'(' => {
                        rows += u32::from(depth == 0);
                        depth += 1;
                    }
                    b')' => depth -= 1,
                    b';' => break,
                    _ => {}
                },
            }
            end += 1;
        }
        let end = end.min(bytes.len());
        out.push_str(&format!(" /* {rows} rows omitted */"));
        out.extend(
            bytes[found.end()..end]
                .iter()
                .filter(|b| **b == b'\n')
                .map(|_| '\n'),
        );
        at = end;
    }
    out.push_str(&text[at..]);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn specifiers(imports: Vec<Import>) -> Vec<String> {
        imports.into_iter().map(|i| i.specifier).collect()
    }

    #[test]
    fn pages_link_to_forms_scripts_and_parent_templates() {
        let page = "<a href=\"list.php?id=1\">x</a><form method='post' action='save.php'>\n<script src=\"js/app.js\"></script>\n<a href=\"https://x.org/a\">e</a><a href=\"#top\">t</a>\n{% extends \"base.html\" %} @include('shared.nav')";
        assert_eq!(
            specifiers(page_references(page)),
            [
                "url:js/app.js",
                "url:list.php?id=1",
                "url:save.php",
                "view:base.html",
                "view:shared.nav"
            ]
        );
    }

    #[test]
    fn scripts_keep_their_position() {
        let page = "<h1>Año</h1>\n<script>\nfunction f() {}\n</script>\n<script type=\"application/ld+json\">{}</script>";
        let code = scripts_only(page).unwrap();
        assert_eq!(code.len(), page.len());
        assert_eq!(code.find("function f"), page.find("function f"));
        assert!(!code.contains('{') || !code.contains("{}<"));
        assert_eq!(scripts_only("<p>hi</p>"), None);
    }

    #[test]
    fn dump_rows_are_counted_and_dropped() {
        let dump = "CREATE TABLE users (id INT);\nINSERT INTO `users` (`id`, `mail`) VALUES\n(1, 'ana;\\'x@example.org'),\n(2, 'b)@example.org');\nCREATE TABLE t (id INT);\n";
        let clean = without_rows(dump);
        assert!(!clean.contains("example.org"));
        assert!(clean.contains("VALUES /* 2 rows omitted */"));
        assert!(clean.contains("CREATE TABLE t"));
        assert_eq!(clean.lines().count(), dump.lines().count());
        assert_eq!(without_rows("SELECT 1;"), "SELECT 1;");
    }

    #[test]
    fn an_unterminated_insert_does_not_leak() {
        let clean = without_rows("INSERT INTO t VALUES (1, 'secret");
        assert!(!clean.contains("secret"));
    }
}
