//! FSDE-P0-01: el mapa no indexa otros checkouts anidados bajo la raíz (repos, worktrees,
//! submódulos), aunque ningún `.gitignore` los excluya. La frontera es la de Git: un
//! descendiente con entrada `.git` propia.
use foker_map::{
    config::MapConfig,
    discover::discover,
    engine::{MapEngine, RefreshOptions},
};
use std::{fs, path::Path};

fn write(root: &Path, id: &str, text: &str) {
    let path = root.join(id);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn ids(root: &Path) -> Vec<String> {
    discover(root, &MapConfig::default())
        .unwrap()
        .sources
        .into_iter()
        .map(|c| c.id)
        .collect()
}

#[test]
fn nested_repo_worktree_and_submodule_are_pruned() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "src/base.ts", "export const base = 1;\n");
    // Repo anidado: `.git` es un directorio.
    write(root, "anidado/.git/HEAD", "ref: refs/heads/main\n");
    write(root, "anidado/hijo.ts", "export const hijo = 1;\n");
    // Worktree enlazado o submódulo: `.git` es un archivo con `gitdir:`.
    write(
        root,
        ".claude/worktrees/otra/.git",
        "gitdir: /x/.git/worktrees/otra\n",
    );
    write(
        root,
        ".claude/worktrees/otra/src/base.ts",
        "export const base = 2;\n",
    );
    write(root, "modulo/.git", "gitdir: ../.git/modules/modulo\n");
    write(root, "modulo/sub.ts", "export const sub = 1;\n");
    // Un directorio normal sigue indexándose.
    write(root, "lib/util.ts", "export const util = 1;\n");

    assert_eq!(ids(root), vec!["lib/util.ts", "src/base.ts"]);

    let found = discover(root, &MapConfig::default()).unwrap();
    let pruned: Vec<&str> = found
        .diagnostics
        .iter()
        .filter(|d| d.message.contains("anidado omitido"))
        .map(|d| d.subject.as_str())
        .collect();
    assert_eq!(pruned, vec![".claude/worktrees/otra", "anidado", "modulo"]);
}

#[test]
fn root_that_is_itself_a_worktree_is_indexed() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    // La raíz de un worktree enlazado tiene `.git` como archivo: no debe podarse a sí misma.
    write(root, ".git", "gitdir: /x/.git/worktrees/self\n");
    write(root, "src/a.ts", "export const a = 1;\n");
    assert_eq!(ids(root), vec!["src/a.ts"]);
}

#[test]
fn refresh_drops_entries_of_a_checkout_that_becomes_nested() {
    // Índice obsoleto: un mapa guardado antes de la corrección (o antes de que el directorio
    // pasara a ser checkout) pierde esas entradas en el siguiente refresco.
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "wt/src/a.ts", "export const a = 2;\n");
    let mut engine = MapEngine::open(root, MapConfig::default()).unwrap();
    engine.refresh(&RefreshOptions::default()).unwrap();
    assert_eq!(engine.map().unwrap().files.len(), 2);
    write(root, "wt/.git", "gitdir: /x/.git/worktrees/wt\n");
    engine.refresh(&RefreshOptions::default()).unwrap();
    let files: Vec<String> = engine
        .map()
        .unwrap()
        .files
        .iter()
        .map(|f| f.id.clone())
        .collect();
    assert_eq!(files, vec!["src/a.ts"]);
}

#[cfg(unix)]
#[test]
fn symlink_to_external_checkout_is_not_followed() {
    let outside = tempfile::tempdir().unwrap();
    write(outside.path(), "x.ts", "export const x = 1;\n");
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "src/a.ts", "export const a = 1;\n");
    std::os::unix::fs::symlink(outside.path(), root.join("enlace")).unwrap();
    assert_eq!(ids(root), vec!["src/a.ts"]);
}

#[cfg(unix)]
#[test]
fn a_link_to_a_secret_file_is_not_read() {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    write(root, "src/a.ts", "export const a = 1;\n");
    write(root, "vault/data.ts", "export const canary = 1;\n");
    symlink("../vault/data.ts", root.join("src/direct.ts")).unwrap();
    symlink("direct.ts", root.join("src/chain.ts")).unwrap();
    symlink("a.ts", root.join("src/allowed.ts")).unwrap();
    // The secret name is itself a link, met on the way; and a folder link that leads into the secret one.
    write(root, "other/real.txt", "export const canary = 2;\n");
    symlink("../other/real.txt", root.join("vault/link.ts")).unwrap();
    symlink("../vault/link.ts", root.join("src/hop.ts")).unwrap();
    symlink("../vault", root.join("src/folder")).unwrap();
    symlink("folder/link.ts", root.join("src/through.ts")).unwrap();
    // A decomposed name on disk and a composed one in the glob.
    write(root, "bo\u{301}veda/x.ts", "export const canary = 3;\n");
    symlink("../bo\u{301}veda/x.ts", root.join("src/accent.ts")).unwrap();
    let config = MapConfig {
        secret_globs: vec!["vault/**".into(), "b\u{f3}veda/**".into()],
        ..MapConfig::default()
    };
    let found = discover(root, &config).unwrap();
    let ids: Vec<_> = found.sources.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, ["src/a.ts", "src/allowed.ts"]);
    let skipped: Vec<_> = found
        .diagnostics
        .iter()
        .filter(|d| d.message.contains("secreto"))
        .map(|d| d.subject.as_str())
        .collect();
    assert_eq!(
        skipped,
        [
            "src/accent.ts",
            "src/chain.ts",
            "src/direct.ts",
            "src/hop.ts",
            "src/through.ts"
        ]
    );
}

#[test]
fn the_plugin_that_foker_generates_is_not_project_code() {
    let dir = tempfile::tempdir().unwrap();
    let plugins = dir.path().join(".opencode/plugins");
    fs::create_dir_all(&plugins).unwrap();
    fs::write(plugins.join("foker.js"), "export const a = 1;\n").unwrap();
    fs::write(plugins.join("mine.js"), "export const b = 1;\n").unwrap();
    let found = discover(dir.path(), &MapConfig::default()).unwrap();
    let ids: Vec<_> = found.sources.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, [".opencode/plugins/mine.js"]);
}
