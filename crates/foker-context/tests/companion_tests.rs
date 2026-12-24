//! Tests of a chosen file that reach it without an import are found by their name.
use foker_context::{ContextInputs, ContextPack, ContextRequest, build_context};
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

fn pack(root: &Path) -> ContextPack {
    let mut engine = MapEngine::open(root, MapConfig::default()).unwrap();
    engine.refresh(&RefreshOptions::default()).unwrap();
    build_context(
        engine.state().unwrap(),
        engine.root(),
        &ContextRequest {
            task: "quarantine expired invoices".into(),
            ..Default::default()
        },
        &ContextInputs::default(),
    )
    .unwrap()
}

fn reasons(pack: &ContextPack, id: &str) -> Vec<String> {
    pack.files
        .iter()
        .find(|f| f.id == id)
        .map(|f| f.reasons.clone())
        .unwrap_or_default()
}

/// The body says nothing about the request: only the name links the test to the file.
#[test]
fn a_test_is_found_by_the_convention_of_its_language() {
    for (source, code, test, body) in [
        (
            "src/main/java/a/Quarantine.java",
            "package a;\n/** Quarantine of expired invoices. */\npublic class Quarantine {}\n",
            "src/test/java/a/QuarantineTests.java",
            "package a;\nclass QuarantineTests { void runs() {} }\n",
        ),
        (
            "src/Quarantine.cs",
            "namespace A;\n/// Quarantine of expired invoices\npublic class Quarantine {}\n",
            "test/QuarantineTests.cs",
            "namespace B;\npublic class QuarantineTests { void Runs() {} }\n",
        ),
        (
            "billing/quarantine.go",
            "package billing\n\n// Quarantine holds expired invoices.\nfunc Quarantine() {}\n",
            "billing/quarantine_test.go",
            "package billing\n\nfunc TestRuns() {}\n",
        ),
        (
            "classes/Shop_Quarantine.php",
            "<?php\n/** Quarantine of expired invoices. */\nclass Shop_Quarantine {}\n",
            "tests/phpunit/Shop_Quarantine_Test.php",
            "<?php\nclass Shop_Quarantine_Test { function test_runs() {} }\n",
        ),
    ] {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), source, code);
        write(dir.path(), test, body);
        let pack = pack(dir.path());
        assert!(
            pack.files.iter().any(|f| f.id == test),
            "{test} is missing: {:?}",
            pack.files.iter().map(|f| &f.id).collect::<Vec<_>>()
        );
    }
}

#[test]
fn a_name_alone_does_not_link_files_of_another_language_or_subject() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "src/Quarantine.java",
        "/** Quarantine of expired invoices. */\npublic class Quarantine {}\n",
    );
    write(dir.path(), "web/quarantine.test.js", "run();\n");
    write(dir.path(), "src/ParserTest.java", "class ParserTest {}\n");
    let pack = pack(dir.path());
    for id in ["web/quarantine.test.js", "src/ParserTest.java"] {
        assert!(
            !reasons(&pack, id).iter().any(|r| r.starts_with("TEST_OF:")),
            "{id}"
        );
    }
}
