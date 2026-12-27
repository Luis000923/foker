//! The map is written without building the whole document; its bytes and its hash must not change for that.

use std::fs;

use foker_map::canonical::{hash_bytes, to_canonical_string};
use foker_map::config::MapConfig;
use foker_map::engine::{MapEngine, RefreshOptions};

#[test]
fn the_streamed_document_is_the_canonical_one() {
    let dir = tempfile::tempdir().unwrap();
    let write = |path: &str, text: &str| fs::write(dir.path().join(path), text).unwrap();
    write("package.json", r#"{"name":"añil \"x\"","version":"1.0.0"}"#);
    write(
        "a.ts",
        "/** Doc \"quoted\" ñ \\ \u{1F600} */\nexport class A { m(): void {} }\nimport 'missing';\n",
    );
    write(
        "b.ts",
        "import { A } from './a';\nimport './nowhere';\nexport const b = new A();\n",
    );
    write("broken.ts", "export const = ;\n");
    let mut engine = MapEngine::open(dir.path(), MapConfig::default()).unwrap();
    engine.refresh(&RefreshOptions::default()).unwrap();
    let map = engine.map().unwrap();
    assert!(!map.edges.is_empty() && !map.symbols.is_empty());
    assert_eq!(
        map.to_canonical_json(),
        to_canonical_string(&map.to_value(false))
    );
    assert_eq!(
        map.content_hash,
        hash_bytes(to_canonical_string(&map.to_value(true)).as_bytes())
    );

    // A map without elements still has its three lists.
    let mut empty = map.clone();
    empty.files.clear();
    empty.symbols.clear();
    empty.edges.clear();
    assert_eq!(
        empty.to_canonical_json(),
        to_canonical_string(&empty.to_value(false))
    );
}
