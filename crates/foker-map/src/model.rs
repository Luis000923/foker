//! Modelo del Project Map y su serialización conforme a `project-map.schema.json` (FKR-024/025).

use std::collections::BTreeMap;

use serde_json::{Map, Value, json};

use crate::canonical::{List, hash_bytes, object_with_lists, to_canonical_string};
use crate::discover::Language;
use crate::parse::{Exported, ParseStatus, Position, Range, SymbolKind};

/// `schema_version` del mapa.
pub use crate::MAP_SCHEMA_VERSION;

/// Versión de `oxc_resolver` enlazada (`generator.resolver`). Un test la compara con `Cargo.lock`.
pub const RESOLVER_VERSION: &str = "11.24.3";

/// `files[].kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FileKind {
    /// Código fuente.
    Source,
    /// Test.
    Test,
    /// Declaraciones de tipos.
    Declaration,
    /// Configuración.
    Config,
    /// Generado.
    Generated,
}

impl FileKind {
    /// Interpreta el valor del esquema.
    pub fn parse(value: &str) -> Option<Self> {
        [
            FileKind::Source,
            FileKind::Test,
            FileKind::Declaration,
            FileKind::Config,
            FileKind::Generated,
        ]
        .into_iter()
        .find(|k| k.as_str() == value)
    }

    /// Valor en el esquema.
    pub fn as_str(self) -> &'static str {
        match self {
            FileKind::Source => "source",
            FileKind::Test => "test",
            FileKind::Declaration => "declaration",
            FileKind::Config => "config",
            FileKind::Generated => "generated",
        }
    }
}

/// Tipo de arista (`edges[].kind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum EdgeKind {
    /// `extends` (símbolo → símbolo).
    Extends,
    /// `implements` (símbolo → símbolo).
    Implements,
    /// Import de valor (archivo → archivo).
    Imports,
    /// Import de paquete externo (archivo → módulo).
    ImportsExternal,
    /// `import type` (archivo → archivo).
    ImportsType,
    /// Dependencia `workspace:` (paquete → paquete).
    PackageDepends,
    /// Reexportación (archivo → archivo).
    Reexports,
    /// Uso de un símbolo importado (archivo → símbolo).
    UsesSymbol,
}

impl EdgeKind {
    /// Todas las variantes.
    pub const ALL: [EdgeKind; 8] = [
        EdgeKind::Extends,
        EdgeKind::Implements,
        EdgeKind::Imports,
        EdgeKind::ImportsExternal,
        EdgeKind::ImportsType,
        EdgeKind::PackageDepends,
        EdgeKind::Reexports,
        EdgeKind::UsesSymbol,
    ];

    /// Interpreta el valor del esquema.
    pub fn parse(value: &str) -> Option<Self> {
        EdgeKind::ALL.into_iter().find(|k| k.as_str() == value)
    }

    /// Valor en el esquema. El orden de las variantes coincide con el orden alfabético de este valor.
    pub fn as_str(self) -> &'static str {
        match self {
            EdgeKind::Extends => "extends",
            EdgeKind::Implements => "implements",
            EdgeKind::Imports => "imports",
            EdgeKind::ImportsExternal => "imports_external",
            EdgeKind::ImportsType => "imports_type",
            EdgeKind::PackageDepends => "package_depends",
            EdgeKind::Reexports => "reexports",
            EdgeKind::UsesSymbol => "uses_symbol",
        }
    }
}

/// `edges[].confidence`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Confidence {
    /// Resuelto por el resolutor o por un import.
    Resolved,
    /// Por nombre, sin resolución.
    Heuristic,
    /// Declarado en package.json.
    Declared,
}

impl Confidence {
    /// Interpreta el valor del esquema.
    pub fn parse(value: &str) -> Option<Self> {
        [
            Confidence::Resolved,
            Confidence::Heuristic,
            Confidence::Declared,
        ]
        .into_iter()
        .find(|c| c.as_str() == value)
    }

    /// Valor en el esquema.
    pub fn as_str(self) -> &'static str {
        match self {
            Confidence::Resolved => "resolved",
            Confidence::Heuristic => "heuristic",
            Confidence::Declared => "declared",
        }
    }
}

/// Paquete del workspace en el mapa.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapPackage {
    /// `pkg:<name>`.
    pub id: String,
    /// Nombre npm.
    pub name: String,
    /// Directorio.
    pub path: String,
    /// Versión.
    pub version: Option<String>,
}

