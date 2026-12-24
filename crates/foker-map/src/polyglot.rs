//! Resolution of references that do not follow the rules of Node: includes, PHP classes and functions, Python
//! modules, page links, template names, Java packages and Go modules.
//!
//! Only ids of files that are already in the map are returned, whatever the source says.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;

use serde_json::Value;

use crate::discover::{Candidate, Language};
use crate::parse::{ImportKind, ParsedFile, SymbolKind};
use crate::path::normalize_lexical;
use crate::resolve::Outcome;

/// Files that a partly literal include may point to, at most.
const MAX_MATCHES: usize = 40;

/// Index of the declarations that other languages find by name.
pub(crate) struct PolyglotResolver<'a> {
    sources: &'a BTreeSet<String>,
    /// Lowercase id → id: PHP projects written on Windows mix the case of their paths.
    folded: HashMap<String, &'a str>,
    /// File name → ids, and directory → ids.
    by_name: HashMap<&'a str, Vec<&'a str>>,
    by_dir: HashMap<&'a str, Vec<&'a str>>,
    /// Lowercase qualified class → files.
    classes: HashMap<String, Vec<&'a str>>,
    /// Lowercase simple class → files.
    simple: HashMap<String, Vec<&'a str>>,
    /// Lowercase function → files.
    functions: HashMap<String, Vec<&'a str>>,
    /// Directories that Python treats as roots.
    python_roots: Vec<String>,
    /// `(directory, module path)` of every `go.mod`.
    go_modules: Vec<(String, String)>,
    /// `(directory, package)` of every `pubspec.yaml`.
    dart_packages: Vec<(String, String)>,
}

fn dir_of(id: &str) -> &str {
    id.rsplit_once('/').map_or("", |(d, _)| d)
}

fn base_of(id: &str) -> &str {
    id.rsplit('/').next().unwrap_or(id)
}

fn join(dir: &str, rest: &str) -> Option<String> {
    let joined = if dir.is_empty() {
        rest.to_owned()
    } else {
        format!("{dir}/{rest}")
    };
    normalize_lexical(&joined).ok()
}

/// First value of a top-level key in a manifest with one key per line.
fn line_value(manifest: &Candidate, key: &str) -> Option<String> {
    let text = fs::read_to_string(&manifest.path).ok()?;
    text.lines()
        .find_map(|l| l.strip_prefix(key))
        .map(|v| v.trim().trim_matches(['"', '\'']).to_owned())
        .filter(|v| !v.is_empty())
}

impl<'a> PolyglotResolver<'a> {
    pub(crate) fn new(
        sources: &'a BTreeSet<String>,
        manifests: &[Candidate],
        parsed: &'a BTreeMap<String, ParsedFile>,
    ) -> Self {
        let mut classes: HashMap<String, Vec<&str>> = HashMap::new();
        let mut simple: HashMap<String, Vec<&str>> = HashMap::new();
        let mut functions: HashMap<String, Vec<&str>> = HashMap::new();
        for (id, file) in parsed {
            if Language::from_id(id) != Some(Language::Php) {
                continue;
            }
            let mut namespace = "";
            for symbol in file.symbols.iter().filter(|s| s.parent.is_none()) {
                let name = symbol.name.to_ascii_lowercase();
                match symbol.kind {
                    SymbolKind::Namespace => namespace = &symbol.name,
                    SymbolKind::Function => functions.entry(name).or_default().push(id),
                    SymbolKind::Class
                    | SymbolKind::Interface
                    | SymbolKind::Trait
                    | SymbolKind::Enum => {
                        let full = if namespace.is_empty() {
                            name.clone()
                        } else {
                            format!("{}\\{name}", namespace.to_ascii_lowercase())
                        };
                        classes.entry(full).or_default().push(id);
                        simple.entry(name).or_default().push(id);
                    }
                    _ => {}
                }
            }
        }
        for files in classes
            .values_mut()
            .chain(simple.values_mut())
            .chain(functions.values_mut())
        {
            files.dedup();
        }
        let mut python_roots = BTreeSet::from([String::new(), "src".to_owned()]);
        for id in sources {
            // The directory of `manage.py`, or the one that contains a top-level package.
            if id == "manage.py" || id.ends_with("/manage.py") {
                python_roots.insert(dir_of(id).to_owned());
            }
            if let Some(package) = id.strip_suffix("/__init__.py") {
                let above = dir_of(package);
                if !sources.contains(&format!("{above}/__init__.py")) {
                    python_roots.insert(above.to_owned());
                }
            }
        }
        let named = |file: &str, key: &str| {
            manifests
                .iter()
                .filter(|m| m.id.rsplit('/').next() == Some(file))
                .filter_map(|m| Some((dir_of(&m.id).to_owned(), line_value(m, key)?)))
                .collect()
        };
        let mut by_name: HashMap<&str, Vec<&str>> = HashMap::new();
        let mut by_dir: HashMap<&str, Vec<&str>> = HashMap::new();
        for id in sources {
            by_name.entry(base_of(id)).or_default().push(id);
            by_dir.entry(dir_of(id)).or_default().push(id);
        }
        PolyglotResolver {
            sources,
            by_name,
            by_dir,
            folded: sources
                .iter()
                .map(|id| (id.to_lowercase(), id.as_str()))
                .collect(),
            classes,
            simple,
            functions,
            python_roots: python_roots.into_iter().collect(),
            go_modules: named("go.mod", "module "),
            dart_packages: named("pubspec.yaml", "name:"),
        }
    }

