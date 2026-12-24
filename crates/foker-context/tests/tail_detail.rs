//! Detail of the related files after the first ones (ADR-062).
use foker_context::{
    ContextInputs, ContextPack, ContextParams, ContextRequest, RenderLevel, build_context,
};
use foker_map::{
    config::MapConfig,
    engine::{MapEngine, RefreshOptions},
};
use std::{fmt::Write as _, fs, path::Path};

fn write(root: &Path, id: &str, text: &str) {
    let path = root.join(id);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// `n` functions that have nothing to do with the request.
fn noise(n: usize) -> String {
    (0..n).fold(String::new(), |mut out, i| {
        writeln!(
            out,
            "export function unrelatedOperation{i}(first: string, second: number): string {{\n  return first + second;\n}}"
        )
        .unwrap();
        out
    })
}

fn build(root: &Path, params: ContextParams) -> ContextPack {
    let mut engine = MapEngine::open(root, MapConfig::default()).unwrap();
    engine.refresh(&RefreshOptions::default()).unwrap();
    build_context(
        engine.state().unwrap(),
        engine.root(),
        &ContextRequest {
            task: "quarantine expired invoices".into(),
            params: Some(params),
            ..Default::default()
        },
        &ContextInputs::default(),
    )
    .unwrap()
}

/// Every related file is in the tail, so the reduced view is the only one.
fn tail() -> ContextParams {
    ContextParams {
        l2_count: 0,
        core_files: 0,
        ..Default::default()
    }
}

#[test]
fn a_tail_file_shows_the_matching_signatures_and_counts_the_rest() {
    let dir = tempfile::tempdir().unwrap();
    let exported = "export function quarantineInvoice(id: string): void {}\n";
    write(
        dir.path(),
        "src/exported.ts",
        &format!("{}{exported}", noise(12)),
    );
    let private = "function quarantineRow(id: string): void {}\n";
    write(
        dir.path(),
        "src/private.ts",
        &format!("{}{private}", noise(12)),
    );
    write(
        dir.path(),
        "src/body.ts",
        &format!("{}// quarantine expired invoices\n", noise(12)),
    );
    let pack = build(dir.path(), tail());
    let level = |id: &str| pack.files.iter().find(|f| f.id == id).unwrap().level;

    assert_eq!(level("src/exported.ts"), RenderLevel::L1);
    assert!(pack.rendered.contains("quarantineInvoice(id: string)"));
    assert!(pack.rendered.contains("// +12 símbolos"));
    // A function that is not exported is shown when it is what matches.
    assert_eq!(level("src/private.ts"), RenderLevel::L1);
    assert!(pack.rendered.contains("quarantineRow(id: string)"));
    // No symbol matches: the path, a few names and how many more there are.
    assert_eq!(level("src/body.ts"), RenderLevel::L0);
    assert!(pack.rendered.contains("(+6 símbolos)"));
    assert!(!pack.rendered.contains("first: string"));
}

#[test]
fn a_small_tail_file_keeps_every_signature() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "src/small.ts",
        "export function quarantineInvoice(id: string): void {}\nexport function other(id: string): void {}\n",
    );
    let pack = build(dir.path(), tail());
    assert!(pack.rendered.contains("other(id: string)"));
    assert!(!pack.rendered.contains("símbolos"));
}

#[test]
fn the_first_files_keep_their_detail_and_the_reduced_view_is_never_dearer() {
    let dir = tempfile::tempdir().unwrap();
    for i in 0..4 {
        write(
            dir.path(),
            &format!("src/invoice{i}.ts"),
            &format!(
                "{}export function quarantineInvoice{i}(id: string): void {{}}\n",
                noise(12)
            ),
        );
    }
    let full = build(
        dir.path(),
        ContextParams {
            l2_count: 64,
            core_files: 0,
            ..Default::default()
        },
    );
    let mixed = build(
        dir.path(),
        ContextParams {
            l2_count: 1,
            core_files: 0,
            ..Default::default()
        },
    );
    let ids = |pack: &ContextPack| {
        let mut ids: Vec<_> = pack.files.iter().map(|f| f.id.clone()).collect();
        ids.sort();
        ids
    };
    assert_eq!(ids(&full), ids(&mixed), "no file is lost");
    assert!(mixed.budget.used < full.budget.used);
    assert_eq!(
        mixed
            .files
            .iter()
            .filter(|f| f.level == RenderLevel::L2)
            .count(),
        1
    );
}

#[test]
fn the_best_matches_win_over_the_first_by_name() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "src/order.ts",
        &format!(
            "{}export function aaaInvoices(): void {{}}\nexport function abbInvoices(): void {{}}\nexport function zzzQuarantineExpiredInvoices(): void {{}}\n",
            noise(12)
        ),
    );
    let pack = build(dir.path(), tail());
    assert!(pack.rendered.contains("zzzQuarantineExpiredInvoices()"));
}

#[test]
fn a_word_in_every_symbol_chooses_none_and_gives_names() {
    let dir = tempfile::tempdir().unwrap();
    let all = (0..12).fold(String::new(), |out, i| {
        out + &format!(
            "export function quarantineExpiredInvoices{i}(first: string): string {{\n  return first;\n}}\n"
        )
    });
    write(dir.path(), "src/all.ts", &all);
    let pack = build(dir.path(), tail());
    assert_eq!(pack.files[0].level, RenderLevel::L0);
    assert!(pack.rendered.contains("quarantineExpiredInvoices0"));
    assert!(pack.rendered.contains("(+6 símbolos)"));
}

#[test]
fn private_values_stay_out_and_a_file_without_exports_is_counted() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "src/values.ts",
        &format!(
            "{}const quarantineInvoiceToken = 'not-a-real-value';\nenum QuarantineInvoice {{ A = 'not-a-real-value' }}\n",
            noise(12)
        ),
    );
    write(
        dir.path(),
        "src/noexport.ts",
        &format!(
            "{}// quarantine expired invoices\n",
            noise(30).replace("export ", "")
        ),
    );
    let pack = build(dir.path(), tail());
    assert!(!pack.rendered.contains("not-a-real-value"));
    let hidden = pack
        .files
        .iter()
        .find(|f| f.id == "src/noexport.ts")
        .unwrap();
    assert_eq!(hidden.level, RenderLevel::L0);
    assert!(pack.rendered.contains("(30 símbolos)"));
}