/// Archivo del mapa.
#[derive(Debug, Clone, PartialEq)]
pub struct MapFile {
    /// Id normalizado.
    pub id: String,
    /// Paquete que lo contiene.
    pub package: Option<String>,
    /// Lenguaje.
    pub language: Language,
    /// Clasificación.
    pub kind: FileKind,
    /// `blake3:` del contenido.
    pub hash: String,
    /// Tamaño.
    pub size_bytes: u64,
    /// Líneas.
    pub lines: u32,
    /// mtime (excluido del hash).
    pub mtime_ns: u64,
    /// Estado del parseo.
    pub parse_status: ParseStatus,
    /// PageRank global.
    pub rank_global: f64,
    /// Ids de símbolos exportados (incluidas reexportaciones), ordenados.
    pub exports: Vec<String>,
}

/// Símbolo del mapa.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MapSymbol {
    /// `<file_id>#<qualified>`.
    pub id: String,
    /// Nombre simple.
    pub name: String,
    /// Tipo.
    pub kind: SymbolKind,
    /// Etiquetas.
    pub tags: Vec<String>,
    /// Exportación.
    pub exported: Exported,
    /// Firma.
    pub signature: String,
    /// JSDoc.
    pub doc: Option<String>,
    /// Rango.
    pub range: Range,
    /// Id del contenedor.
    pub parent: Option<String>,
}

impl MapSymbol {
    /// Id del archivo que lo declara.
    pub fn file(&self) -> &str {
        self.id.split_once('#').map_or(self.id.as_str(), |(f, _)| f)
    }
}

/// Arista del mapa.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct MapEdge {
    /// Tipo.
    pub kind: EdgeKind,
    /// Origen.
    pub from: String,
    /// Destino.
    pub to: String,
    /// Confianza.
    pub confidence: Confidence,
    /// Referencias (solo `uses_symbol`).
    pub weight: Option<u32>,
}

/// Diagnóstico del mapa.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct MapDiagnostic {
    /// Archivo, si aplica (primera clave de orden).
    pub file: Option<String>,
    /// Código `FKR-MAP-1xx`.
    pub code: String,
    /// Sujeto (especificador, ruta…).
    pub subject: Option<String>,
    /// Mensaje.
    pub message: String,
}

/// Recuentos del último build.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MapStats {
    /// Archivos.
    pub files: usize,
    /// Símbolos.
    pub symbols: usize,
    /// Aristas.
    pub edges: usize,
    /// Archivos `partial` o `failed`.
    pub parse_errors: usize,
    /// Imports no resueltos.
    pub unresolved_imports: usize,
    /// Duración (excluida del hash).
    pub duration_ms: u64,
}

/// Project Map completo.
#[derive(Debug, Clone, PartialEq)]
pub struct ProjectMap {
    /// Versión de Foker.
    pub foker_version: String,
    /// Gramática → versión.
    pub parsers: BTreeMap<String, String>,
    /// Fecha de generación (excluida del hash).
    pub generated_at: String,
    /// Hash del contenido.
    pub content_hash: String,
    /// Hash de la configuración del mapa.
    pub config_hash: String,
    /// Nombre del proyecto.
    pub project_name: String,
    /// Tipo de workspace.
    pub workspace_kind: String,
    /// Paquetes ordenados por id.
    pub packages: Vec<MapPackage>,
    /// Archivos ordenados por id.
    pub files: Vec<MapFile>,
    /// Símbolos ordenados por id.
    pub symbols: Vec<MapSymbol>,
    /// Aristas ordenadas por (kind, from, to).
    pub edges: Vec<MapEdge>,
    /// Módulos externos ordenados.
    pub external_modules: Vec<String>,
    /// Diagnósticos ordenados por (file, code, subject).
    pub diagnostics: Vec<MapDiagnostic>,
    /// Recuentos.
    pub stats: MapStats,
}

fn range_json(range: &Range) -> Value {
    json!({
        "start": { "line": range.start.line, "col": range.start.col },
        "end": { "line": range.end.line, "col": range.end.col },
    })
}

fn file_json(f: &MapFile, for_hash: bool) -> Value {
    let mut v = json!({
        "id": f.id,
        "package": f.package,
        "language": f.language.as_str(),
        "kind": f.kind.as_str(),
        "hash": f.hash,
        "size_bytes": f.size_bytes,
        "lines": f.lines,
        "parse_status": f.parse_status.as_str(),
        "rank": { "global": f.rank_global },
        "exports": f.exports,
    });
    if !for_hash {
        v["mtime_ns"] = json!(f.mtime_ns);
    }
    v
}

