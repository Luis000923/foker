//! Descubrimiento de archivos (FOKER-SPEC §8.3, pasos 1–2; FKR-020).

use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

use ignore::WalkBuilder;

use crate::FokerCode;
use crate::config::MapConfig;
use crate::glob::{GlobError, GlobMatcher};
pub use crate::language::Language;
use crate::language::is_library_copy;
use crate::path::normalize_lexical;

/// Directorios que nunca se recorren, a cualquier profundidad.
const ALWAYS_SKIPPED_DIRS: [&str; 3] = ["node_modules", ".git", ".foker"];

/// Source files that Foker itself writes into a project: they say nothing about the project.
const GENERATED: [&str; 1] = [".opencode/plugins/foker.js"];

/// Largest unknown file that is opened to see whether it is text.
const MAX_SNIFFED_BYTES: u64 = 512 * 1024;

/// Dependencies that legacy projects keep inside their own tree. Each one is recognised by a file that only the
/// dependency has, not by the name of the directory alone.
fn is_bundled_dependency(dir: &Path) -> bool {
    let has = |path: &str| fs::symlink_metadata(dir.join(path)).is_ok();
    match dir.file_name().and_then(|n| n.to_str()) {
        Some("vendor") => has("autoload.php") || has("composer") || has("modules.txt"),
        Some("wp-includes") => has("version.php"),
        Some("wp-admin") => has("admin-ajax.php") && has("includes"),
        // CodeIgniter 3.
        Some("system") => has("core/CodeIgniter.php"),
        Some("bower_components" | "__pycache__") => true,
        _ => has("pyvenv.cfg"),
    }
}

/// `true` when the start of the file is text with lines.
fn looks_like_text(path: &Path) -> bool {
    use std::io::Read;
    let mut head = Vec::new();
    fs::File::open(path)
        .and_then(|f| f.take(4096).read_to_end(&mut head))
        .is_ok_and(|n| {
            n > 0
                && !head
                    .iter()
                    .any(|b| *b < 0x20 && !matches!(b, b'\n' | b'\r' | b'\t' | 0x0c))
                && head.contains(&b'\n')
        })
}

/// Whether pages, styles, SQL, scripts and unknown text are part of the application: always, except in a
/// repository that is mainly npm or Cargo. One Python script does not turn a TypeScript monorepo into something
/// else, so the other languages have to be at least a tenth of the code.
fn companions_belong(
    sources: &BTreeMap<String, Candidate>,
    manifests: &BTreeMap<String, Candidate>,
) -> bool {
    let native_manifest = manifests.keys().any(|id| {
        let name = id.rsplit('/').next().unwrap_or(id);
        name == "package.json" || name == "Cargo.toml"
    });
    if !native_manifest {
        return true;
    }
    let mut native = 0usize;
    let mut other = 0usize;
    for id in sources.keys() {
        match Language::from_id(id) {
            Some(l) if l.is_ecosystem_native() => native += 1,
            Some(Language::Vue | Language::Svelte | Language::Astro) => native += 1,
            Some(l) if !l.is_companion() => other += 1,
            _ => {}
        }
    }
    other * 10 >= (native + other).max(1)
}

/// Archivo candidato encontrado en el árbol.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Candidate {
    /// Id normalizado.
    pub id: String,
    /// Ruta absoluta para leerlo.
    pub path: PathBuf,
    /// Tamaño en bytes.
    pub size: u64,
    /// mtime en nanosegundos desde la época Unix (0 si no disponible).
    pub mtime_ns: u64,
}

/// Diagnóstico de descubrimiento (no es un error).
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct DiscoveryDiagnostic {
    /// `FKR-MAP-102` (omitido por tamaño) o `FKR-MAP-103` (entrada omitida).
    pub code: &'static str,
    /// Id o ruta relativa afectada.
    pub subject: String,
    /// Explicación.
    pub message: String,
}

