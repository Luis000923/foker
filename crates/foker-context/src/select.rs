//! Selección voraz con degradación y presupuesto conservador (FKR-033).
use crate::{
    ContextError, ExcludedFile, PackFile, RenderLevel,
    rank::{Candidate, eligible},
    render::{self, SectionText},
};
use foker_map::{build::MapState, model::FileKind, parse::SymbolKind};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};

/// Archivos elegidos por señal directa cuyos tests se buscan (FSDE 2.6).
const COMPANION_SOURCES: usize = 8;
/// Tope de tests asociados referenciados en L0 por pack.
const TEST_COMPANIONS: usize = 3;

/// Lowercase name of a file without its extension, and the extension.
fn name_parts(id: &str) -> (String, &str) {
    let name = id.rsplit('/').next().unwrap_or(id);
    let (stem, extension) = name.rsplit_once('.').unwrap_or((name, ""));
    (stem.to_ascii_lowercase(), extension)
}

/// The file that a test names, by the conventions of the usual test runners: `CartTest.java`, `CartTests.cs`,
/// `cart_test.go`, `test_cart.py`, `cart.spec.ts`, `Cart_Test.php`, `test-class-cart.php`.
fn test_subject(id: &str) -> Option<(String, &str)> {
    let (stem, extension) = name_parts(id);
    let subject = ["test_", "test-"]
        .iter()
        .find_map(|prefix| stem.strip_prefix(prefix))
        .or_else(|| {
            ["testcase", "tests", "test", "spec"]
                .iter()
                .find_map(|suffix| stem.strip_suffix(suffix))
        })?
        .trim_end_matches(['_', '-', '.']);
    (!subject.is_empty()).then(|| (subject.to_owned(), extension))
}
/// Matching symbols shown for a related file after the first `l2_count` (ADR-062).
const TAIL_SYMBOLS: usize = 2;
/// Names listed for such a file when no symbol of it matches the request.
const TAIL_NAMES: usize = 6;
/// Identificador versionado del estimador.
pub const ESTIMATOR: &str = "bytes-lf/3.2@1";
/// ceil(bytes UTF-8 tras CRLF→LF / 3,2), calculado sin aritmética flotante.
pub fn estimate_tokens(text: &str) -> usize {
    let bytes = text.len()
        - text
            .as_bytes()
            .windows(2)
            .filter(|pair| *pair == b"\r\n")
            .count();
    bytes.saturating_mul(5).div_ceil(16)
}
/// Resultado interno de selección.
pub struct Selection {
    /// Metadatos de archivos.
    pub files: Vec<PackFile>,
    /// Sección core.
    pub core: SectionText,
    /// Sección related.
    pub related: SectionText,
    /// Sección targets.
    pub targets: SectionText,
    /// Descartes.
    pub excluded: Vec<ExcludedFile>,
}
type RenderedFile = (PackFile, String);
fn render_candidate(
    index: &render::RenderIndex<'_>,
    root: &Path,
    candidate: &Candidate,
    level: RenderLevel,
    note: Option<String>,
    explain: bool,
    only: Option<&BTreeSet<String>>,
) -> Result<RenderedFile, ContextError> {
    let body = render::file_body_only(index, root, &candidate.id, level, only)?;
    let mut file = PackFile {
        id: candidate.id.clone(),
        level,
        tokens: 0,
        score: candidate.score,
        reasons: candidate.reasons.clone(),
        note,
        hash: String::new(),
        unchanged: false,
    };
    let text = render::file(&file, &body, explain);
    file.tokens = estimate_tokens(&text);
    Ok((file, text))
}
/// L2 con el contenido completo del archivo (ADR-034); mismo envoltorio y escape que L2.
fn render_complete_l2(
    index: &render::RenderIndex<'_>,
    root: &Path,
    candidate: &Candidate,
    explain: bool,
) -> Result<RenderedFile, ContextError> {
    let body = render::file_body_indexed(index, root, &candidate.id, RenderLevel::L3)?;
    let mut file = PackFile {
        id: candidate.id.clone(),
        level: RenderLevel::L2,
        tokens: 0,
        score: candidate.score,
        reasons: candidate.reasons.clone(),
        note: None,
        hash: String::new(),
        unchanged: false,
    };
    let text = render::file(&file, &body, explain);
    file.tokens = estimate_tokens(&text);
    Ok((file, text))
}
/// Ancla L3 con vista focal (ADR-033); `None` sin foco o sin reducción.
fn focal_candidate(
    symbols: &[&foker_map::model::MapSymbol],
    root: &Path,
    candidate: &Candidate,
    request: &crate::NormalizedRequest,
    params: &crate::ContextParams,
    explain: bool,
) -> Result<Option<RenderedFile>, ContextError> {
    let focal =
        crate::focal::focal_symbols(symbols, &request.task, &request.anchors.symbols, params);
    let source = render::read(root, &candidate.id)?;
    let Some(view) = crate::focal::render(&source, symbols, &focal) else {
        return Ok(None);
    };
    let mut file = PackFile {
        id: candidate.id.clone(),
        level: RenderLevel::L3,
        tokens: 0,
        score: candidate.score,
        reasons: candidate.reasons.clone(),
        // Sin datos del repositorio: la nota se renderiza fuera de foker:file (REQ-CTX-002).
        note: Some(format!(
            "vista focal: {} símbolos completos; {} líneas omitidas",
            view.symbols.len(),
            view.omitted_lines
        )),
        hash: String::new(),
        unchanged: false,
    };
    let text = render::file(&file, &view.body, explain);
    file.tokens = estimate_tokens(&text);
    Ok(Some((file, text)))
}
/// D2: firmas del foco léxico; la omisión pertenece al contenido no confiable.
fn related_focal_candidate(
    state: &MapState,
    candidate: &Candidate,
    request: &crate::NormalizedRequest,
    params: &crate::ContextParams,
) -> Option<RenderedFile> {
    let symbols: Vec<_> = state
        .map
        .symbols
        .iter()
        .filter(|s| s.file() == candidate.id)
        .collect();
    let mut focal = crate::focal::focal_symbols(&symbols, &request.task, &[], params);
    focal.truncate(params.focal_max_symbols);
    if focal.is_empty() {
        return None;
    }
    let selected: Vec<_> = symbols.iter().filter(|s| focal.contains(&s.id)).collect();
    let body = format!(
        "// foker: vista focal L1; {} símbolos omitidos\n{}",
        symbols.len() - selected.len(),
        selected
            .iter()
            .map(|s| s.signature.as_str())
            .collect::<Vec<_>>()
            .join("\n")
    );
    let mut file = PackFile {
        id: candidate.id.clone(),
        level: RenderLevel::L1,
        tokens: 0,
        score: candidate.score,
        reasons: candidate.reasons.clone(),
        note: None,
        hash: String::new(),
        unchanged: false,
    };
    let text = render::file(&file, &body, request.explain);
    file.tokens = estimate_tokens(&text);
    Some((file, text))
}
/// Lines of a file that its symbols do not describe, below the signatures it does have.
#[allow(clippy::too_many_arguments)]
fn excerpt_candidate(
    index: &render::RenderIndex<'_>,
    root: &Path,
    candidate: &Candidate,
    level: RenderLevel,
    terms: &crate::excerpt::Terms,
    limit: usize,
    explain: bool,
) -> Result<Option<RenderedFile>, ContextError> {
    let source = render::read(root, &candidate.id)?;
    let excerpt = crate::excerpt::excerpt(&source, terms, limit);
    if excerpt.shown == 0 {
        return Ok(None);
    }
    let mut body = String::new();
    if excerpt.shown < excerpt.total {
        let signatures = render::file_body_indexed(index, root, &candidate.id, RenderLevel::L1)?;
        if !signatures.is_empty() && estimate_tokens(&signatures) <= limit / 2 {
            body = format!("{signatures}\n");
        }
    }
    body.push_str(&excerpt.body);
    let mut file = PackFile {
        id: candidate.id.clone(),
        level,
        tokens: 0,
        score: candidate.score,
        reasons: candidate.reasons.clone(),
        note: (excerpt.shown < excerpt.total).then(|| {
            format!(
                "extracto: {} de {} líneas; léalo completo si necesita más",
                excerpt.shown, excerpt.total
            )
        }),
        hash: String::new(),
        unchanged: false,
    };
    let text = render::file(&file, &body, explain);
    file.tokens = estimate_tokens(&text);
    Ok(Some((file, text)))
}
/// Reduced view of a related file after the first `l2_count` (ADR-062): the signatures that match the
/// request or, without any, the path with a few names. The complete list is kept when it is small or
/// not dearer. What is left out is always counted, so that the reader knows there is more to open.
fn tail_candidate(
    index: &render::RenderIndex<'_>,
    root: &Path,
    candidate: &Candidate,
    request: &crate::NormalizedRequest,
    params: &crate::ContextParams,
) -> Result<RenderedFile, ContextError> {
    let explain = request.explain;
    let full = render_candidate(index, root, candidate, RenderLevel::L1, None, explain, None)?;
    let exported = index.exported(&candidate.id);
    if !exported.is_empty() && full.0.tokens <= params.small_full_max_extra {
        return Ok(full);
    }
    // A file may match by what it does not export: its private functions and types are evidence too.
    // Not its constants and variables, whose signature carries the value.
    let declared = index.declared(&candidate.id);
    let private: Vec<_> = declared
        .iter()
        .copied()
        .filter(|s| {
            !matches!(
                s.kind,
                SymbolKind::Variable | SymbolKind::Property | SymbolKind::Enum
            )
        })
        .collect();
    let pick = |symbols: &[&foker_map::model::MapSymbol]| {
        let mut best = crate::focal::ranked_symbols(symbols, &request.task, &[], params);
        best.truncate(TAIL_SYMBOLS);
        let signatures: Vec<_> = symbols
            .iter()
            .filter(|s| best.contains(&s.id))
            .map(|s| s.signature.as_str())
            .collect();
        (!signatures.is_empty()).then(|| {
            let mut body = signatures.join("\n");
            if symbols.len() > signatures.len() {
                body.push_str(&format!(
                    "\n// +{} símbolos",
                    symbols.len() - signatures.len()
                ));
            }
            body
        })
    };
    let found = if exported.is_empty() {
        // Mostly tests: the path says what they are, and their helpers repeat one another.
        None
    } else {
        pick(exported).or_else(|| pick(&private))
    };
    let (level, body) = match found {
        Some(body) => (RenderLevel::L1, body),
        None if exported.is_empty() => {
            let count = declared.len();
            let body = if count > 0 {
                format!("({count} símbolos)")
            } else {
                String::new()
            };
            (RenderLevel::L0, body)
        }
        None => {
            let listed = if exported.is_empty() {
                &declared
            } else {
                exported
            };
            let names: BTreeSet<_> = listed.iter().map(|s| s.name.as_str()).collect();
            let shown: Vec<_> = names.iter().take(TAIL_NAMES).copied().collect();
            let mut body = shown.join(", ");
            if names.len() > shown.len() {
                body.push_str(&format!(" (+{} símbolos)", names.len() - shown.len()));
            }
            (RenderLevel::L0, body)
        }
    };
    let mut file = PackFile {
        level,
        ..full.0.clone()
    };
    let text = render::file(&file, &body, explain);
    file.tokens = estimate_tokens(&text);
    // Without exports the complete list is empty: it would be cheaper, and would say nothing.
    Ok(if exported.is_empty() || file.tokens < full.0.tokens {
        (file, text)
    } else {
        full
    })
}
/// Share of the budget that the excerpt of one related file may take.
const EXCERPT_FRACTION: usize = 6;
/// Tokens of the excerpt of a file after the first `l2_count`.
const TAIL_EXCERPT: usize = 120;
const OVERFLOW_OMITTED: &str =
    "contenido omitido por presupuesto; léalo con su herramienta de lectura";