fn symbol_json(s: &MapSymbol) -> Value {
    json!({
        "id": s.id,
        "name": s.name,
        "kind": s.kind.as_str(),
        "tags": s.tags,
        "exported": s.exported.as_str(),
        "signature": s.signature,
        "doc": s.doc,
        "range": range_json(&s.range),
        "parent": s.parent,
    })
}

fn edge_json(e: &MapEdge) -> Value {
    let mut v = json!({
        "kind": e.kind.as_str(),
        "from": e.from,
        "to": e.to,
        "confidence": e.confidence.as_str(),
    });
    if let Some(weight) = e.weight {
        v["weight"] = json!(weight);
    }
    v
}

impl ProjectMap {
    /// Documento JSON conforme al esquema. Con `for_hash` omite los campos excluidos de
    /// `content_hash` (`generated_at`, `content_hash`, `stats.duration_ms`, `files[].mtime_ns`).
    pub fn to_value(&self, for_hash: bool) -> Value {
        let mut doc = self.head_value(for_hash);
        for (key, list) in self.lists(for_hash) {
            doc[key] = Value::Array(list.collect());
        }
        doc
    }

    /// The long lists of the document, one element at a time.
    fn lists(&self, for_hash: bool) -> Vec<(&'static str, List<'_>)> {
        vec![
            (
                "files",
                Box::new(self.files.iter().map(move |f| file_json(f, for_hash))),
            ),
            ("symbols", Box::new(self.symbols.iter().map(symbol_json))),
            ("edges", Box::new(self.edges.iter().map(edge_json))),
        ]
    }

    /// The document without its long lists.
    fn head_value(&self, for_hash: bool) -> Value {
        let diagnostics: Vec<Value> = self
            .diagnostics
            .iter()
            .map(|d| {
                let mut v = Map::new();
                v.insert("code".into(), json!(d.code));
                v.insert("message".into(), json!(d.message));
                if let Some(file) = &d.file {
                    v.insert("file".into(), json!(file));
                }
                if let Some(subject) = &d.subject {
                    v.insert("subject".into(), json!(subject));
                }
                Value::Object(v)
            })
            .collect();
        let packages: Vec<Value> = self
            .packages
            .iter()
            .map(|p| json!({ "id": p.id, "name": p.name, "path": p.path, "version": p.version }))
            .collect();
        let mut stats = json!({
            "files": self.stats.files,
            "symbols": self.stats.symbols,
            "edges": self.stats.edges,
            "parse_errors": self.stats.parse_errors,
            "unresolved_imports": self.stats.unresolved_imports,
        });
        let mut doc = json!({
            "$schema": "https://foker.dev/schemas/project-map/v1.json",
            "schema_version": MAP_SCHEMA_VERSION,
            "foker_version": self.foker_version,
            "generator": {
                "engine": self.foker_version,
                "parsers": self.parsers,
                "resolver": RESOLVER_VERSION,
            },
            "config_hash": self.config_hash,
            "project": {
                "name": self.project_name,
                "workspace_kind": self.workspace_kind,
                "packages": packages,
            },
            "external_modules": self.external_modules,
            "diagnostics": diagnostics,
        });
        if !for_hash {
            stats["duration_ms"] = json!(self.stats.duration_ms);
            doc["generated_at"] = json!(self.generated_at);
            doc["content_hash"] = json!(self.content_hash);
        }
        doc["stats"] = stats;
        doc
    }

    /// Calcula `content_hash` sobre el JSON canónico sin los campos volátiles.
    pub fn compute_content_hash(&self) -> String {
        hash_bytes(self.canonical(true).as_bytes())
    }

    /// JSON canónico completo (lo que se persiste y lo que devuelve `exportMapJson`).
    pub fn to_canonical_json(&self) -> String {
        self.canonical(false)
    }

    /// A map can have hundreds of thousands of symbols: the whole document as `Value` takes many times its text.
    fn canonical(&self, for_hash: bool) -> String {
        object_with_lists(&self.head_value(for_hash), self.lists(for_hash))
    }
}

/// Error al leer un mapa persistido: el llamador lo trata como caché inválida (`FKR-MAP-005`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("mapa inválido: {0}")]
pub struct InvalidMap(pub String);

