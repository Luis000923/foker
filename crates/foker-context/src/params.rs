//! Parámetros internos de calibración; no son configuración pública de CLI/MCP.
use crate::{ContextError, Intent};
use serde::{Deserialize, Serialize};
/// Pesos y umbrales efectivos; recuperación léxica ampliada según ADR-028.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ContextParams {
    /// Tope por no ancla como fracción de B (ADR-036 D1); 0 lo desactiva.
    #[serde(skip_serializing_if = "related_max_fraction_predeterminado")]
    pub related_max_fraction: f64,
    /// Firmas focales L1 para no anclas grandes (ADR-036 D2).
    #[serde(skip_serializing_if = "related_focal_predeterminado")]
    pub related_focal: bool,
    /// Rescate focal/L0 de anclas cuyo mínimo L1 no cabe (ADR-036 D3).
    #[serde(skip_serializing_if = "anchor_overflow_focal_predeterminado")]
    pub anchor_overflow_focal: bool,
    /// Desambiguación de menciones por paquete nombrado (ADR-036 D4).
    #[serde(skip_serializing_if = "package_mentions_predeterminado")]
    pub package_mentions: bool,
    /// BM25 over the full content of each file (ADR-061); 0 restores the exports-only index.
    #[serde(skip_serializing_if = "content_weight_is_default")]
    pub content_weight: f64,
    /// BM25 over paths, added to `content_weight`.
    #[serde(skip_serializing_if = "path_weight_is_default")]
    pub path_weight: f64,
    /// BM25 over all symbol names, signatures and docs.
    #[serde(skip_serializing_if = "symbol_weight_is_default")]
    pub symbol_weight: f64,
    /// Share of the lexical score added to the PageRank score (both over their maximum).
    #[serde(skip_serializing_if = "lexical_blend_is_default")]
    pub lexical_blend: f64,
    /// Lowest lexical score, over the best one, that receives `lexical_blend`.
    #[serde(skip_serializing_if = "lexical_floor_is_default")]
    pub lexical_floor: f64,
    /// Weight as a seed of the files that similar earlier changes touched (ADR-069); 0 ignores the history.
    #[serde(skip_serializing_if = "history_weight_is_default")]
    pub history_weight: f64,
    /// Share of the history score added to the PageRank score.
    #[serde(skip_serializing_if = "history_blend_is_default")]
    pub history_blend: f64,
    /// Lowest history score that counts.
    #[serde(skip_serializing_if = "history_floor_is_default")]
    pub history_floor: f64,
    /// Most files that the history proposes.
    #[serde(skip_serializing_if = "history_top_is_default")]
    pub history_top: usize,
    /// Expansión léxica es/en v1, desactivable para medir el baseline.
    #[serde(skip_serializing_if = "expansion_predeterminada")]
    pub lexical_expansion: bool,
    /// Plegado flexivo es/en en BM25 (ADR-032), desactivable para medir el baseline.
    #[serde(skip_serializing_if = "plegado_predeterminado")]
    pub inflection_folding: bool,
    /// Contenido completo de L2 no ancla si cuesta como máximo estos tokens más (ADR-034); 0 lo desactiva.
    #[serde(skip_serializing_if = "pequeno_completo_predeterminado")]
    pub small_full_max_extra: usize,
    /// Vista focal de anclas cuyo L3 supera estos tokens y no cabe (ADR-033); 0 la desactiva.
    #[serde(skip_serializing_if = "focal_min_predeterminado")]
    pub focal_min_tokens: usize,
    /// Máximo de símbolos focales añadidos por BM25; anclas e identificadores citados siempre entran.
    #[serde(skip_serializing_if = "focal_max_predeterminado")]
    pub focal_max_symbols: usize,
    /// Corte léxico relativo al mejor símbolo del archivo para entrar en el foco.
    #[serde(skip_serializing_if = "focal_relativo_predeterminado")]
    pub focal_relative: f64,
    /// Corte BM25 relativo al máximo; cero conserva top-k.
    #[serde(skip_serializing_if = "corte_bm25_predeterminado")]
    pub bm25_min_relative: f64,
    /// Corte del ranking opcional relativo al máximo; cero lo desactiva.
    #[serde(skip_serializing_if = "relevancia_predeterminada")]
    pub relevance_fraction: f64,
    /// Corte de suficiencia relativo al mejor no-ancla (ADR-031).
    #[serde(skip_serializing_if = "suficiencia_predeterminada")]
    pub sufficiency_fraction: f64,
    /// Máximos L2/L1 por fix, test, refactor, add, modify, explain.
    #[serde(skip_serializing_if = "limites_related_predeterminados")]
    pub related_limits: [usize; 6],
    /// Máximos L0 por intención en el mismo orden.
    #[serde(skip_serializing_if = "limites_outline_predeterminados")]
    pub outline_limits: [usize; 6],
    /// Corte relativo del core respecto de su mejor PageRank global.
    #[serde(skip_serializing_if = "corte_core_predeterminado")]
    pub core_min_relative: f64,
    /// Corte de related respecto al mejor opcional; los vecinos directos de un ancla lo evitan.
    #[serde(skip_serializing_if = "corte_related_predeterminado")]
    pub related_min_relative: f64,
    /// Fracción del presupuesto que related ocupa antes de aplicar `related_min_relative`.
    #[serde(skip_serializing_if = "franquicia_related_predeterminada")]
    pub related_free_fraction: f64,
    /// Parámetro w_anchor (default 1.0).
    pub w_anchor: f64,
    /// Parámetro mention_factor (default 0.8).
    pub mention_factor: f64,
    /// Parámetro w_lex (default 0.6).
    pub w_lex: f64,
    /// Parámetro bm25_top (default 20).
    pub bm25_top: usize,
    /// Parámetro w_dirty (default 0.3).
    pub w_dirty: f64,
    /// Parámetro w_task_scope (default 0.5).
    pub w_task_scope: f64,
    /// Parámetro w_skill (default 0.5).
    pub w_skill: f64,
    /// Parámetro r_fix (default 0.5).
    pub r_fix: f64,
    /// Parámetro r_modify (default 0.5).
    pub r_modify: f64,
    /// Parámetro r_test (default 0.4).
    pub r_test: f64,
    /// Parámetro r_refactor (default 0.7).
    pub r_refactor: f64,
    /// Parámetro r_add (default 0.1).
    pub r_add: f64,
    /// Parámetro r_explain (default 0.3).
    pub r_explain: f64,
    /// Parámetro test_factor (default 1.5).
    pub test_factor: f64,
    /// Parámetro l2_count (default 5).
    pub l2_count: usize,
    /// Parámetro anchor_fraction (default 0.4).
    pub anchor_fraction: f64,
    /// Parámetro margin_fraction (default 0.05).
    pub margin_fraction: f64,
    /// Parámetro l0_count (default 30).
    pub l0_count: usize,
    /// Parámetro l0_min_fraction (default 0.03).
    pub l0_min_fraction: f64,
    /// Parámetro core_files (default 15).
    pub core_files: usize,
    /// Parámetro core_fraction (default 0.025).
    pub core_fraction: f64,
    /// Parámetro bm25_k1 (default 1.2).
    pub bm25_k1: f64,
    /// Parámetro bm25_b (default 0.75).
    pub bm25_b: f64,
}
impl Default for ContextParams {
    fn default() -> Self {
        Self {
            // ADR-036, segundo paso: congelada solo con calibration y barreras A/self.
            related_max_fraction: 0.25,
            related_focal: true,
            anchor_overflow_focal: false,
            package_mentions: true,
            content_weight: 1.0,
            path_weight: 0.5,
            symbol_weight: 0.5,
            lexical_blend: 0.75,
            lexical_floor: 0.35,
            // ADR-069: measured on development repositories only.
            history_weight: 0.0,
            history_blend: 1.2,
            history_floor: 0.03,
            history_top: 20,
            lexical_expansion: true,
            inflection_folding: false,
            small_full_max_extra: 64,
            focal_min_tokens: 500,
            focal_max_symbols: 5,
            focal_relative: 0.5,
            bm25_min_relative: 0.0,
            relevance_fraction: 0.01,
            sufficiency_fraction: 0.025,
            related_limits: [64, 64, 96, 64, 64, 96],
            outline_limits: [0; 6],
            core_min_relative: 0.1,
            related_min_relative: 0.35,
            related_free_fraction: 0.15,
            w_anchor: 1.0,
            mention_factor: 0.8,
            w_lex: 0.6,
            bm25_top: 20,
            w_dirty: 0.3,
            w_task_scope: 0.5,
            w_skill: 0.5,
            r_fix: 0.5,
            r_modify: 0.5,
            r_test: 0.4,
            r_refactor: 0.7,
            r_add: 0.1,
            r_explain: 0.3,
            test_factor: 1.5,
            l2_count: 5,
            anchor_fraction: 0.4,
            margin_fraction: 0.05,
            l0_count: 30,
            l0_min_fraction: 0.03,
            core_files: 15,
            // ADR-062 and ADR-069: files central to the repository, not to the request, get little room.
            core_fraction: 0.025,
            bm25_k1: 1.2,
            bm25_b: 0.75,
        }
    }
}
impl ContextParams {
    /// Adapta los números JS sin truncar fracciones ni desbordar enteros.
    pub fn with_counts(mut self, counts: [Option<f64>; 4]) -> Result<Self, ContextError> {
        for (target, value) in [
            &mut self.bm25_top,
            &mut self.l2_count,
            &mut self.l0_count,
            &mut self.core_files,
        ]
        .into_iter()
        .zip(counts)
        {
            if let Some(value) = value {
                if !value.is_finite() || !(0.0..=10000.0).contains(&value) || value.fract() != 0.0 {
                    return Err(ContextError::InvalidInput(
                        "params requiere límites enteros entre 0 y 10000".into(),
                    ));
                }
                *target = value as usize;
            }
        }
        Ok(self)
    }