/// Resultado del descubrimiento. Todas las colecciones están ordenadas por id.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Discovery {
    /// Archivos TS/JS dentro de include/exclude, sin secretos.
    pub sources: Vec<Candidate>,
    /// Ids de archivos fuente que superan `max_file_bytes` (se registran como `skipped`).
    pub oversized: Vec<String>,
    /// `package.json`, `tsconfig*.json`, `jsconfig*.json`, `pnpm-workspace.yaml`: afectan a la resolución.
    pub manifests: Vec<Candidate>,
    /// Entradas omitidas.
    pub diagnostics: Vec<DiscoveryDiagnostic>,
}

/// Error fatal del descubrimiento.
#[derive(Debug, thiserror::Error)]
pub enum DiscoveryError {
    /// Glob inválido en la configuración.
    #[error(transparent)]
    Glob(#[from] GlobError),
    /// No se pudo recorrer el árbol.
    #[error("error de E/S al recorrer {path}: {message}")]
    Io {
        /// Ruta afectada.
        path: String,
        /// Mensaje.
        message: String,
    },
    /// Se superó `max_files`.
    #[error("hay más de {limit} archivos fuente; ajusta map.include/exclude")]
    TooManyFiles {
        /// Límite configurado.
        limit: usize,
    },
}

impl DiscoveryError {
    /// Código público (FOKER-SPEC §18).
    pub fn code(&self) -> FokerCode {
        match self {
            DiscoveryError::Glob(_) => FokerCode::Inp001,
            DiscoveryError::Io { .. } => FokerCode::Map001,
            DiscoveryError::TooManyFiles { .. } => FokerCode::Map003,
        }
    }
}

fn is_manifest(id: &str) -> bool {
    let name = id.rsplit('/').next().unwrap_or(id);
    name == "package.json"
        || name == "Cargo.toml"
        || name == "composer.json"
        || name == "go.mod"
        || name == "pubspec.yaml"
        || name == "pnpm-workspace.yaml"
        || ((name.starts_with("tsconfig") || name.starts_with("jsconfig"))
            && name.ends_with(".json"))
}

fn mtime_ns(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| u64::try_from(d.as_nanos()).unwrap_or(u64::MAX))
        .unwrap_or(0)
}

/// Links followed before giving up, as the kernel does.
const MAX_LINKS: usize = 40;

/// Compilado de los filtros de una configuración.
struct Filters {
    include: GlobMatcher,
    exclude: GlobMatcher,
    secrets: GlobMatcher,
}

impl Filters {
    /// Whether a path inside `root` is a secret file. What has no valid id is not trusted.
    fn hides(&self, root: &Path, path: &Path) -> bool {
        path.strip_prefix(root).is_ok_and(|inside| {
            inside
                .to_str()
                .and_then(|inside| normalize_lexical(inside).ok())
                .is_none_or(|id| self.secrets.is_match(&id))
        })
    }

    /// Whether the link `id`, or any link met on the way to its destination, names a secret file.
    fn link_hides(&self, root: &Path, id: &str) -> bool {
        let mut at = root.to_path_buf();
        let mut rest: Vec<std::ffi::OsString> = id.split('/').rev().map(Into::into).collect();
        let mut hops = 0;
        while let Some(name) = rest.pop() {
            if name == ".." {
                at.pop();
                continue;
            }
            let next = at.join(&name);
            let Ok(target) = fs::read_link(&next) else {
                at = next;
                continue;
            };
            hops += 1;
            let named = rest.iter().rev().fold(next, |path, part| path.join(part));
            if hops > MAX_LINKS || self.hides(root, &named) {
                return true;
            }
            for part in target.components().rev() {
                match part {
                    Component::Normal(part) => rest.push(part.into()),
                    Component::ParentDir => rest.push("..".into()),
                    Component::CurDir | Component::RootDir | Component::Prefix(_) => {}
                }
            }
            if target.is_absolute() {
                at = target
                    .components()
                    .take_while(|c| matches!(c, Component::Prefix(_) | Component::RootDir))
                    .collect();
            }
        }
        self.hides(root, &at)
    }

    fn new(config: &MapConfig) -> Result<Self, GlobError> {
        Ok(Filters {
            include: GlobMatcher::new(&config.include, false)?,
            exclude: GlobMatcher::new(&config.exclude, false)?,
            secrets: GlobMatcher::new(&config.secret_globs, true)?,
        })
    }