    fn file(&self, id: &str) -> Option<String> {
        if self.sources.contains(id) {
            return Some(id.to_owned());
        }
        self.folded
            .get(&id.to_lowercase())
            .map(|id| (*id).to_owned())
    }

    /// Directories where a relative path may start: next to the importer, the root, and every directory between.
    /// PHP resolves a relative include from the entry script, and a script in a page is relative to the page.
    fn bases<'b>(&self, importer: &'b str) -> Vec<&'b str> {
        let mut out = vec![dir_of(importer), ""];
        let mut dir = dir_of(importer);
        while !dir.is_empty() {
            dir = dir_of(dir);
            if !out.contains(&dir) {
                out.push(dir);
            }
        }
        out
    }

    fn path(&self, importer: &str, target: &str, index: &[&str]) -> Option<String> {
        let relative = target.trim_start_matches('/');
        let bases = if target.starts_with("./") || target.starts_with("../") {
            vec![dir_of(importer)]
        } else if target.starts_with('/') {
            let mut bases = self.bases(importer);
            bases.retain(|b| !b.is_empty());
            bases.insert(0, "");
            bases
        } else {
            self.bases(importer)
        };
        for base in bases {
            let Some(id) = join(base, relative) else {
                continue;
            };
            if let Some(found) = self.file(&id) {
                return Some(found);
            }
            for name in index {
                if let Some(found) = join(&id, name).and_then(|id| self.file(&id)) {
                    return Some(found);
                }
            }
        }
        None
    }

    fn likely(files: Vec<String>) -> Outcome {
        if files.is_empty() {
            Outcome::NotSource(String::new())
        } else {
            Outcome::Likely(files)
        }
    }

    fn by_name(files: Option<&Vec<&str>>) -> Vec<String> {
        // Several files that declare the same name are alternatives: all of them, if they are few.
        files
            .filter(|f| f.len() <= 3)
            .map(|f| f.iter().map(|id| (*id).to_owned()).collect())
            .unwrap_or_default()
    }

    fn php_class(&self, name: &str) -> Outcome {
        let lower = name.to_ascii_lowercase();
        if let Some([only]) = self.classes.get(&lower).map(Vec::as_slice) {
            return Outcome::File((*only).to_owned());
        }
        let exact = Self::by_name(self.classes.get(&lower));
        if !exact.is_empty() {
            return Outcome::Likely(exact);
        }
        // `'UserController@index'` and code without namespaces that uses one elsewhere.
        if name.contains('\\') {
            return Outcome::NotSource(String::new());
        }
        Self::likely(Self::by_name(self.simple.get(&lower)))
    }

    /// `pages/*.php`: every file that fits. A pattern that starts with `*` matches in any directory.
    fn include_pattern(&self, importer: &str, pattern: &str) -> Vec<String> {
        let matches = |id: &str, pattern: &str| {
            let mut rest = id;
            let mut parts = pattern.split('*').peekable();
            let first = parts.next().unwrap_or("");
            let Some(after) = rest.strip_prefix(first) else {
                return false;
            };
            rest = after;
            while let Some(part) = parts.next() {
                if parts.peek().is_none() {
                    return rest.ends_with(part);
                }
                let Some(at) = rest.find(part) else {
                    return false;
                };
                rest = &rest[at + part.len()..];
            }
            rest.is_empty()
        };
        let patterns: Vec<String> = if pattern.starts_with('*') {
            vec![pattern.to_owned()]
        } else {
            // `*` is not a valid path segment on Windows: keep it out of the normalization.
            let bases = if pattern.starts_with("./") || pattern.starts_with("../") {
                vec![dir_of(importer)]
            } else {
                self.bases(importer)
            };
            bases
                .into_iter()
                .filter_map(|base| {
                    let (literal, rest) = pattern.split_once('*')?;
                    let (dir, name) = literal.rsplit_once('/').unwrap_or(("", literal));
                    let dir = if dir.is_empty() || dir == "." {
                        base.to_owned()
                    } else {
                        join(base, dir)?
                    };
                    let slash = if dir.is_empty() { "" } else { "/" };
                    Some(format!("{dir}{slash}{name}*{rest}"))
                })
                .collect()
        };
        for pattern in patterns {
            let found: Vec<String> = self
                .sources
                .iter()
                .filter(|id| id.as_str() != importer && matches(id, &pattern))
                .cloned()
                .collect();
            if !found.is_empty() {
                // Too many candidates say nothing.
                return if found.len() > MAX_MATCHES {
                    Vec::new()
                } else {
                    found
                };
            }
        }
        Vec::new()
    }

    /// Files whose name is the last segment of `path`.
    fn named(&self, path: &str) -> impl Iterator<Item = &'a str> {
        self.by_name
            .get(base_of(path))
            .into_iter()
            .flatten()
            .copied()
    }

    fn view(&self, importer: &str, name: &str) -> Vec<String> {
        // `shop::orders.index` names a package.
        let name = name.rsplit("::").next().unwrap_or(name);
        let dotted = name.replace('.', "/");
        let mut suffixes = vec![
            format!("{dotted}.blade.php"),
            format!("{dotted}.php"),
            name.to_owned(),
        ];
        suffixes.extend(
            [
                ".php",
                ".html",
                ".twig",
                ".html.twig",
                ".erb",
                ".html.erb",
                ".tpl",
                ".phtml",
            ]
            .iter()
            .map(|ext| format!("{name}{ext}")),
        );
        if let Some(found) = self.path(importer, name, &[]) {
            return vec![found];
        }
        for suffix in suffixes {
            let tail = format!("/{suffix}");
            let found: Vec<String> = self
                .named(&suffix)
                .filter(|id| {
                    let template_dir = ["views/", "templates/", "template/", "layouts/"]
                        .iter()
                        .any(|d| id.contains(d));
                    template_dir && id.ends_with(&tail)
                })
                .map(String::from)
                .collect();
            if (1..=3).contains(&found.len()) {
                return found;
            }
        }
        Vec::new()
    }

    fn python_module(&self, importer: &str, module: &str) -> Option<String> {
        let dots = module.chars().take_while(|c| *c == '.').count();
        let path = module[dots..].replace('.', "/");
        let roots: Vec<String> = if dots > 0 {
            let mut dir = dir_of(importer);
            for _ in 1..dots {
                dir = dir_of(dir);
            }
            vec![dir.to_owned()]
        } else {
            let mut roots = self.python_roots.clone();
            roots.push(dir_of(importer).to_owned());
            roots
        };
        roots.iter().find_map(|root| {
            if path.is_empty() {
                return self.file(&join(root, "__init__.py")?);
            }
            [
                format!("{path}.py"),
                format!("{path}/__init__.py"),
                format!("{path}.pyi"),
            ]
            .iter()
            .find_map(|p| join(root, p).filter(|id| self.sources.contains(id)))
        })
    }

    fn python(&self, importer: &str, specifier: &str) -> Outcome {
        let (module, name) = specifier.split_once(':').unwrap_or((specifier, ""));
        let relative = module.starts_with('.');
        if !name.is_empty() {
            let submodule = if module.ends_with('.') {
                format!("{module}{name}")
            } else {
                format!("{module}.{name}")
            };
            if let Some(file) = self.python_module(importer, &submodule) {
                return Outcome::File(file);
            }
        }
        match self.python_module(importer, module) {
            Some(file) => Outcome::File(file),
            None if relative => Outcome::Unresolved("módulo no encontrado".into()),
            None => Outcome::NotSource(String::new()),
        }
    }

    /// Longest prefix of a dotted path that names a file: `a.b.C.method` → `a/b/C.java`.
    fn dotted(&self, path: &str, extensions: &[&str]) -> Vec<String> {
        let mut parts: Vec<&str> = path.split('.').filter(|p| !p.is_empty()).collect();
        while parts.len() > 1 {
            for ext in extensions {
                let tail = format!("{}.{ext}", parts.join("/"));
                let nested = format!("/{tail}");
                let found: Vec<String> = self
                    .named(&tail)
                    .filter(|id| *id == tail || id.ends_with(&nested))
                    .take(4)
                    .map(String::from)
                    .collect();
                if (1..=3).contains(&found.len()) {
                    return found;
                }
            }
            parts.pop();
        }
        Vec::new()
    }

    /// Resolves the reference `specifier` of `importer`.
    pub(crate) fn resolve(&self, importer: &str, specifier: &str, kind: ImportKind) -> Outcome {
        const PAGES: [&str; 3] = ["index.php", "index.html", "index.htm"];
        if let Some(url) = specifier.strip_prefix("url:") {
            let target = url.split(['?', '#']).next().unwrap_or("");
            if target.is_empty() || target == "/" {
                return Outcome::NotSource(String::new());
            }
            return Self::likely(self.path(importer, target, &PAGES).into_iter().collect());
        }
        if let Some(view) = specifier.strip_prefix("view:") {
            return Self::likely(self.view(importer, view));
        }
        if let Some(name) = specifier.strip_prefix("ci:") {
            let file = name.rsplit('/').next().unwrap_or(name).to_lowercase();
            let found = self
                .folded
                .iter()
                .filter(|(id, _)| {
                    ["models/", "libraries/", "helpers/"]
                        .iter()
                        .any(|d| id.contains(d))
                        && (id.ends_with(&format!("/{file}.php"))
                            || id.ends_with(&format!("/{file}_helper.php")))
                })
                .map(|(_, id)| (*id).to_owned())
                .collect::<BTreeSet<_>>();
            return Self::likely(if found.len() <= 3 {
                found.into_iter().collect()
            } else {
                Vec::new()
            });
        }
        match Language::from_id(importer) {
            Some(Language::Php) => {
                if let Some(class) = specifier.strip_prefix('\\') {
                    self.php_class(class)
                } else if let Some(function) = specifier.strip_suffix("()") {
                    Self::likely(Self::by_name(
                        self.functions.get(&function.to_ascii_lowercase()),
                    ))
                } else if specifier.contains('*') {
                    match self.include_pattern(importer, specifier) {
                        files if files.is_empty() => {
                            Outcome::NotSource("include con ruta variable".into())
                        }
                        files => Outcome::Likely(files),
                    }
                } else {
                    match self.path(importer, specifier, &[]) {
                        Some(file) => Outcome::File(file),
                        // `require 'vendor/autoload.php'` is not part of the project.
                        None if specifier.contains("vendor/") => {
                            Outcome::NotSource(specifier.to_owned())
                        }
                        None if kind == ImportKind::Require => {
                            Outcome::Unresolved("archivo incluido no encontrado".into())
                        }
                        None => Outcome::NotSource(String::new()),
                    }
                }
            }
            Some(Language::Python) => match specifier.strip_prefix("str:") {
                Some(path) => {
                    let file = self.python_module(importer, path).or_else(|| {
                        path.rsplit_once('.')
                            .and_then(|(module, _)| self.python_module(importer, module))
                    });
                    Self::likely(file.into_iter().collect())
                }
                None => self.python(importer, specifier),
            },
            _ => self.outline(importer, specifier),
        }
    }

    fn outline(&self, importer: &str, specifier: &str) -> Outcome {
        let (scheme, target) = specifier.split_once(':').unwrap_or(("", specifier));
        let files: Vec<String> = match scheme {
            "java" => self.dotted(target, &["java", "kt"]),
            "go" => self
                .go_modules
                .iter()
                .find_map(|(dir, module)| {
                    let inside = target.strip_prefix(module.as_str())?;
                    let package = join(dir, inside.trim_start_matches('/')).unwrap_or_default();
                    // A Go import names a directory.
                    let files: Vec<String> = self
                        .by_dir
                        .get(package.as_str())
                        .into_iter()
                        .flatten()
                        .filter(|id| id.ends_with(".go") && !id.ends_with("_test.go"))
                        .take(MAX_MATCHES)
                        .map(|id| (*id).to_owned())
                        .collect();
                    Some(files)
                })
                .unwrap_or_default(),
            "dart" => match target.strip_prefix("package:") {
                Some(rest) => self
                    .dart_packages
                    .iter()
                    .find_map(|(dir, name)| {
                        let path = rest.strip_prefix(name.as_str())?.strip_prefix('/')?;
                        self.file(&join(dir, &format!("lib/{path}"))?)
                    })
                    .into_iter()
                    .collect(),
                None => self.path(importer, target, &[]).into_iter().collect(),
            },
            "rb" => {
                let path = format!("{}.rb", target.trim_end_matches(".rb"));
                self.path(importer, &path, &[])
                    .or_else(|| self.file(&format!("lib/{path}")))
                    .into_iter()
                    .collect()
            }
            _ => Vec::new(),
        };
        Self::likely(files)
    }
}

/// Name of the project in `composer.json`, `pyproject.toml` or `go.mod`, when there is no `package.json`.
pub(crate) fn manifest_name(manifests: &[Candidate]) -> Option<String> {
    let root = |file: &str| manifests.iter().find(|m| m.id == file);
    if let Some(manifest) = root("composer.json")
        && let Ok(bytes) = fs::read(&manifest.path)
        && let Ok(json) = serde_json::from_slice::<Value>(&bytes)
        && let Some(name) = json.get("name").and_then(Value::as_str)
    {
        return Some(name.to_owned());
    }
    root("go.mod").and_then(|m| line_value(m, "module "))
}