    /// Valida valores antes de calcular scores o presupuestos.
    pub fn validate(&self) -> Result<(), ContextError> {
        let weights = [
            self.related_max_fraction,
            self.sufficiency_fraction,
            self.core_min_relative,
            self.related_min_relative,
            self.related_free_fraction,
            self.bm25_min_relative,
            self.relevance_fraction,
            self.w_anchor,
            self.mention_factor,
            self.w_lex,
            self.w_dirty,
            self.w_task_scope,
            self.w_skill,
            self.r_fix,
            self.r_modify,
            self.r_test,
            self.r_refactor,
            self.r_add,
            self.r_explain,
            self.test_factor,
            self.anchor_fraction,
            self.margin_fraction,
            self.l0_min_fraction,
            self.core_fraction,
            self.bm25_k1,
            self.bm25_b,
            self.focal_relative,
            self.content_weight,
            self.path_weight,
            self.symbol_weight,
            self.lexical_blend,
            self.lexical_floor,
            self.history_weight,
            self.history_blend,
            self.history_floor,
        ];
        if weights
            .iter()
            .any(|v| !v.is_finite() || *v < 0.0 || *v > 100.0)
            || [
                self.related_max_fraction,
                self.sufficiency_fraction,
                self.core_min_relative,
                self.related_min_relative,
                self.related_free_fraction,
                self.bm25_min_relative,
                self.relevance_fraction,
                self.anchor_fraction,
                self.margin_fraction,
                self.l0_min_fraction,
                self.core_fraction,
                self.bm25_b,
                self.focal_relative,
                self.lexical_floor,
                self.history_floor,
            ]
            .iter()
            .any(|v| *v > 1.0)
            || self.bm25_k1 == 0.0
            || self.focal_min_tokens > 200_000
            || self.small_full_max_extra > 200_000
            || [
                self.bm25_top,
                self.l2_count,
                self.l0_count,
                self.core_files,
                self.focal_max_symbols,
                self.history_top,
            ]
            .iter()
            .chain(self.related_limits.iter())
            .chain(self.outline_limits.iter())
            .any(|v| *v > 10000)
        {
            return Err(ContextError::InvalidInput("params fuera de rango".into()));
        }
        Ok(())
    }
    /// Límites de suficiencia; las anclas no consumen estos máximos.
    pub fn limits(&self, intent: Intent) -> (usize, usize) {
        let index = match intent {
            Intent::Fix => 0,
            Intent::Test => 1,
            Intent::Refactor => 2,
            Intent::Add => 3,
            Intent::Modify => 4,
            Intent::Explain => 5,
        };
        (
            self.related_limits[index],
            self.outline_limits[index].min(self.l0_count),
        )
    }
    /// Factor de aristas inversas por intención.
    pub fn reverse(&self, intent: Intent) -> f64 {
        match intent {
            Intent::Fix => self.r_fix,
            Intent::Modify => self.r_modify,
            Intent::Test => self.r_test,
            Intent::Refactor => self.r_refactor,
            Intent::Add => self.r_add,
            Intent::Explain => self.r_explain,
        }
    }
}