const OMITTED: &str =
    "contenido completo omitido por presupuesto; léalo con su herramienta de lectura";
fn section(id: &str, files: &[RenderedFile]) -> SectionText {
    render::files_section(
        id,
        if id == "targets" {
            "mandatory"
        } else {
            "optional"
        },
        "task",
        files,
    )
}
/// Reserva todas las anclas a L1 antes de subir niveles; corta la cola por suficiencia.
#[allow(clippy::too_many_arguments)]
pub fn select(
    state: &MapState,
    root: &Path,
    ranked: &[Candidate],
    fixed: &[SectionText],
    request: &crate::NormalizedRequest,
    core_files: usize,
    params: &crate::ContextParams,
    delivered: &BTreeMap<String, String>,
) -> Result<Selection, ContextError> {
    let budget = request.budget_tokens;
    let explain = request.explain;
    let intent = request
        .intent
        .unwrap_or_else(|| crate::intent::infer(&request.task));
    let (related_limit, outline_limit) = params.limits(intent);
    let index = render::RenderIndex::new(state);
    let mut capacity = (budget as f64 * (1.0 - params.margin_fraction)).floor() as usize;
    let mut breakdown: Vec<_> = fixed
        .iter()
        .filter(|s| s.section.tokens > 0)
        .map(|s| (s.section.id.clone(), s.section.tokens))
        .collect();
    let fixed_cost = breakdown.iter().map(|(_, cost)| cost).sum::<usize>();
    // Símbolos que usan las anclas: las firmas de una dependencia se limitan a ese contrato.
    let anchor_ids: BTreeSet<&str> = ranked
        .iter()
        .filter(|c| c.anchor)
        .map(|c| c.id.as_str())
        .collect();
    let used: BTreeSet<String> = state
        .map
        .edges
        .iter()
        .filter(|e| {
            e.kind == foker_map::model::EdgeKind::UsesSymbol && anchor_ids.contains(e.from.as_str())
        })
        .map(|e| e.to.clone())
        .collect();
    let render = |candidate: &Candidate, level, note| {
        let only = (!candidate.anchor && !used.is_empty()).then_some(&used);
        render_candidate(&index, root, candidate, level, note, explain, only)
    };
    let kinds: BTreeMap<&str, FileKind> = state
        .map
        .files
        .iter()
        .map(|f| (f.id.as_str(), f.kind))
        .collect();
    let terms = crate::excerpt::Terms::new(&request.task, params);
    let mut targets = Vec::new();
    let mut symbols_by_file: Option<BTreeMap<&str, Vec<&foker_map::model::MapSymbol>>> = None;
    for candidate in ranked.iter().filter(|c| c.anchor) {
        let pair = render(candidate, RenderLevel::L1, Some(OMITTED.into()))?;
        breakdown.push((candidate.id.clone(), pair.0.tokens));
        targets.push(pair);
    }
    let mut minimum = fixed_cost + section("targets", &targets).section.tokens;
    // D3: el mínimo de error es L0 para todas las anclas, con omisión explícita.
    if params.anchor_overflow_focal && minimum > budget {
        targets = ranked
            .iter()
            .filter(|c| c.anchor)
            .map(|c| render(c, RenderLevel::L0, Some(OVERFLOW_OMITTED.into())))
            .collect::<Result<_, _>>()?;
        minimum = fixed_cost + section("targets", &targets).section.tokens;
        breakdown.truncate(fixed.iter().filter(|s| s.section.tokens > 0).count());
        breakdown.extend(targets.iter().map(|p| (p.0.id.clone(), p.0.tokens)));
    }
    if minimum > budget {
        return Err(ContextError::BudgetExceeded {
            limit: budget,
            required: minimum,
            breakdown,
        });
    }
    capacity = capacity.max(minimum);
    for (position, candidate) in ranked.iter().filter(|c| c.anchor).enumerate() {
        let minimum_pair = targets[position].clone();
        let full = render(candidate, RenderLevel::L3, None)?;
        let overflow = minimum_pair.0.level == RenderLevel::L0;
        let fraction = if overflow {
            budget
        } else {
            (budget as f64 * params.anchor_fraction).floor() as usize
        };
        let fits = |targets: &[RenderedFile]| {
            fixed_cost + section("targets", targets).section.tokens <= capacity
        };
        if full.0.tokens <= fraction {
            targets[position] = full.clone();
            if fits(&targets) {
                continue;
            }
        }
        // ADR-033: la vista focal solo sustituye a la degradación (el L3 completo supera
        // anchor_fraction o no cabe en la capacidad restante); nunca a un L3 completo que cabe.
        if overflow || (params.focal_min_tokens > 0 && full.0.tokens > params.focal_min_tokens) {
            let symbols = symbols_by_file
                .get_or_insert_with(|| {
                    let mut by_file: BTreeMap<&str, Vec<&foker_map::model::MapSymbol>> =
                        BTreeMap::new();
                    for symbol in &state.map.symbols {
                        by_file.entry(symbol.file()).or_default().push(symbol);
                    }
                    by_file
                })
                .get(candidate.id.as_str())
                .cloned()
                .unwrap_or_default();
            if let Some(pair) =
                focal_candidate(&symbols, root, candidate, request, params, explain)?
                && pair.0.tokens < full.0.tokens
                && pair.0.tokens <= fraction
            {
                targets[position] = pair;
                if fits(&targets) {
                    continue;
                }
            }
        }
        if crate::excerpt::is_loose(
            state,
            &candidate.id,
            &index.declared(&candidate.id),
            index.exported(&candidate.id),
        ) && let Some(pair) = excerpt_candidate(
            &index,
            root,
            candidate,
            RenderLevel::L2,
            &terms,
            fraction.saturating_mul(3) / 4,
            explain,
        )? {
            targets[position] = pair;
            if fits(&targets) {
                continue;
            }
        }
        targets[position] = render(candidate, RenderLevel::L2, Some(OMITTED.into()))?;
        if !fits(&targets) {
            targets[position] = minimum_pair;
        }
    }
    let target_section = section("targets", &targets);
    let used = fixed_cost + target_section.section.tokens;
    let mut related = Vec::new();
    let mut omitted = BTreeMap::new();
    let mut included: BTreeSet<_> = targets.iter().map(|p| p.0.id.clone()).collect();
    let maximum = ranked.first().map_or(0.0, |c| c.score);
    let best_optional = ranked.iter().find(|c| !c.anchor).map_or(0.0, |c| c.score);
    // Prioridad ancla > vecinos directos > ranking: un vecino directo (dependencia, dependiente
    // o test de un ancla) solo cede ante el presupuesto; el resto exige related_min_relative.
    let neighbor = |c: &Candidate| {
        c.reasons.iter().any(|reason| {
            ["DEPENDENCY_OF:", "DEPENDENT_OF:", "TEST_OF:"]
                .iter()
                .any(|prefix| {
                    reason
                        .strip_prefix(prefix)
                        .is_some_and(|id| anchor_ids.contains(id))
                })
        })
    };
    let base_sufficient = |c: &Candidate| {
        !below_relevance(c.score, maximum, params.relevance_fraction)
            && !below_relevance(c.score, best_optional, params.sufficiency_fraction)
    };
    let relevant = |c: &Candidate| {
        neighbor(c) || !below_relevance(c.score, best_optional, params.related_min_relative)
    };
    let sufficient = |c: &Candidate| base_sufficient(c) && relevant(c);
    // Franquicia: mientras related cueste menos que esta fracción, el corte relativo no poda
    // (un proyecto pequeño cabe entero sin perder contexto barato).
    let free_tokens = (budget as f64 * params.related_free_fraction).floor() as usize;
    let per_file_limit = if params.related_max_fraction > 0.0 {
        (budget as f64 * params.related_max_fraction).floor() as usize
    } else {
        usize::MAX
    };
    let mut accepted_count = 0;
    // Orden estable: vecinos directos primero (por score), después el resto del ranking.
    let ordered: Vec<&Candidate> = ranked
        .iter()
        .filter(|c| !c.anchor && neighbor(c))
        .chain(ranked.iter().filter(|c| !c.anchor && !neighbor(c)))
        .collect();
    for candidate in ordered {
        let within_free = section("related", &related).section.tokens < free_tokens;
        if !base_sufficient(candidate)
            || accepted_count >= related_limit
            || (!within_free && !relevant(candidate))
        {
            omitted.insert(candidate.id.clone(), "RANK_CUTOFF");
            continue;
        }
        // ADR-064: a page or a script without functions is shown by its matching lines.
        if crate::excerpt::is_loose(
            state,
            &candidate.id,
            &index.declared(&candidate.id),
            index.exported(&candidate.id),
        ) {
            let limit = if accepted_count < params.l2_count || neighbor(candidate) {
                (budget / EXCERPT_FRACTION).min(per_file_limit)
            } else {
                TAIL_EXCERPT
            };
            if let Some(pair) = excerpt_candidate(
                &index,
                root,
                candidate,
                RenderLevel::L2,
                &terms,
                limit,
                explain,
            )? {
                related.push(pair);
                if used + section("related", &related).section.tokens <= capacity {
                    included.insert(candidate.id.clone());
                    accepted_count += 1;
                    continue;
                }
                related.pop();
            }
        }
        // ADR-062: detail follows relevance. Direct neighbours of an anchor keep their signatures.
        if accepted_count >= params.l2_count && !neighbor(candidate) {
            related.push(tail_candidate(&index, root, candidate, request, params)?);
            if used + section("related", &related).section.tokens <= capacity {
                included.insert(candidate.id.clone());
                accepted_count += 1;
            } else {
                related.pop();
                omitted.insert(candidate.id.clone(), "BUDGET");
            }
            continue;
        }
        let levels: &[RenderLevel] = if accepted_count < params.l2_count {
            &[RenderLevel::L2, RenderLevel::L1]
        } else {
            &[RenderLevel::L1]
        };
        let mut accepted = false;
        // ADR-034: un L2 pequeño se entrega completo si cuesta ≤ small_full_max_extra más que
        // sus firmas; sigue siendo L2 (no es objetivo) y prueba antes que L2/L1. Nunca si L2
        // muestra símbolos de otros archivos (barrels): el contenido perdería esos contratos.
        let mut signatures = None;
        if levels[0] == RenderLevel::L2
            && params.small_full_max_extra > 0
            && index.only_own_symbols(&candidate.id)
        {
            let l2 = render(candidate, RenderLevel::L2, None)?;
            let limit = l2.0.tokens + params.small_full_max_extra;
            // Cota inferior barata con el tamaño actual en disco (no el del mapa, que puede estar
            // desactualizado): con CRLF, los bytes LF son al menos la mitad. Evita leer archivos
            // que no pueden cumplir el umbral.
            let lower = foker_map::path::normalize_path(root, &candidate.id)
                .ok()
                .and_then(|path| std::fs::metadata(root.join(path)).ok())
                .map_or(0, |meta| (meta.len() / 2) as usize * 5 / 16);
            // Una lectura fallida descarta la opción y sigue la degradación habitual.
            if lower <= limit
                && let Ok(complete) = render_complete_l2(&index, root, candidate, explain)
                && complete.0.tokens <= limit
                && complete.0.tokens <= per_file_limit
            {
                related.push(complete);
                if used + section("related", &related).section.tokens <= capacity {
                    included.insert(candidate.id.clone());
                    accepted_count += 1;
                    continue;
                }
                related.pop();
            }
            signatures = Some(l2);
        }
        for &level in levels {
            let pair = match (level, signatures.take()) {
                (RenderLevel::L2, Some(pair)) => pair,
                _ => render(candidate, level, None)?,
            };
            let pair = if pair.0.tokens > per_file_limit {
                if level == RenderLevel::L1 && params.related_focal {
                    let Some(focal) = related_focal_candidate(state, candidate, request, params)
                    else {
                        continue;
                    };
                    if focal.0.tokens > per_file_limit {
                        continue;
                    }
                    focal
                } else {
                    continue;
                }
            } else {
                pair
            };
            related.push(pair);
            if used + section("related", &related).section.tokens <= capacity {
                included.insert(candidate.id.clone());
                accepted_count += 1;
                accepted = true;
                break;
            }
            related.pop();
        }
        if !accepted {
            omitted.insert(candidate.id.clone(), "BUDGET");
        }
    }
    if capacity.saturating_sub(used + section("related", &related).section.tokens)
        > (budget as f64 * params.l0_min_fraction).floor() as usize
    {
        let mut outlines = 0;
        for candidate in ranked.iter().filter(|c| !c.anchor) {
            if included.contains(&candidate.id) || !sufficient(candidate) {
                continue;
            }
            if outlines == outline_limit {
                break;
            }
            related.push(render(candidate, RenderLevel::L0, None)?);
            if used + section("related", &related).section.tokens <= capacity {
                included.insert(candidate.id.clone());
                omitted.remove(&candidate.id);
                outlines += 1;
            } else {
                related.pop();
            }
        }
    }
    // FSDE 2.6 (P1-07): los tests de los archivos elegidos por señal directa son contexto para
    // cambiarlos. En el oráculo v1, 21 de 24 tests omitidos importaban un archivo ya presente en el
    // pack. Se referencian en L0 (ruta y contorno) con una arista confirmada test → archivo, a coste
    // acotado y solo si cabe; nunca desplazan lo ya seleccionado.
    let sources: Vec<&str> = ranked
        .iter()
        .filter(|c| included.contains(&c.id) && kinds.get(c.id.as_str()) != Some(&FileKind::Test))
        .filter(|c| !c.reasons.iter().all(|r| r == "CORE"))
        .take(COMPANION_SOURCES)
        .map(|c| c.id.as_str())
        .collect();
    if !sources.is_empty() {
        let mut tested_by: BTreeMap<&str, &str> = BTreeMap::new();
        for edge in &state.map.edges {
            if !matches!(
                edge.kind,
                foker_map::model::EdgeKind::Imports
                    | foker_map::model::EdgeKind::ImportsType
                    | foker_map::model::EdgeKind::UsesSymbol
            ) {
                continue;
            }
            let from = edge.from.split('#').next().unwrap_or(&edge.from);
            let to = edge.to.split('#').next().unwrap_or(&edge.to);
            if kinds.get(from) == Some(&FileKind::Test)
                && let Some(source) = sources.iter().find(|s| **s == to)
            {
                let slot = tested_by.entry(from).or_insert(source);
                // Ante varios archivos probados, se cita el mejor situado en el ranking.
                if sources.iter().position(|s| s == source) < sources.iter().position(|s| s == slot)
                {
                    *slot = source;
                }
            }
        }
        // Many languages reach the tested class without an import: same package, namespace or autoload. There the
        // name of the test is the evidence, and it is a closer one than an import.
        let subjects: Vec<((String, &str), &str)> = sources
            .iter()
            .map(|source| (name_parts(source), *source))
            .collect();
        let named_after: BTreeMap<&str, &str> = ranked
            .iter()
            .filter(|c| kinds.get(c.id.as_str()) == Some(&FileKind::Test))
            .filter_map(|c| {
                let subject = test_subject(&c.id)?;
                let (_, source) = subjects.iter().find(|(parts, _)| *parts == subject)?;
                Some((c.id.as_str(), *source))
            })
            .collect();
        let by_name = ranked
            .iter()
            .filter_map(|c| Some((c, named_after.get(c.id.as_str())?)));
        let by_import = ranked
            .iter()
            .filter_map(|c| Some((c, tested_by.get(c.id.as_str())?)));
        let mut companions = 0;
        for (candidate, source) in by_name.chain(by_import) {
            if companions == TEST_COMPANIONS {
                break;
            }
            if included.contains(&candidate.id) {
                continue;
            }
            let mut companion = candidate.clone();
            companion.reasons.push(format!("TEST_OF:{source}"));
            // The reduced view: a test may declare a hundred names, and they repeat the one of the file.
            related.push(tail_candidate(&index, root, &companion, request, params)?);
            if used + section("related", &related).section.tokens <= capacity {
                included.insert(candidate.id.clone());
                omitted.remove(&candidate.id);
                companions += 1;
            } else {
                related.pop();
            }
        }
    }
    let related_section = section("related", &related);
    let mut global: Vec<_> = state.map.files.iter().filter(|f| eligible(f)).collect();
    global.sort_by(|a, b| {
        b.rank_global
            .total_cmp(&a.rank_global)
            .then(a.id.cmp(&b.id))
    });
    let best_global = global.first().map_or(0.0, |f| f.rank_global);
    let minimum_global = global.last().map_or(0.0, |f| f.rank_global);
    let mut core = Vec::new();
    // El mínimo empatado no aporta centralidad significativa. core_files sigue siendo el tope explícito.
    for file in global
        .into_iter()
        .filter(|f| {
            f.rank_global > minimum_global
                && !below_relevance(f.rank_global, best_global, params.core_min_relative)
        })
        .take(core_files)
    {
        if included.contains(&file.id) {
            continue;
        }
        let candidate = Candidate {
            id: file.id.clone(),
            score: ranked
                .iter()
                .find(|c| c.id == file.id)
                .map_or(file.rank_global, |c| c.score),
            reasons: vec!["CORE".into()],
            anchor: false,
        };
        core.push(render(&candidate, RenderLevel::L0, None)?);
        let cost = section("core", &core).section.tokens;
        if cost <= (budget as f64 * params.core_fraction).floor() as usize
            && used + related_section.section.tokens + cost <= capacity
        {
            included.insert(file.id.clone());
            omitted.remove(&file.id);
        } else {
            core.pop();
        }
    }
    let excluded = ranked
        .iter()
        .filter(|c| !included.contains(&c.id))
        .take(20)
        .map(|c| ExcludedFile {
            id: c.id.clone(),
            score: c.score,
            reason: omitted.get(&c.id).unwrap_or(&"RANK_CUTOFF").to_string(),
        })
        .collect();
    let delta = |pairs: Vec<RenderedFile>| {
        pairs
            .into_iter()
            .map(|pair| delivery(pair, delivered))
            .collect::<Vec<_>>()
    };
    let (targets, related, core) = (delta(targets), delta(related), delta(core));
    Ok(Selection {
        core: section("core", &core),
        related: section("related", &related),
        targets: section("targets", &targets),
        files: targets
            .into_iter()
            .chain(related)
            .chain(core)
            .map(|p| p.0)
            .collect(),
        excluded,
    })
}
fn delivery((mut file, text): RenderedFile, delivered: &BTreeMap<String, String>) -> RenderedFile {
    file.hash = short_hash(&text);
    if delivered.get(&file.id) == Some(&file.hash) {
        let stub = render::unchanged(&file);
        file.unchanged = true;
        file.tokens = estimate_tokens(&stub);
        (file, stub)
    } else {
        (file, text)
    }
}

