//! Structural indexing of Python with tree-sitter: functions, classes, methods, module constants and imports.
//!
//! Not resolved: `importlib`, `sys.path` changes, monkey patching and imports decided at run time.

use std::collections::{BTreeMap, HashMap, HashSet};

use tree_sitter::Node;

use crate::parse::{
    Exported, Heritage, Import, ImportBinding, ImportKind, Imported, MAX_DOC_CHARS,
    MAX_SIGNATURE_CHARS, Relation, Symbol, SymbolKind, collapse, named_children, range_of, tidy,
    truncate,
};
use crate::php::Extracted;

/// Extracts symbols, imports and references from a Python tree.
pub(crate) fn extract(root: Node, src: &[u8]) -> Extracted {
    let mut x = Extractor {
        src,
        symbols: Vec::new(),
        imports: Vec::new(),
        name_counts: HashMap::new(),
    };
    x.block(root, None);
    x.nested_imports(root);
    let refs = x.count_refs(root);
    (x.symbols, x.imports, Vec::new(), refs)
}

struct Extractor<'a> {
    src: &'a [u8],
    symbols: Vec<Symbol>,
    imports: Vec<Import>,
    name_counts: HashMap<String, u32>,
}

fn line_of(node: Node) -> u32 {
    u32::try_from(node.start_position().row).unwrap_or(u32::MAX)
}