// Los campos añadidos se omiten cuando coinciden con los defaults de ADR-028:
// los overrides anteriores conservan la forma JSON reconocida por el esquema v1.
fn pequeno_completo_predeterminado(value: &usize) -> bool {
    *value == ContextParams::default().small_full_max_extra
}
fn focal_min_predeterminado(value: &usize) -> bool {
    *value == ContextParams::default().focal_min_tokens
}
fn focal_max_predeterminado(value: &usize) -> bool {
    *value == ContextParams::default().focal_max_symbols
}
fn focal_relativo_predeterminado(value: &f64) -> bool {
    *value == ContextParams::default().focal_relative
}
fn plegado_predeterminado(value: &bool) -> bool {
    *value == ContextParams::default().inflection_folding
}
fn expansion_predeterminada(value: &bool) -> bool {
    *value == ContextParams::default().lexical_expansion
}
fn corte_bm25_predeterminado(value: &f64) -> bool {
    *value == ContextParams::default().bm25_min_relative
}
fn relevancia_predeterminada(value: &f64) -> bool {
    *value == ContextParams::default().relevance_fraction
}

fn suficiencia_predeterminada(value: &f64) -> bool {
    *value == ContextParams::default().sufficiency_fraction
}
fn limites_related_predeterminados(value: &[usize; 6]) -> bool {
    *value == ContextParams::default().related_limits
}
fn limites_outline_predeterminados(value: &[usize; 6]) -> bool {
    *value == ContextParams::default().outline_limits
}
fn franquicia_related_predeterminada(value: &f64) -> bool {
    *value == ContextParams::default().related_free_fraction
}
fn corte_related_predeterminado(value: &f64) -> bool {
    *value == ContextParams::default().related_min_relative
}
fn corte_core_predeterminado(value: &f64) -> bool {
    *value == ContextParams::default().core_min_relative
}

