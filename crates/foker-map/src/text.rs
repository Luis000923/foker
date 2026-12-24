//! Partición de identificadores y rutas en subtérminos (FOKER-SPEC §9.3, paso 3).
//!
//! `getUserById` → `get, user, by, id`; `HTTPServer2` → `http, server, 2`;
//! `packages/ui/src/button-group.tsx` → `packages, ui, src, button, group, tsx`.

use unicode_normalization::UnicodeNormalization;

/// Parte un identificador (camelCase, PascalCase, snake_case, kebab-case) en subtérminos en minúsculas.
pub fn split_identifier(identifier: &str) -> Vec<String> {
    let mut out = Vec::new();
    for word in identifier.split(|c: char| !c.is_alphanumeric()) {
        let chars: Vec<char> = word.chars().collect();
        let mut current = String::new();
        for (i, &c) in chars.iter().enumerate() {
            let prev = i.checked_sub(1).map(|j| chars[j]);
            let next = chars.get(i + 1).copied();
            let boundary = match prev {
                None => false,
                Some(p) => {
                    (p.is_lowercase() && c.is_uppercase())
                        || (p.is_alphabetic() && c.is_numeric())
                        || (p.is_numeric() && c.is_alphabetic())
                        || (p.is_uppercase()
                            && c.is_uppercase()
                            && next.is_some_and(char::is_lowercase))
                }
            };
            if boundary && !current.is_empty() {
                out.push(std::mem::take(&mut current));
            }
            current.extend(c.to_lowercase());
        }
        if !current.is_empty() {
            out.push(current);
        }
    }
    out
}

/// Normaliza (NFC) y parte un texto cualquiera en subtérminos.
pub fn subterms(text: &str) -> Vec<String> {
    let nfc: String = text.nfc().collect();
    split_identifier(&nfc)
}

/// Text of a source file. A legacy project often mixes UTF-8 with Windows-1252 or Latin-1; those bytes are read
/// as Windows-1252 instead of leaving the file out. `None` for binary content.
pub fn decode(bytes: &[u8]) -> Option<std::borrow::Cow<'_, str>> {
    /// Characters of the bytes 0x80–0x9F in Windows-1252; undefined positions stay as they are.
    const HIGH: [char; 32] = [
        '€', '\u{81}', '‚', 'ƒ', '„', '…', '†', '‡', 'ˆ', '‰', 'Š', '‹', 'Œ', '\u{8d}', 'Ž',
        '\u{8f}', '\u{90}', '‘', '’', '“', '”', '•', '–', '—', '˜', '™', 'š', '›', 'œ', '\u{9d}',
        'ž', 'Ÿ',
    ];
    if bytes[..bytes.len().min(8000)].contains(&0) {
        return None;
    }
    if let Ok(text) = std::str::from_utf8(bytes) {
        return Some(text.into());
    }
    Some(
        bytes
            .iter()
            .map(|b| match b {
                0x80..=0x9f => HIGH[usize::from(b - 0x80)],
                _ => char::from(*b),
            })
            .collect::<String>()
            .into(),
    )
}

/// What Foker shows of a file: its decoded text, without literal credentials nor the rows of SQL dumps.
pub fn visible(id: &str, bytes: &[u8]) -> Option<String> {
    let text = decode(bytes)?;
    let text = crate::credentials::hide(id, &text);
    Some(if id.to_ascii_lowercase().ends_with(".sql") {
        crate::web::without_rows(&text)
    } else {
        text.into_owned()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_encodings_are_read_and_binaries_are_not() {
        assert_eq!(decode(b"a\xf1o \x80 \xe9").as_deref(), Some("año € é"));
        assert_eq!(decode("año".as_bytes()).as_deref(), Some("año"));
        assert_eq!(decode(b"PK\0\x01"), None);
    }

    #[test]
    fn dumps_show_no_rows() {
        let shown = visible("db/DUMP.SQL", b"INSERT INTO t VALUES ('ana@example.org');").unwrap();
        assert!(!shown.contains("example.org"));
        assert!(
            visible("a.php", b"'INSERT INTO t VALUES (1)'")
                .unwrap()
                .contains("(1)")
        );
    }
}
