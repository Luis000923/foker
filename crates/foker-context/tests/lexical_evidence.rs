//! Full-text lexical evidence and its share of the ranking (ADR-061).
use foker_context::{
    ContextInputs, ContextPack, ContextParams, ContextRequest, build_context, lexical,
};
use foker_map::{
    config::MapConfig,
    engine::{MapEngine, RefreshOptions},
};
use std::{fs, path::Path};

fn write(root: &Path, id: &str, text: &str) {
    let path = root.join(id);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// A hub imported by everything and a leaf whose only evidence is inside a function body.
fn fixture(root: &Path) {
    write(
        root,
        "src/hub.ts",
        "export function hub(): number {\n  return 1;\n}\n",
    );
    for i in 0..12 {
        write(
            root,
            &format!("src/user{i}.ts"),
            &format!(
                "import {{ hub }} from './hub';\nexport function user{i}(): number {{\n  return hub();\n}}\n"
            ),
        );
    }
    write(
        root,
        "src/leaf.ts",
        "export function run(): string {\n  const quarantineDeadline = 'x';\n  return quarantineDeadline;\n}\n",
    );
    write(
        root,
        "src/billing/total.ts",
        "export function total(): number {\n  return 0;\n}\n",
    );
    write(root, ".env", "QUARANTINE_DEADLINE=fake\n");
}

fn engine(root: &Path) -> MapEngine {
    let mut engine = MapEngine::open(root, MapConfig::default()).unwrap();
    engine.refresh(&RefreshOptions::default()).unwrap();
    engine
}

fn pack(engine: &MapEngine, task: &str, params: Option<ContextParams>) -> ContextPack {
    let request = ContextRequest {
        task: task.into(),
        params,
        ..Default::default()
    };
    build_context(
        engine.state().unwrap(),
        engine.root(),
        &request,
        &ContextInputs::default(),
    )
    .unwrap()
}

fn search(engine: &MapEngine, terms: &[&str]) -> Vec<(String, f64)> {
    let terms: Vec<String> = terms.iter().map(|t| (*t).into()).collect();
    lexical::search(
        engine.state().unwrap(),
        engine.root(),
        &terms,
        &terms,
        &ContextParams::default(),
    )
    .into_iter()
    .map(|(id, hit)| (id, hit.score))
    .collect()
}

#[test]
fn words_inside_a_body_are_evidence_only_with_the_full_text_index() {
    let dir = tempfile::tempdir().unwrap();
    fixture(dir.path());
    let engine = engine(dir.path());
    let task = "quarantine deadline is wrong";
    let with = pack(&engine, task, None);
    assert_eq!(with.files[0].id, "src/leaf.ts");
    assert!(
        with.files[0]
            .reasons
            .contains(&"LEXICAL:quarantine".to_owned())
    );
    // Every lexical reason names the term: the pack schema rejects a bare source.
    assert!(!with.files[0].reasons.contains(&"LEXICAL".to_owned()));
    let without = pack(
        &engine,
        task,
        Some(ContextParams {
            content_weight: 0.0,
            ..Default::default()
        }),
    );
    assert!(
        without.diagnostics.iter().any(|d| d.code == "FKR-CTX-101"),
        "the exports-only index has no signal for this request"
    );
}

#[test]
fn identifiers_are_split_folded_and_scored_from_paths() {
    let dir = tempfile::tempdir().unwrap();
    fixture(dir.path());
    let engine = engine(dir.path());
    // Plural in the request, camelCase singular in the source.
    assert_eq!(
        search(&engine, &["deadlines"]),
        [("src/leaf.ts".to_owned(), 1.0)]
    );
    assert_eq!(
        search(&engine, &["billing"]),
        [("src/billing/total.ts".to_owned(), 1.0)]
    );
    assert!(search(&engine, &["absent"]).is_empty());
    assert!(search(&engine, &[]).is_empty());
}

#[test]
fn files_outside_the_map_are_never_searched() {
    let dir = tempfile::tempdir().unwrap();
    fixture(dir.path());
    let engine = engine(dir.path());
    let found = search(&engine, &["quarantine"]);
    assert_eq!(found, [("src/leaf.ts".to_owned(), 1.0)]);
}

#[test]
fn a_file_deleted_after_mapping_keeps_its_path_and_symbol_evidence() {
    let dir = tempfile::tempdir().unwrap();
    fixture(dir.path());
    let engine = engine(dir.path());
    fs::remove_file(dir.path().join("src/billing/total.ts")).unwrap();
    assert_eq!(search(&engine, &["billing"]).len(), 1);
}

#[test]
fn the_lexical_share_keeps_a_matching_leaf_above_the_hub() {
    let dir = tempfile::tempdir().unwrap();
    fixture(dir.path());
    let engine = engine(dir.path());
    let score = |pack: &ContextPack, id: &str| {
        pack.files
            .iter()
            .find(|f| f.id == id)
            .map_or(0.0, |f| f.score)
    };
    let task = "quarantine deadline of hub users";
    let blended = pack(&engine, task, None);
    let plain = pack(
        &engine,
        task,
        Some(ContextParams {
            lexical_blend: 0.0,
            ..Default::default()
        }),
    );
    assert!(score(&blended, "src/leaf.ts") > score(&plain, "src/leaf.ts"));
}

#[test]
fn packs_with_full_text_evidence_are_byte_for_byte_deterministic() {
    let dir = tempfile::tempdir().unwrap();
    fixture(dir.path());
    let engine = engine(dir.path());
    let task = "quarantine deadline of the billing total for hub users";
    assert_eq!(
        pack(&engine, task, None).to_canonical_json(),
        pack(&engine, task, None).to_canonical_json()
    );
}

#[test]
fn lexical_weights_are_validated() {
    let invalid = ContextParams {
        lexical_blend: -1.0,
        ..Default::default()
    };
    assert!(invalid.validate().is_err());
}