fn related_max_fraction_predeterminado(value: &f64) -> bool {
    *value == ContextParams::default().related_max_fraction
}

fn related_focal_predeterminado(value: &bool) -> bool {
    *value == ContextParams::default().related_focal
}

fn anchor_overflow_focal_predeterminado(value: &bool) -> bool {
    *value == ContextParams::default().anchor_overflow_focal
}

fn package_mentions_predeterminado(value: &bool) -> bool {
    *value == ContextParams::default().package_mentions
}
fn content_weight_is_default(value: &f64) -> bool {
    *value == ContextParams::default().content_weight
}
fn path_weight_is_default(value: &f64) -> bool {
    *value == ContextParams::default().path_weight
}
fn symbol_weight_is_default(value: &f64) -> bool {
    *value == ContextParams::default().symbol_weight
}
fn lexical_blend_is_default(value: &f64) -> bool {
    *value == ContextParams::default().lexical_blend
}
fn lexical_floor_is_default(value: &f64) -> bool {
    *value == ContextParams::default().lexical_floor
}
fn history_weight_is_default(value: &f64) -> bool {
    *value == ContextParams::default().history_weight
}
fn history_blend_is_default(value: &f64) -> bool {
    *value == ContextParams::default().history_blend
}
fn history_floor_is_default(value: &f64) -> bool {
    *value == ContextParams::default().history_floor
}
fn history_top_is_default(value: &usize) -> bool {
    *value == ContextParams::default().history_top
}