    fn selected(&self, id: &str) -> bool {
        (self.include.is_empty() || self.include.is_match(id)) && !self.exclude.is_match(id)
    }
}

/// Recorre `root` y devuelve los candidatos (FKR-020).
///
/// - Respeta los `.gitignore` del árbol (no el global ni `.git/info/exclude`, que no son
///   reproducibles entre equipos).
/// - Nunca entra en `node_modules`, `.git` ni `.foker`, y nunca abre archivos que casan con
///   `secret_globs` (solo se compara su id, y la ruta real cuando es un enlace).
/// - No sigue enlaces simbólicos a directorios; un enlace a archivo solo se incluye si su destino
///   real está dentro del root.
pub fn discover(root: &Path, config: &MapConfig) -> Result<Discovery, DiscoveryError> {
    let filters = Filters::new(config)?;
    let root_real = fs::canonicalize(root).map_err(|e| DiscoveryError::Io {
        path: root.display().to_string(),
        message: e.to_string(),
    })?;

    let nested: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
    let nested_sink = Arc::clone(&nested);
    let bundled: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
    let bundled_sink = Arc::clone(&bundled);
    let walker = WalkBuilder::new(&root_real)
        .hidden(false)
        .parents(false)
        .ignore(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry(move |entry| {
            let is_dir = entry.file_type().is_some_and(|t| t.is_dir());
            if !is_dir || entry.depth() == 0 {
                return true;
            }
            if ALWAYS_SKIPPED_DIRS.iter().any(|d| entry.file_name() == *d) {
                return false;
            }
            // Frontera de Git: un descendiente con entrada `.git` propia (directorio en un repo
            // anidado, archivo en un worktree enlazado o un submódulo) es otro checkout. Git no
            // desciende en él (`git ls-files -o` lo muestra como `dir/`); el mapa tampoco.
            // `symlink_metadata` no sigue enlaces: un `.git` que sea enlace también marca frontera.
            if fs::symlink_metadata(entry.path().join(".git")).is_ok() {
                if let Ok(mut pruned) = nested_sink.lock() {
                    pruned.push(entry.path().to_path_buf());
                }
                return false;
            }
            if is_bundled_dependency(entry.path()) {
                if let Ok(mut skipped) = bundled_sink.lock() {
                    skipped.push(entry.path().to_path_buf());
                }
                return false;
            }
            true
        })
        .build();

    let mut sources = BTreeMap::new();
    let mut manifests = BTreeMap::new();
    let mut texts: BTreeMap<String, Candidate> = BTreeMap::new();
    let mut oversized = Vec::new();
    let mut diagnostics = Vec::new();

    for entry in walker {
        let entry = match entry {
            Ok(entry) => entry,
            Err(e) => {
                diagnostics.push(DiscoveryDiagnostic {
                    code: "FKR-MAP-103",
                    subject: String::new(),
                    message: format!("entrada omitida: {e}"),
                });
                continue;
            }
        };
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            continue;
        }
        let Ok(relative) = entry.path().strip_prefix(&root_real) else {
            continue;
        };
        let Some(raw) = relative.to_str() else {
            diagnostics.push(DiscoveryDiagnostic {
                code: "FKR-MAP-103",
                subject: relative.to_string_lossy().into_owned(),
                message: "nombre de archivo no UTF-8".into(),
            });
            continue;
        };
        let id = match normalize_lexical(raw) {
            Ok(id) => id,
            Err(e) => {
                diagnostics.push(DiscoveryDiagnostic {
                    code: "FKR-MAP-103",
                    subject: raw.replace('\\', "/"),
                    message: format!("ruta no válida: {e}"),
                });
                continue;
            }
        };
        // Los secretos se descartan antes de cualquier stat o lectura.
        if filters.secrets.is_match(&id) || GENERATED.contains(&id.as_str()) {
            continue;
        }
        let manifest = is_manifest(&id);
        let known = Language::from_id(&id);
        let unknown = !manifest && known.is_none();
        if unknown && !Language::may_be_text(&id) {
            continue;
        }
        if !manifest && !filters.selected(&id) {
            continue;
        }

        let path = entry.path().to_path_buf();
        if file_type.is_symlink() {
            match fs::canonicalize(&path) {
                // The link has an innocent name; what would be read is its destination.
                Ok(target)
                    if filters.hides(&root_real, &target)
                        || filters.link_hides(&root_real, &id) =>
                {
                    diagnostics.push(DiscoveryDiagnostic {
                        code: "FKR-MAP-103",
                        subject: id,
                        message: "enlace simbólico a un archivo secreto".into(),
                    });
                    continue;
                }
                Ok(target) if target.starts_with(&root_real) && target.is_file() => {}
                _ => {
                    diagnostics.push(DiscoveryDiagnostic {
                        code: "FKR-MAP-103",
                        subject: id,
                        message: "enlace simbólico fuera del root, roto o a un directorio".into(),
                    });
                    continue;
                }
            }
        }
        let meta = match fs::metadata(&path) {
            Ok(meta) => meta,
            Err(e) => {
                diagnostics.push(DiscoveryDiagnostic {
                    code: "FKR-MAP-103",
                    subject: id,
                    message: format!("no se pudo leer: {e}"),
                });
                continue;
            }
        };
        let candidate = Candidate {
            id: id.clone(),
            path,
            size: meta.len(),
            mtime_ns: mtime_ns(&meta),
        };
        if manifest {
            manifests.insert(id, candidate);
        } else if unknown {
            if candidate.size <= MAX_SNIFFED_BYTES && texts.len() <= config.max_files {
                texts.insert(id, candidate);
            }
        } else {
            if candidate.size > config.max_file_bytes {
                diagnostics.push(DiscoveryDiagnostic {
                    code: "FKR-MAP-102",
                    subject: id.clone(),
                    message: format!(
                        "archivo de {} bytes supera map.max_file_bytes ({}); no se parsea",
                        candidate.size, config.max_file_bytes
                    ),
                });
                oversized.push(id.clone());
            }
            sources.insert(id, candidate);
            if sources.len() > config.max_files {
                return Err(DiscoveryError::TooManyFiles {
                    limit: config.max_files,
                });
            }
        }
    }

    if companions_belong(&sources, &manifests) {
        texts.retain(|_, c| looks_like_text(&c.path));
        sources.append(&mut texts);
        sources.retain(|id, _| !is_library_copy(id));
        if sources.len() > config.max_files {
            return Err(DiscoveryError::TooManyFiles {
                limit: config.max_files,
            });
        }
    } else {
        // An explicit `map.include` is a decision of the project and wins.
        sources.retain(|id, _| {
            !filters.include.is_empty() || !Language::from_id(id).is_none_or(Language::is_companion)
        });
    }
    diagnostics.retain(|d| d.code != "FKR-MAP-102" || sources.contains_key(&d.subject));
    oversized.retain(|id| sources.contains_key(id));

    let bundled = bundled.lock().map(|v| v.clone()).unwrap_or_default();
    for dir in bundled {
        if let Ok(relative) = dir.strip_prefix(&root_real) {
            diagnostics.push(DiscoveryDiagnostic {
                code: "FKR-MAP-103",
                subject: relative.to_string_lossy().replace('\\', "/"),
                message: "dependencias incluidas en el proyecto: no se indexan".into(),
            });
        }
    }

    let nested = nested.lock().map(|v| v.clone()).unwrap_or_default();
    for dir in nested {
        if let Ok(relative) = dir.strip_prefix(&root_real) {
            diagnostics.push(DiscoveryDiagnostic {
                code: "FKR-MAP-103",
                subject: relative.to_string_lossy().replace('\\', "/"),
                message: "checkout Git anidado omitido (repositorio, worktree o submódulo propio)"
                    .into(),
            });
        }
    }
    diagnostics.sort();
    oversized.sort();
    Ok(Discovery {
        sources: sources.into_values().collect(),
        oversized,
        manifests: manifests.into_values().collect(),
        diagnostics,
    })
}