fn field<'a>(value: &'a Value, key: &str) -> Result<&'a Value, InvalidMap> {
    value
        .get(key)
        .ok_or_else(|| InvalidMap(format!("falta {key}")))
}

fn string(value: &Value, key: &str) -> Result<String, InvalidMap> {
    field(value, key)?
        .as_str()
        .map(String::from)
        .ok_or_else(|| InvalidMap(format!("{key} no es texto")))
}

fn opt_string(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(String::from)
}

fn uint(value: &Value, key: &str) -> Result<u64, InvalidMap> {
    field(value, key)?
        .as_u64()
        .ok_or_else(|| InvalidMap(format!("{key} no es entero")))
}

fn u32_of(value: &Value, key: &str) -> Result<u32, InvalidMap> {
    u32::try_from(uint(value, key)?).map_err(|_| InvalidMap(format!("{key} fuera de rango")))
}

fn usize_of(value: &Value, key: &str) -> Result<usize, InvalidMap> {
    usize::try_from(uint(value, key)?).map_err(|_| InvalidMap(format!("{key} fuera de rango")))
}

fn array<'a>(value: &'a Value, key: &str) -> Result<&'a Vec<Value>, InvalidMap> {
    field(value, key)?
        .as_array()
        .ok_or_else(|| InvalidMap(format!("{key} no es una lista")))
}

fn strings(value: &Value, key: &str) -> Result<Vec<String>, InvalidMap> {
    array(value, key)?
        .iter()
        .map(|v| {
            v.as_str()
                .map(String::from)
                .ok_or_else(|| InvalidMap(format!("{key} contiene no-texto")))
        })
        .collect()
}

fn position_of(value: &Value) -> Result<Position, InvalidMap> {
    Ok(Position {
        line: u32_of(value, "line")?,
        col: u32_of(value, "col")?,
    })
}

fn enum_of<T>(
    value: &Value,
    key: &str,
    parse: impl Fn(&str) -> Option<T>,
) -> Result<T, InvalidMap> {
    let text = string(value, key)?;
    parse(&text).ok_or_else(|| InvalidMap(format!("{key} desconocido: {text}")))
}

fn language_of(text: &str) -> Option<Language> {
    Language::ALL.into_iter().find(|l| l.as_str() == text)
}

fn status_of(text: &str) -> Option<ParseStatus> {
    [
        ParseStatus::Ok,
        ParseStatus::Partial,
        ParseStatus::Failed,
        ParseStatus::Skipped,
    ]
    .into_iter()
    .find(|s| s.as_str() == text)
}

fn symbol_kind_of(text: &str) -> Option<SymbolKind> {
    [
        SymbolKind::Function,
        SymbolKind::Class,
        SymbolKind::Method,
        SymbolKind::Property,
        SymbolKind::Interface,
        SymbolKind::TypeAlias,
        SymbolKind::Enum,
        SymbolKind::Variable,
        SymbolKind::Namespace,
        SymbolKind::Struct,
        SymbolKind::Trait,
        SymbolKind::Macro,
    ]
    .into_iter()
    .find(|k| k.as_str() == text)
}

fn exported_of(text: &str) -> Option<Exported> {
    [
        Exported::None,
        Exported::Named,
        Exported::Default,
        Exported::Reexport,
    ]
    .into_iter()
    .find(|e| e.as_str() == text)
}

/// Quita del documento los campos excluidos de `content_hash`.
pub fn strip_volatile(doc: &mut Value) {
    if let Some(obj) = doc.as_object_mut() {
        obj.remove("generated_at");
        obj.remove("content_hash");
        if let Some(stats) = obj.get_mut("stats").and_then(Value::as_object_mut) {
            stats.remove("duration_ms");
        }
        if let Some(files) = obj.get_mut("files").and_then(Value::as_array_mut) {
            for file in files {
                if let Some(file) = file.as_object_mut() {
                    file.remove("mtime_ns");
                }
            }
        }
    }
}