impl<'a> Extractor<'a> {
    fn text(&self, node: Node) -> &'a str {
        node.utf8_text(self.src).unwrap_or("")
    }

    fn doc(&self, node: Node) -> Option<String> {
        let first = named_children(node.child_by_field_name("body")?)
            .first()
            .copied()?;
        let string = named_children(first).first().copied()?;
        if first.kind() != "expression_statement" || string.kind() != "string" {
            return None;
        }
        let text = self.text(string).trim_matches(['r', 'u', '"', '\'']);
        let paragraph: Vec<&str> = text
            .lines()
            .map(str::trim)
            .skip_while(|l| l.is_empty())
            .take_while(|l| !l.is_empty())
            .collect();
        (!paragraph.is_empty()).then(|| truncate(collapse(&paragraph.join(" ")), MAX_DOC_CHARS))
    }

    fn block(&mut self, container: Node, parent: Option<&str>) {
        for node in named_children(container) {
            match node.kind() {
                "decorated_definition" => {
                    if let Some(definition) = node.child_by_field_name("definition") {
                        self.definition(node, definition, parent);
                    }
                }
                "function_definition" | "class_definition" => self.definition(node, node, parent),
                "expression_statement" => self.assignment(node, parent),
                // Definitions guarded by `if TYPE_CHECKING:` or `try:`.
                "if_statement" | "try_statement" | "block" | "else_clause" | "except_clause"
                | "with_statement" => self.block(node, parent),
                _ => {}
            }
        }
    }

    fn definition(&mut self, outer: Node, node: Node, parent: Option<&str>) {
        let Some(name) = node.child_by_field_name("name").map(|n| self.text(n)) else {
            return;
        };
        let class = node.kind() == "class_definition";
        let end = node
            .child_by_field_name("body")
            .map_or(node.end_byte(), |b| b.start_byte());
        let raw = std::str::from_utf8(&self.src[node.start_byte()..end]).unwrap_or("");
        // A comment between the header and the body is not part of the signature.
        let raw: Vec<&str> = raw
            .lines()
            .map(|l| {
                if l.trim_start().starts_with('#') {
                    ""
                } else {
                    l
                }
            })
            .collect();
        let signature = truncate(
            tidy(&collapse(&raw.join("\n")))
                .trim_end_matches([' ', ':'])
                .to_owned(),
            MAX_SIGNATURE_CHARS,
        );
        let mut tags = Vec::new();
        if !class && signature.starts_with("async ") {
            tags.push("async".to_owned());
        }
        if !class && name.starts_with("test") {
            tags.push("test_case".to_owned());
        }
        let mut heritage = Vec::new();
        if let Some(bases) = node.child_by_field_name("superclasses") {
            for base in named_children(bases) {
                if matches!(base.kind(), "identifier" | "attribute") {
                    heritage.push(Heritage {
                        relation: Relation::Extends,
                        name: self.text(base).to_owned(),
                    });
                }
            }
            heritage.sort();
            heritage.dedup();
        }
        let kind = match (class, parent.is_some()) {
            (true, _) => SymbolKind::Class,
            (false, true) => SymbolKind::Method,
            (false, false) => SymbolKind::Function,
        };
        let doc = self.doc(node);
        let qualified = self.push(outer, name, kind, parent, signature, tags, heritage, doc);
        if class && let Some(body) = node.child_by_field_name("body") {
            self.block(body, Some(&qualified));
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn push(
        &mut self,
        node: Node,
        name: &str,
        kind: SymbolKind,
        parent: Option<&str>,
        signature: String,
        tags: Vec<String>,
        heritage: Vec<Heritage>,
        doc: Option<String>,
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
            exported: if name.starts_with('_') && !name.starts_with("__") {
                Exported::None
            } else {
                Exported::Named
            },
            signature,
            doc,
            range: range_of(node),
            parent: parent.map(String::from),
        });
        qualified
    }

    /// Module constants and class fields (`urlpatterns = […]`, `name = models.CharField(…)`).
    fn assignment(&mut self, node: Node, parent: Option<&str>) {
        let Some(assignment) = named_children(node)
            .into_iter()
            .find(|n| n.kind() == "assignment")
        else {
            return;
        };
        let Some(left) = assignment
            .child_by_field_name("left")
            .filter(|l| l.kind() == "identifier")
        else {
            return;
        };
        let name = self.text(left);
        let signature = if parent.is_some() {
            // The declaration of a model field is its contract.
            truncate(collapse(self.text(assignment)), 160)
        } else {
            assignment.child_by_field_name("type").map_or_else(
                || name.to_owned(),
                |t| truncate(format!("{name}: {}", collapse(self.text(t))), 160),
            )
        };
        let kind = if parent.is_some() {
            SymbolKind::Property
        } else {
            SymbolKind::Variable
        };
        self.push(
            node,
            name,
            kind,
            parent,
            signature,
            Vec::new(),
            Vec::new(),
            None,
        );
    }

    fn nested_imports(&mut self, root: Node) {
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            match node.kind() {
                "import_statement" => {
                    let mut cursor = node.walk();
                    let names: Vec<Node> =
                        node.children_by_field_name("name", &mut cursor).collect();
                    for name in names {
                        let (module, alias) = self.aliased(name);
                        let local = alias.or_else(|| module.split('.').next().map(String::from));
                        self.imports.push(Import {
                            specifier: module,
                            kind: ImportKind::Static,
                            type_only: false,
                            bindings: vec![ImportBinding {
                                imported: Imported::Namespace,
                                local,
                                type_only: false,
                            }],
                            line: line_of(node),
                        });
                    }
                }
                "import_from_statement" => {
                    let module = node
                        .child_by_field_name("module_name")
                        .map(|m| {
                            self.text(m)
                                .chars()
                                .filter(|c| !c.is_whitespace())
                                .collect::<String>()
                        })
                        .unwrap_or_default();
                    let mut cursor = node.walk();
                    let names: Vec<Node> =
                        node.children_by_field_name("name", &mut cursor).collect();
                    for name in names {
                        let (imported, alias) = self.aliased(name);
                        // `from pkg import x`: `x` may be a submodule or a name; the resolver decides.
                        self.imports.push(Import {
                            specifier: format!("{module}:{imported}"),
                            kind: ImportKind::Static,
                            type_only: false,
                            bindings: vec![ImportBinding {
                                imported: Imported::Named(imported.clone()),
                                local: Some(alias.unwrap_or(imported)),
                                type_only: false,
                            }],
                            line: line_of(node),
                        });
                    }
                    if named_children(node)
                        .iter()
                        .any(|c| c.kind() == "wildcard_import")
                    {
                        self.imports.push(Import {
                            specifier: module,
                            kind: ImportKind::Static,
                            type_only: false,
                            bindings: Vec::new(),
                            line: line_of(node),
                        });
                    }
                }
                // `include("shop.urls")` in Django and `render(request, "shop/list.html")`.
                "string" => {
                    let value = self.text(node).trim_matches(['"', '\'']);
                    let dotted = value.contains('.')
                        && !value.contains('/')
                        && value.split('.').all(|p| {
                            !p.is_empty() && p.chars().all(|c| c.is_alphanumeric() || c == '_')
                        });
                    let template = value.ends_with(".html") || value.ends_with(".jinja2");
                    if template || dotted {
                        self.imports.push(Import {
                            specifier: if template {
                                format!("view:{value}")
                            } else {
                                format!("str:{value}")
                            },
                            kind: ImportKind::Dynamic,
                            type_only: false,
                            bindings: Vec::new(),
                            line: line_of(node),
                        });
                    }
                }
                _ => stack.extend(named_children(node).into_iter().rev()),
            }
        }
        self.imports
            .sort_by(|a, b| (a.line, &a.specifier).cmp(&(b.line, &b.specifier)));
    }

    fn aliased(&self, node: Node) -> (String, Option<String>) {
        if node.kind() == "aliased_import" {
            let name = node.child_by_field_name("name").map(|n| self.text(n));
            let alias = node.child_by_field_name("alias").map(|n| self.text(n));
            return (name.unwrap_or("").to_owned(), alias.map(String::from));
        }
        (self.text(node).to_owned(), None)
    }

    fn count_refs(&self, root: Node) -> BTreeMap<String, u32> {
        let locals: HashSet<&str> = self
            .imports
            .iter()
            .flat_map(|i| i.bindings.iter().filter_map(|b| b.local.as_deref()))
            .collect();
        let mut counts = BTreeMap::new();
        let mut stack = vec![root];
        while let Some(node) = stack.pop() {
            match node.kind() {
                "import_statement" | "import_from_statement" => continue,
                "identifier" => {
                    let text = self.text(node);
                    if locals.contains(text) {
                        *counts.entry(text.to_owned()).or_insert(0u32) += 1;
                    }
                }
                _ => {}
            }
            stack.extend(named_children(node));
        }
        counts
    }
}
