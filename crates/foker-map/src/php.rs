//! Structural indexing of PHP with tree-sitter, from PHP 5 scripts without a framework to namespaced PHP 8.
//!
//! - **Confirmed by syntax**: functions, classes, interfaces, traits, enums, methods, constants, `use` and
//!   `include`/`require` with a literal path.
//! - **Heuristic**: functions called without an explicit include, unqualified class names, callbacks given as
//!   strings, view names (Laravel, CodeIgniter) and includes whose path is only partly literal.
//! - **Not resolved**: paths computed at run time, magic methods, containers and facades.
//!
//! HTML and JavaScript inside the file are indexed too: see [`crate::web`].

use std::collections::{BTreeMap, BTreeSet, HashMap};

use tree_sitter::Node;

use crate::parse::{
    ExportEntry, Exported, Heritage, Import, ImportBinding, ImportKind, Imported, MAX_DOC_CHARS,
    MAX_SIGNATURE_CHARS, Relation, Symbol, SymbolKind, collapse, named_children, range_of, tidy,
    truncate,
};

/// Functions that receive the name of another function as a string.
const CALLBACK_TAKERS: [&str; 14] = [
    "add_action",
    "add_filter",
    "add_shortcode",
    "add_menu_page",
    "add_submenu_page",
    "register_activation_hook",
    "register_deactivation_hook",
    "register_shutdown_function",
    "spl_autoload_register",
    "set_error_handler",
    "call_user_func",
    "call_user_func_array",
    "array_map",
    "usort",
];

/// Names that look like classes in type position but are part of the language.
const BUILTIN_TYPES: [&str; 19] = [
    "self", "static", "parent", "int", "integer", "float", "double", "string", "bool", "boolean",
    "array", "object", "callable", "iterable", "void", "null", "mixed", "never", "false",
];

/// What [`extract`] returns: symbols, imports, exports and references to imported names.
pub(crate) type Extracted = (
    Vec<Symbol>,
    Vec<Import>,
    Vec<ExportEntry>,
    BTreeMap<String, u32>,
);

/// Extracts symbols, references and includes from a PHP tree.
pub(crate) fn extract<'a>(root: Node<'a>, src: &'a [u8]) -> Extracted {
    let mut x = Extractor {
        src,
        symbols: Vec::new(),
        imports: Vec::new(),
        name_counts: HashMap::new(),
        namespace: String::new(),
        uses: HashMap::new(),
        classes: BTreeMap::new(),
        functions: BTreeMap::new(),
        others: BTreeMap::new(),
    };
    x.walk(root);
    x.finish()
}

struct Extractor<'a> {
    src: &'a [u8],
    symbols: Vec<Symbol>,
    imports: Vec<Import>,
    name_counts: HashMap<String, u32>,
    namespace: String,
    /// Lowercase alias → fully qualified name.
    uses: HashMap<String, String>,
    /// Fully qualified class → (first line, references).
    classes: BTreeMap<String, (u32, u32)>,
    /// Function → (first line, references).
    functions: BTreeMap<String, (u32, u32)>,
    /// Includes and views: specifier → (line, form).
    others: BTreeMap<String, (u32, ImportKind)>,
}

fn line_of(node: Node) -> u32 {
    u32::try_from(node.start_position().row).unwrap_or(u32::MAX)
}

/// Last segment of a class name.
pub(crate) fn short(name: &str) -> &str {
    name.rsplit('\\').next().unwrap_or(name)
}

