//! Earlier changes as a signal of the ranking (ADR-069).
use foker_context::{ContextInputs, ContextPack, ContextRequest, build_context, history::Change};
use foker_map::{
    config::MapConfig,
    engine::{MapEngine, RefreshOptions},
};
use std::fs;

const FILES: [&str; 2] = ["invoice.py", "layout.py"];

fn change(subject: String, files: &[&str]) -> Change {
    Change {
        subject,
        files: files.iter().map(|f| (*f).to_owned()).collect(),
    }
}

/// `alike` changes of an invoice with its layout, and enough others to know the project.
fn past(alike: usize, files: &[&str], others: usize) -> Vec<Change> {
    let mut all: Vec<_> = (0..alike)
        .map(|n| change(format!("Correct the invoice total, SUBJECT-{n}"), files))
        .collect();
    all.extend((0..others).map(|n| change(format!("Tidy part {n}"), &[&format!("part{n}.py")])));
    all
}

/// Nothing in the code ties `invoice.py` to `layout.py`.
fn pack(history: Vec<Change>) -> ContextPack {
    let dir = tempfile::tempdir().unwrap();
    let write = |id: &str, text: &str| fs::write(dir.path().join(id), text).unwrap();
    write(FILES[0], "def invoice(order):\n    return order\n");
    write(FILES[1], "def frame(page):\n    return page\n");
    for n in 0..14 {
        write(
            &format!("part{n}.py"),
            &format!("def part{n}(x):\n    return x\n"),
        );
    }
    let mut engine = MapEngine::open(dir.path(), MapConfig::default()).unwrap();
    engine.refresh(&RefreshOptions::default()).unwrap();
    build_context(
        engine.state().unwrap(),
        engine.root(),
        &ContextRequest {
            task: "correct the invoice".into(),
            ..Default::default()
        },
        &ContextInputs {
            history,
            ..Default::default()
        },
    )
    .unwrap()
}

fn has(pack: &ContextPack, id: &str, reason: &str) -> bool {
    pack.files
        .iter()
        .any(|f| f.id == id && f.reasons.iter().any(|r| r == reason))
}

#[test]
fn a_file_that_changed_with_similar_requests_is_found() {
    let score = |history| {
        let pack = pack(history);
        let found = pack.files.iter().find(|f| f.id == FILES[1]);
        (
            found.map_or(0.0, |f| f.score),
            has(&pack, FILES[1], "HISTORY"),
        )
    };
    let (without, with) = (score(Vec::new()), score(past(3, &FILES, 12)));
    assert!(!without.1 && with.1);
    assert!(with.0 > 2.0 * without.0, "{without:?} {with:?}");
}

#[test]
fn a_short_history_a_sweep_and_a_removed_file_say_nothing() {
    let wide: Vec<String> = (0..25).map(|n| format!("f{n}.py")).collect();
    let mut wide: Vec<&str> = wide.iter().map(String::as_str).collect();
    wide.push(FILES[1]);
    for history in [
        past(3, &FILES, 4),
        past(3, &wide, 12),
        past(3, &["gone.py"], 12),
    ] {
        let text = pack(history).to_canonical_json();
        assert!(!text.contains("HISTORY"), "{text}");
    }
}

/// Anybody who ever committed writes a subject: it moves a score and is never shown.
#[test]
fn the_subjects_never_reach_the_pack() {
    let pack = pack(past(3, &FILES, 12));
    assert!(!pack.to_canonical_json().contains("SUBJECT-"));
    assert!(!pack.rendered.contains("SUBJECT-"));
}