/// Una consulta literal sin otros objetivos puede resolverse con una referencia al AST.
pub(crate) fn locate(
    state: &MapState,
    ranked: &[Candidate],
    request: &crate::NormalizedRequest,
    inputs: &crate::ContextInputs,
    fixed: &[SectionText],
) -> Option<Selection> {
    let name = &request.task;
    if request.intent.is_some()
        || request.params.is_some()
        || !request.anchors.files.is_empty()
        || !request.anchors.symbols.is_empty()
        || inputs.task_scope.is_some()
        || inputs.skill.is_some()
        || inputs.requirements.is_some()
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '$'))
        || crate::intent::KEYWORDS
            .split_whitespace()
            .any(|word| name.eq_ignore_ascii_case(word))
    {
        return None;
    }
    let mut matches = state.map.symbols.iter().filter(|s| s.name == *name);
    let symbol = matches.next()?;
    if matches.next().is_some() || symbol.id.matches('#').count() != 1 {
        return None;
    }
    // Los artefactos no indexados (incluido .foker) no son contexto de cambios.
    if !inputs.dirty_files.is_empty()
        && ranked
            .iter()
            .any(|c| c.reasons.iter().any(|r| r == "DIRTY"))
    {
        return None;
    }
    let candidate = ranked.iter().find(|c| c.id == symbol.file())?;
    let source = state
        .map
        .files
        .binary_search_by(|f| f.id.cmp(&candidate.id))
        .ok()?;
    let range = &symbol.range;
    let body = format!(
        "{}\n{} [{}:{},{}:{}) (0-based, byte columns) {}",
        symbol.signature,
        symbol.id,
        range.start.line,
        range.start.col,
        range.end.line,
        range.end.col,
        state.map.files[source].hash
    );
    let mut file = PackFile {
        id: candidate.id.clone(),
        level: RenderLevel::L1,
        tokens: 0,
        score: candidate.score,
        reasons: vec!["SYMBOL_MENTION".into()],
        note: None,
        hash: String::new(),
        unchanged: false,
    };
    let text = render::file(&file, &body, request.explain);
    file.tokens = estimate_tokens(&text);
    let pair = delivery((file, text), &inputs.delivered);
    let related = section("related", std::slice::from_ref(&pair));
    let cost = related.section.tokens + fixed.iter().map(|s| s.section.tokens).sum::<usize>();
    (cost <= request.budget_tokens).then(|| Selection {
        files: vec![pair.0],
        core: section("core", &[]),
        targets: section("targets", &[]),
        excluded: Vec::new(),
        related,
    })
}

/// Huella corta de una entrada renderizada: 16 hex de blake3 (64 bits) bastan dentro de una tarea.
pub fn short_hash(text: &str) -> String {
    let full = foker_map::canonical::hash_bytes(text.as_bytes());
    let hex = full.strip_prefix("blake3:").unwrap_or(&full);
    hex.chars().take(16).collect()
}
/// Corte inclusivo; un máximo nulo no elimina candidatos.
fn below_relevance(score: f64, maximum: f64, fraction: f64) -> bool {
    fraction > 0.0 && maximum > 0.0 && score < maximum * fraction
}
