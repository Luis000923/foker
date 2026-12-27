//! JSON canónico y hashes (FOKER-SPEC §7.3, §8.2; REQ-MAP-002).
//!
//! Formato: JSON compacto (sin espacios), claves de objeto ordenadas por bytes UTF-8, números como
//! los escribe `serde_json` (enteros tal cual, `f64` con la representación más corta que vuelve al
//! mismo valor). No depende del orden de inserción de `serde_json::Map`, que puede variar según las
//! features activadas.

use serde_json::Value;

/// Escribe `value` en JSON canónico.
pub fn to_canonical_string(value: &Value) -> String {
    let mut out = Vec::new();
    write(value, &mut out);
    into_string(out)
}

/// Canonical JSON of an object with long lists, without holding them as `Value`: each element of `lists` is made,
/// written and dropped. `head` holds the other keys. Same bytes as [`to_canonical_string`] over the whole document.
pub(crate) fn object_with_lists(head: &Value, lists: Vec<(&str, List<'_>)>) -> String {
    enum Part<'a> {
        Whole(&'a Value),
        Stream(List<'a>),
    }
    let mut parts: std::collections::BTreeMap<&str, Part<'_>> = std::collections::BTreeMap::new();
    for (key, value) in head.as_object().into_iter().flatten() {
        parts.insert(key, Part::Whole(value));
    }
    for (key, list) in lists {
        parts.insert(key, Part::Stream(list));
    }
    let mut out = Vec::new();
    out.push(b'{');
    for (i, (key, part)) in parts.into_iter().enumerate() {
        if i > 0 {
            out.push(b',');
        }
        scalar(key, &mut out);
        out.push(b':');
        match part {
            Part::Whole(value) => write(value, &mut out),
            Part::Stream(items) => {
                out.push(b'[');
                for (i, item) in items.enumerate() {
                    if i > 0 {
                        out.push(b',');
                    }
                    write(&item, &mut out);
                }
                out.push(b']');
            }
        }
    }
    out.push(b'}');
    into_string(out)
}

/// Elements of a list, made one at a time.
pub(crate) type List<'a> = Box<dyn Iterator<Item = Value> + 'a>;

fn into_string(out: Vec<u8>) -> String {
    // An empty document instead of a panic would give every map the same hash.
    String::from_utf8(out).expect("serde_json writes UTF-8")
}

fn scalar<T: serde::Serialize + ?Sized>(value: &T, out: &mut Vec<u8>) {
    serde_json::to_writer(out, value).expect("a scalar always fits in memory");
}

fn write(value: &Value, out: &mut Vec<u8>) {
    match value {
        Value::Object(map) => {
            out.push(b'{');
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_unstable_by_key(|(key, _)| *key);
            for (i, (key, value)) in entries.into_iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                scalar(key, out);
                out.push(b':');
                write(value, out);
            }
            out.push(b'}');
        }
        Value::Array(items) => {
            out.push(b'[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(b',');
                }
                write(item, out);
            }
            out.push(b']');
        }
        other => scalar(other, out),
    }
}

/// `blake3:<64 hex>` de unos bytes.
pub fn hash_bytes(bytes: &[u8]) -> String {
    format!("blake3:{}", blake3::hash(bytes).to_hex())
}

/// Redondea a 1e-12 (FOKER-SPEC §8.5) normalizando `-0` a `0`.
pub fn round12(x: f64) -> f64 {
    let r = (x * 1e12).round() / 1e12;
    if r == 0.0 { 0.0 } else { r }
}

/// Parse y hash de JSON para consumidores de la API nativa.
pub fn hash_canonical_json(json: &str) -> Result<String, serde_json::Error> {
    let value = serde_json::from_str(json)?;
    Ok(hash_bytes(to_canonical_string(&value).as_bytes()))
}