impl ProjectMap {
    /// Lee un documento persistido. Comprueba `schema_version` y que `content_hash` coincida con el
    /// contenido (FOKER-SPEC §8.6). Los campos desconocidos se ignoran.
    pub fn from_value(doc: &Value) -> Result<Self, InvalidMap> {
        if doc.get("schema_version").and_then(Value::as_u64) != Some(u64::from(MAP_SCHEMA_VERSION))
        {
            return Err(InvalidMap("schema_version incompatible".into()));
        }
        let stored_hash = string(doc, "content_hash")?;
        let mut hashed = doc.clone();
        strip_volatile(&mut hashed);
        if hash_bytes(to_canonical_string(&hashed).as_bytes()) != stored_hash {
            return Err(InvalidMap(
                "content_hash no coincide con el contenido".into(),
            ));
        }
        let generator = field(doc, "generator")?;
        let parsers = field(generator, "parsers")?
            .as_object()
            .ok_or_else(|| InvalidMap("generator.parsers".into()))?
            .iter()
            .map(|(k, v)| (k.clone(), v.as_str().unwrap_or_default().to_owned()))
            .collect();
        let project = field(doc, "project")?;
        let packages = array(project, "packages")?
            .iter()
            .map(|p| {
                Ok(MapPackage {
                    id: string(p, "id")?,
                    name: string(p, "name")?,
                    path: string(p, "path")?,
                    version: opt_string(p, "version"),
                })
            })
            .collect::<Result<_, InvalidMap>>()?;
        let files = array(doc, "files")?
            .iter()
            .map(|f| {
                Ok(MapFile {
                    id: string(f, "id")?,
                    package: opt_string(f, "package"),
                    language: enum_of(f, "language", language_of)?,
                    kind: enum_of(f, "kind", FileKind::parse)?,
                    hash: string(f, "hash")?,
                    size_bytes: uint(f, "size_bytes")?,
                    lines: u32_of(f, "lines")?,
                    mtime_ns: f.get("mtime_ns").and_then(Value::as_u64).unwrap_or(0),
                    parse_status: enum_of(f, "parse_status", status_of)?,
                    rank_global: field(field(f, "rank")?, "global")?
                        .as_f64()
                        .ok_or_else(|| InvalidMap("rank.global".into()))?,
                    exports: strings(f, "exports")?,
                })
            })
            .collect::<Result<_, InvalidMap>>()?;
        let symbols = array(doc, "symbols")?
            .iter()
            .map(|s| {
                let range = field(s, "range")?;
                Ok(MapSymbol {
                    id: string(s, "id")?,
                    name: string(s, "name")?,
                    kind: enum_of(s, "kind", symbol_kind_of)?,
                    tags: strings(s, "tags")?,
                    exported: enum_of(s, "exported", exported_of)?,
                    signature: string(s, "signature")?,
                    doc: opt_string(s, "doc"),
                    range: Range {
                        start: position_of(field(range, "start")?)?,
                        end: position_of(field(range, "end")?)?,
                    },
                    parent: opt_string(s, "parent"),
                })
            })
            .collect::<Result<_, InvalidMap>>()?;
        let edges = array(doc, "edges")?
            .iter()
            .map(|e| {
                Ok(MapEdge {
                    kind: enum_of(e, "kind", EdgeKind::parse)?,
                    from: string(e, "from")?,
                    to: string(e, "to")?,
                    confidence: enum_of(e, "confidence", Confidence::parse)?,
                    weight: e
                        .get("weight")
                        .and_then(Value::as_u64)
                        .and_then(|w| u32::try_from(w).ok()),
                })
            })
            .collect::<Result<_, InvalidMap>>()?;
        let diagnostics = array(doc, "diagnostics")?
            .iter()
            .map(|d| {
                Ok(MapDiagnostic {
                    file: opt_string(d, "file"),
                    code: string(d, "code")?,
                    subject: opt_string(d, "subject"),
                    message: string(d, "message")?,
                })
            })
            .collect::<Result<_, InvalidMap>>()?;
        let stats = field(doc, "stats")?;
        Ok(ProjectMap {
            foker_version: string(doc, "foker_version")?,
            parsers,
            generated_at: string(doc, "generated_at")?,
            content_hash: stored_hash,
            config_hash: string(doc, "config_hash")?,
            project_name: string(project, "name")?,
            workspace_kind: string(project, "workspace_kind")?,
            packages,
            files,
            symbols,
            edges,
            external_modules: strings(doc, "external_modules")?,
            diagnostics,
            stats: MapStats {
                files: usize_of(stats, "files")?,
                symbols: usize_of(stats, "symbols")?,
                edges: usize_of(stats, "edges")?,
                parse_errors: stats
                    .get("parse_errors")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize,
                unresolved_imports: stats
                    .get("unresolved_imports")
                    .and_then(Value::as_u64)
                    .unwrap_or(0) as usize,
                duration_ms: stats
                    .get("duration_ms")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
            },
        })
    }
}