impl<'a> Extractor<'a> {
    fn text(&self, node: Node) -> &'a str {
        node.utf8_text(self.src).unwrap_or("")
    }

    fn doc(&self, node: Node) -> Option<String> {
        let prev = node.prev_named_sibling()?;
        if prev.kind() != "comment" || prev.end_position().row + 1 < node.start_position().row {
            return None;
        }
        let body = self.text(prev);
        let body = body.strip_prefix("/**")?.trim_end_matches("*/");
        let paragraph: Vec<&str> = body
            .lines()
            .map(|l| l.trim().trim_start_matches('*').trim())
            .skip_while(|l| l.is_empty())
            .take_while(|l| !l.is_empty() && !l.starts_with('@'))
            .collect();
        (!paragraph.is_empty()).then(|| truncate(collapse(&paragraph.join(" ")), MAX_DOC_CHARS))
    }

    fn header(&self, node: Node) -> String {
        let end = node
            .child_by_field_name("body")
            .map_or(node.end_byte(), |b| b.start_byte());
        // Attributes are not part of the signature.
        let start = node
            .child_by_field_name("attributes")
            .map_or(node.start_byte(), |a| a.end_byte());
        let raw = std::str::from_utf8(&self.src[start..end.max(start)]).unwrap_or("");
        truncate(
            tidy(&collapse(raw))
                .trim_end_matches([' ', '{', ';'])
                .to_owned(),
            MAX_SIGNATURE_CHARS,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn push(
        &mut self,
        node: Node,
        name: &str,
        kind: SymbolKind,
        parent: Option<&str>,
        signature: String,
        exported: Exported,
        tags: Vec<String>,
        heritage: Vec<Heritage>,
    ) -> String {
        let base = match parent {
            Some(p) => format!("{p}.{name}"),
            None => name.to_owned(),
        };
        let count = self.name_counts.entry(base.clone()).or_insert(0);
        *count += 1;
        let qualified = if *count == 1 {
            base
        } else {
            format!("{base}~{count}")
        };
        self.symbols.push(Symbol {
            qualified: qualified.clone(),
            name: name.to_owned(),
            kind,
            tags,
            heritage,
            exported,
            signature,
            doc: self.doc(node),
            range: range_of(node),
            parent: parent.map(String::from),
        });
        qualified
    }

    /// Fully qualified name of a class as written in the source.
    fn class_name(&self, written: &str) -> String {
        if let Some(absolute) = written.strip_prefix('\\') {
            return absolute.to_owned();
        }
        let (first, rest) = written.split_once('\\').unwrap_or((written, ""));
        if let Some(full) = self.uses.get(&first.to_ascii_lowercase()) {
            return if rest.is_empty() {
                full.clone()
            } else {
                format!("{full}\\{rest}")
            };
        }
        if self.namespace.is_empty() {
            written.to_owned()
        } else {
            format!("{}\\{written}", self.namespace)
        }
    }

    fn class_ref(&mut self, node: Node) {
        if !matches!(node.kind(), "name" | "qualified_name" | "relative_name") {
            return;
        }
        let written = self.text(node);
        if BUILTIN_TYPES.contains(&written.to_ascii_lowercase().as_str()) {
            return;
        }
        let name = self.class_name(written);
        self.classes.entry(name).or_insert((line_of(node), 0)).1 += 1;
    }

    fn heritage(&mut self, node: Node) -> Vec<Heritage> {
        let mut out = Vec::new();
        for child in named_children(node) {
            let relation = match child.kind() {
                "base_clause" => Relation::Extends,
                "class_interface_clause" => Relation::Implements,
                _ => continue,
            };
            for name in named_children(child) {
                self.class_ref(name);
                out.push(Heritage {
                    relation,
                    name: short(self.text(name)).to_owned(),
                });
            }
        }
        out.sort();
        out.dedup();
        out
    }

    fn note(&mut self, node: Node, specifier: String, kind: ImportKind) {
        self.others
            .entry(specifier)
            .or_insert((line_of(node), kind));
    }

    /// Literal parts of a path expression; an unknown part becomes `*`.
    fn path_expr(&self, node: Node, depth: u8, out: &mut String) {
        if depth > 16 {
            out.push('*');
            return;
        }
        match node.kind() {
            "string" => out.push_str(self.text(node).trim_matches('\'')),
            "encapsed_string" => {
                for part in named_children(node) {
                    match part.kind() {
                        "string_content" | "escape_sequence" => out.push_str(self.text(part)),
                        _ => out.push('*'),
                    }
                }
            }
            "parenthesized_expression" => {
                for part in named_children(node) {
                    self.path_expr(part, depth + 1, out);
                }
            }
            "binary_expression" => {
                for field in ["left", "right"] {
                    if let Some(part) = node.child_by_field_name(field) {
                        self.path_expr(part, depth + 1, out);
                    }
                }
            }
            "name" if self.text(node) == "__DIR__" => out.push_str("./"),
            "function_call_expression" => {
                let text: String = self
                    .text(node)
                    .chars()
                    .filter(|c| !c.is_whitespace())
                    .collect();
                let text = text.to_ascii_lowercase();
                let ups = text.matches("dirname(").count();
                if ups > 0 && (text.contains("__file__") || text.contains("__dir__")) {
                    let ups = if text.contains("__file__") {
                        ups - 1
                    } else {
                        ups
                    };
                    out.push_str("./");
                    out.push_str(&"../".repeat(ups));
                } else {
                    out.push('*');
                }
            }
            _ => out.push('*'),
        }
    }

    fn include(&mut self, node: Node) {
        let Some(expr) = named_children(node).first().copied() else {
            return;
        };
        let mut path = String::new();
        self.path_expr(expr, 0, &mut path);
        // `__DIR__ . '/x.php'` leaves `.//x.php`.
        while path.contains("//") {
            path = path.replace("//", "/");
        }
        // A constant such as ROOT_PATH in front of a literal: any directory.
        let literal: usize = path.chars().filter(|c| c.is_alphanumeric()).count();
        if literal >= 3 {
            self.note(node, path, ImportKind::Require);
        }
    }

    fn string_value(&self, node: Node) -> Option<&'a str> {
        let node = if node.kind() == "argument" {
            named_children(node).last().copied()?
        } else {
            node
        };
        match node.kind() {
            "string" => Some(self.text(node).trim_matches('\'')),
            "encapsed_string" if named_children(node).len() <= 1 => {
                Some(self.text(node).trim_matches('"'))
            }
            _ => None,
        }
    }

    fn call(&mut self, node: Node) {
        let Some(function) = node.child_by_field_name("function") else {
            return;
        };
        if !matches!(function.kind(), "name" | "qualified_name") {
            return;
        }
        let name = short(self.text(function)).to_owned();
        let args: Vec<&str> = node
            .child_by_field_name("arguments")
            .map(|a| {
                named_children(a)
                    .into_iter()
                    .filter_map(|n| self.string_value(n))
                    .collect()
            })
            .unwrap_or_default();
        let lower = name.to_ascii_lowercase();
        if lower == "define"
            && let Some(constant) = args.first()
            && !constant.is_empty()
            && !constant.contains('#')
        {
            let signature = format!("define('{constant}', …)");
            self.push(
                node,
                constant,
                SymbolKind::Variable,
                None,
                signature,
                Exported::Named,
                Vec::new(),
                Vec::new(),
            );
            return;
        }
        if CALLBACK_TAKERS.contains(&lower.as_str()) {
            for arg in &args {
                if is_ident(arg) {
                    self.functions
                        .entry((*arg).to_owned())
                        .or_insert((line_of(node), 0))
                        .1 += 1;
                }
            }
        }
        if matches!(lower.as_str(), "view" | "render" | "get_template_part")
            && let Some(view) = args.first()
        {
            self.note(node, format!("view:{view}"), ImportKind::Dynamic);
        }
        self.functions
            .entry(name)
            .or_insert((line_of(function), 0))
            .1 += 1;
    }

    /// `$this->load->view('x')`, `->render('x')`, `View::make('x')`, `$this->load->model('X')`.
    fn member_call(&mut self, node: Node) {
        let Some(name) = node.child_by_field_name("name") else {
            return;
        };
        let method = self.text(name);
        let prefix = match method {
            "view" | "render" | "make" => "view:",
            "model" | "library" | "helper" => "ci:",
            _ => return,
        };
        let first = node
            .child_by_field_name("arguments")
            .and_then(|a| named_children(a).into_iter().next())
            .and_then(|a| self.string_value(a));
        if let Some(value) = first.filter(|v| !v.is_empty() && !v.contains(char::is_whitespace)) {
            self.note(node, format!("{prefix}{value}"), ImportKind::Dynamic);
        }
    }

    fn use_clauses(&mut self, node: Node) {
        let is_class = node.child_by_field_name("type").is_none();
        let prefix = named_children(node)
            .iter()
            .find(|c| c.kind() == "namespace_name")
            .map(|n| self.text(*n).to_owned());
        let mut clauses = named_children(node);
        if let Some(group) = node.child_by_field_name("body") {
            clauses = named_children(group);
        }
        for clause in clauses {
            if clause.kind() != "namespace_use_clause" {
                continue;
            }
            let Some(target) = named_children(clause)
                .into_iter()
                .find(|n| matches!(n.kind(), "name" | "qualified_name"))
            else {
                continue;
            };
            let mut full = self.text(target).trim_start_matches('\\').to_owned();
            if let Some(prefix) = &prefix {
                full = format!("{}\\{full}", prefix.trim_start_matches('\\'));
            }
            if !is_class {
                self.functions
                    .entry(short(&full).to_owned())
                    .or_insert((line_of(clause), 0));
                continue;
            }
            let alias = clause
                .child_by_field_name("alias")
                .map_or_else(|| short(&full).to_owned(), |a| self.text(a).to_owned());
            self.uses.insert(alias.to_ascii_lowercase(), full.clone());
            self.classes.entry(full).or_insert((line_of(clause), 0));
        }
    }

    /// Iterative: a concatenation of thousands of strings nests as deep as it is long.
    fn walk(&mut self, root: Node<'a>) {
        let mut stack: Vec<(Node, Option<String>)> = vec![(root, None)];
        while let Some((node, parent)) = stack.pop() {
            let Some(owner) = self.visit(node, parent.as_deref()) else {
                continue;
            };
            for child in named_children(node).into_iter().rev() {
                stack.push((child, owner.clone()));
            }
        }
    }

    /// Records one node. `None`: do not enter it; `Some(owner)`: enter it with that containing class.
    fn visit(&mut self, node: Node, parent: Option<&str>) -> Option<Option<String>> {
        let mut owner: Option<String> = parent.map(String::from);
        match node.kind() {
            "namespace_definition" => {
                if let Some(name) = node.child_by_field_name("name") {
                    self.namespace = self.text(name).to_owned();
                    let signature = format!("namespace {}", self.namespace);
                    let name = self.namespace.clone();
                    self.push(
                        node,
                        &name,
                        SymbolKind::Namespace,
                        None,
                        signature,
                        Exported::None,
                        Vec::new(),
                        Vec::new(),
                    );
                }
            }
            "namespace_use_declaration" => {
                self.use_clauses(node);
                return None;
            }
            "class_declaration"
            | "interface_declaration"
            | "trait_declaration"
            | "enum_declaration" => {
                let kind = match node.kind() {
                    "interface_declaration" => SymbolKind::Interface,
                    "trait_declaration" => SymbolKind::Trait,
                    "enum_declaration" => SymbolKind::Enum,
                    _ => SymbolKind::Class,
                };
                if let Some(name) = node.child_by_field_name("name") {
                    let name = self.text(name);
                    let heritage = self.heritage(node);
                    let signature = self.header(node);
                    owner = Some(self.push(
                        node,
                        name,
                        kind,
                        None,
                        signature,
                        Exported::Named,
                        Vec::new(),
                        heritage,
                    ));
                }
            }
            "function_definition" => {
                if let Some(name) = node.child_by_field_name("name") {
                    let name = self.text(name);
                    let signature = self.header(node);
                    self.push(
                        node,
                        name,
                        SymbolKind::Function,
                        None,
                        signature,
                        Exported::Named,
                        Vec::new(),
                        Vec::new(),
                    );
                }
            }
            "method_declaration" => {
                if let (Some(name), Some(class)) = (node.child_by_field_name("name"), parent) {
                    let name = self.text(name);
                    let hidden = named_children(node)
                        .iter()
                        .any(|c| c.kind() == "visibility_modifier" && self.text(*c) != "public");
                    let test = name.starts_with("test")
                        && (class.ends_with("Test") || class.ends_with("TestCase"));
                    let tags = if test {
                        vec!["test_case".to_owned()]
                    } else {
                        Vec::new()
                    };
                    let signature = self.header(node);
                    self.push(
                        node,
                        name,
                        SymbolKind::Method,
                        Some(class),
                        signature,
                        if hidden {
                            Exported::None
                        } else {
                            Exported::Named
                        },
                        tags,
                        Vec::new(),
                    );
                }
            }
            "property_declaration" | "const_declaration" => {
                for child in named_children(node) {
                    let name = match child.kind() {
                        "property_element" => child.child_by_field_name("name"),
                        "const_element" => named_children(child).first().copied(),
                        _ => None,
                    };
                    let Some(name) = name else { continue };
                    let name = self.text(name);
                    let line = self.text(node);
                    let signature = truncate(
                        collapse(line.split('=').next().unwrap_or(line))
                            .trim_end_matches(';')
                            .to_owned(),
                        MAX_SIGNATURE_CHARS,
                    );
                    let kind = if child.kind() == "property_element" {
                        SymbolKind::Property
                    } else {
                        SymbolKind::Variable
                    };
                    let exported = if parent.is_none() {
                        Exported::Named
                    } else {
                        Exported::None
                    };
                    self.push(
                        node,
                        name,
                        kind,
                        parent,
                        signature,
                        exported,
                        Vec::new(),
                        Vec::new(),
                    );
                }
            }
            "include_expression"
            | "include_once_expression"
            | "require_expression"
            | "require_once_expression" => self.include(node),
            "function_call_expression" => self.call(node),
            "member_call_expression" | "scoped_call_expression" => {
                self.member_call(node);
                if let Some(scope) = node.child_by_field_name("scope") {
                    self.class_ref(scope);
                }
            }
            "object_creation_expression" | "class_constant_access_expression" | "named_type" => {
                if let Some(first) = named_children(node).first() {
                    self.class_ref(*first);
                }
            }
            "use_declaration" => {
                for name in named_children(node) {
                    self.class_ref(name);
                }
            }
            "string" => {
                // 'UserController@index' in older Laravel routes.
                let value = self.text(node).trim_matches('\'');
                if let Some((class, method)) = value.split_once('@')
                    && class.ends_with("Controller")
                    && is_ident(method)
                {
                    let class = short(class).to_owned();
                    self.classes.entry(class).or_insert((line_of(node), 0)).1 += 1;
                }
                return None;
            }
            _ => {}
        }
        Some(owner)
    }

    fn finish(self) -> Extracted {
        let mut refs = BTreeMap::new();
        let mut imports = self.imports;
        let declared: BTreeSet<String> = self
            .symbols
            .iter()
            .filter(|s| s.parent.is_none())
            .map(|s| s.name.to_ascii_lowercase())
            .collect();
        let mut named = |specifier: String, name: &str, (line, count): (u32, u32)| {
            if count > 0 {
                refs.insert(specifier.clone(), count);
            }
            imports.push(Import {
                specifier: specifier.clone(),
                kind: ImportKind::Static,
                type_only: false,
                bindings: vec![ImportBinding {
                    imported: Imported::Named(name.to_owned()),
                    local: Some(specifier),
                    type_only: false,
                }],
                line,
            });
        };
        for (class, at) in &self.classes {
            if !(self.namespace.is_empty() && declared.contains(&class.to_ascii_lowercase())) {
                named(format!("\\{class}"), short(class), *at);
            }
        }
        for (function, at) in &self.functions {
            if !declared.contains(&function.to_ascii_lowercase()) {
                named(format!("{function}()"), function, *at);
            }
        }
        for (specifier, (line, kind)) in self.others {
            imports.push(Import {
                specifier,
                kind,
                type_only: false,
                bindings: Vec::new(),
                line,
            });
        }
        imports.sort_by(|a, b| (a.line, &a.specifier).cmp(&(b.line, &b.specifier)));
        (self.symbols, imports, Vec::new(), refs)
    }
}

fn is_ident(text: &str) -> bool {
    text.chars()
        .next()
        .is_some_and(|c| c.is_alphabetic() || c == '_')
        && text.chars().all(|c| c.is_alphanumeric() || c == '_')
}
