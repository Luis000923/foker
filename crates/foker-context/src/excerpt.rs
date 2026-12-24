//! Excerpts of files whose symbols do not describe them: scripts without functions, pages, templates, styles,
//! server configuration and unknown languages.
//!
//! A signature view of such a file is empty. The excerpt shows instead the lines that match the request, with
//! their surroundings, and counts what it leaves out. TypeScript, JavaScript and Rust keep their signature views
//! unless they declare nothing.
use crate::{ContextParams, estimate_tokens, normalize::fold_inflection};
use foker_map::{build::MapState, language::Language, model::MapSymbol, text::subterms};
use std::collections::{BTreeMap, BTreeSet};

/// Lines shown around a matching line.
const AROUND: usize = 3;
/// Fraction of the lines that top-level symbols must cover to describe a file by themselves.
const COVERED: f64 = 0.5;

/// Words of the request, with those of its lexicon expansion.
pub(crate) struct Terms(BTreeSet<String>);

impl Terms {
    pub(crate) fn new(task: &str, params: &ContextParams) -> Self {
        let tokens = crate::normalize::tokenize(task);
        let expanded = crate::seeds::expanded_terms(&tokens, params);
        Self(
            tokens
                .terms
                .iter()
                .chain(&expanded)
                .map(|t| fold_inflection(t))
                .collect(),
        )
    }

    fn matches(&self, line: &str) -> BTreeSet<String> {
        subterms(line)
            .iter()
            .filter(|part| part.len() > 1)
            .map(|part| fold_inflection(part))
            .filter(|part| self.0.contains(part))
            .collect()
    }
}

/// Whether the symbols of a file leave most of it out.
pub(crate) fn is_loose(
    state: &MapState,
    id: &str,
    declared: &[&MapSymbol],
    exported: &[&MapSymbol],
) -> bool {
    let Some(file) = state.map.files.iter().find(|f| f.id == id) else {
        return false;
    };
    if Language::from_id(id).is_some_and(Language::is_ecosystem_native) {
        // A browser script that runs on load has nothing to list. A module that re-exports does.
        return declared.is_empty()
            && exported.is_empty()
            && file.kind == foker_map::model::FileKind::Source;
    }
    let covered: usize = declared
        .iter()
        .filter(|s| s.parent.is_none() && s.kind != foker_map::parse::SymbolKind::Namespace)
        .map(|s| (s.range.end.line - s.range.start.line + 1) as usize)
        .sum();
    (covered as f64) < f64::from(file.lines) * COVERED
}

/// An excerpt of a text and how many lines it shows.
pub(crate) struct Excerpt {
    pub(crate) body: String,
    pub(crate) shown: usize,
    pub(crate) total: usize,
}

/// The whole text if it fits in `limit` tokens; otherwise, the best matching lines that fit.
pub(crate) fn excerpt(text: &str, terms: &Terms, limit: usize) -> Excerpt {
    let lines: Vec<&str> = text.lines().collect();
    let total = lines.len();
    if estimate_tokens(text) <= limit {
        return Excerpt {
            body: text.trim_end().to_owned(),
            shown: total,
            total,
        };
    }
    let found: Vec<BTreeSet<String>> = lines.iter().map(|l| terms.matches(l)).collect();
    // A word that is on every other line does not locate anything.
    let mut frequency: BTreeMap<&str, usize> = BTreeMap::new();
    for word in found.iter().flatten() {
        *frequency.entry(word).or_insert(0) += 1;
    }
    let weight = |at: usize| -> f64 {
        found[at]
            .iter()
            .map(|w| libm::log(1.0 + total as f64 / frequency[w.as_str()] as f64))
            .sum()
    };
    let mut order: Vec<(f64, usize)> = (0..total)
        .filter(|at| !found[*at].is_empty())
        .map(|at| {
            let near: f64 = (at.saturating_sub(AROUND)..(at + AROUND + 1).min(total))
                .filter(|n| *n != at)
                .map(weight)
                .sum();
            (weight(at) + near * 0.3, at)
        })
        .collect();
    order.sort_by(|a, b| b.0.total_cmp(&a.0).then(a.1.cmp(&b.1)));
    if order.is_empty() {
        // Nothing matches: the beginning says what the file is.
        order.push((0.0, 0));
    }
    let mut shown: BTreeSet<usize> = BTreeSet::new();
    let mut best = String::new();
    for (_, at) in order {
        let mut next = shown.clone();
        next.extend(at.saturating_sub(AROUND)..(at + AROUND + 1).min(total));
        if next.len() == shown.len() {
            continue;
        }
        let body = render(&lines, &next);
        if estimate_tokens(&body) > limit {
            break;
        }
        shown = next;
        best = body;
    }
    Excerpt {
        shown: shown.len(),
        body: best,
        total,
    }
}

fn render(lines: &[&str], shown: &BTreeSet<usize>) -> String {
    let mut out = Vec::new();
    let mut next = 0;
    for &at in shown {
        if at > next {
            out.push(format!("… {}–{}", next + 1, at));
        }
        out.push(lines[at].trim_end().to_owned());
        next = at + 1;
    }
    if next < lines.len() {
        out.push(format!("… {}–{}", next + 1, lines.len()));
    }
    out.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shows_the_matching_lines_and_counts_the_rest() {
        let mut lines: Vec<String> = (1..=200).map(|n| format!("$x{n} = {n};")).collect();
        lines[99] = "if (!valid_email($email)) { die('bad'); }".into();
        let text = lines.join("\n");
        let terms = Terms::new("validate the email", &ContextParams::default());
        let result = excerpt(&text, &terms, 100);
        assert!(result.body.contains("valid_email"));
        assert!(result.body.starts_with("… 1–96\n"));
        assert!(result.body.ends_with("… 104–200"));
        assert_eq!((result.shown, result.total), (7, 200));
    }

    #[test]
    fn small_files_are_complete_and_unmatched_ones_show_their_start() {
        let terms = Terms::new("email", &ContextParams::default());
        assert_eq!(excerpt("a\nb\n", &terms, 100).body, "a\nb");
        let text = "line of text here\n".repeat(200);
        let result = excerpt(&text, &terms, 60);
        assert!(result.body.starts_with("line of text"));
        assert!(result.shown < 10);
    }

    #[test]
    fn a_line_longer_than_the_limit_is_left_out() {
        let terms = Terms::new("email", &ContextParams::default());
        let result = excerpt(&"email ".repeat(5000), &terms, 50);
        assert_eq!((result.body.as_str(), result.shown), ("", 0));
    }
}
