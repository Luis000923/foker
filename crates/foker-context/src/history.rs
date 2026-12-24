//! What the repository changed the last times it was asked for something similar (ADR-069).
//!
//! The history of a repository knows dependencies that no import shows: the template of a page, the file that
//! carries the version, the configuration behind a feature. Earlier changes are compared with the request by
//! their subject and vote for the files they touched. Subjects are written by anybody who ever committed: they
//! only move a score and never reach the pack.
use crate::normalize::{Tokens, fold_inflection, tokenize};
use foker_map::model::ProjectMap;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

/// One earlier change, newest first in [`crate::ContextInputs::history`].
#[derive(Debug, Clone, Default, Serialize)]
pub struct Change {
    /// First line of its message.
    pub subject: String,
    /// Files it touched, relative to the project.
    pub files: Vec<String>,
}

/// Fewer changes than this say little about how the project works.
const ENOUGH: usize = 12;
/// A change of more files is a sweep (format, rename, release of everything), not an answer to a request.
const SWEEP: usize = 20;

/// Score in (0, 1] of the files that similar changes touched. The best one gets how similar the closest change
/// was, so that a history without anything alike does not speak.
pub fn search(map: &ProjectMap, tokens: &Tokens, history: &[Change]) -> BTreeMap<String, f64> {
    let changes: Vec<(BTreeSet<String>, &[String])> = history
        .iter()
        .filter(|c| (1..=SWEEP).contains(&c.files.len()))
        .map(|c| (keys(&tokenize(&c.subject)), c.files.as_slice()))
        .collect();
    let query = keys(tokens);
    if changes.len() < ENOUGH || query.is_empty() {
        return BTreeMap::new();
    }
    let total = changes.len() as f64;
    let weights: BTreeMap<&str, f64> = query
        .iter()
        .map(|term| {
            let df = changes.iter().filter(|(t, _)| t.contains(term)).count() as f64;
            // A word that no change ever used is still part of what was asked, and keeps the others from
            // looking like a full match.
            (
                term.as_str(),
                libm::log(1.0 + (total - df + 0.5) / (df + 0.5)),
            )
        })
        .collect();
    let whole: f64 = weights.values().sum();
    let mut closest = 0.0f64;
    let mut votes: BTreeMap<&str, f64> = BTreeMap::new();
    for (terms, files) in &changes {
        let alike = weights
            .iter()
            .filter(|(term, _)| terms.contains(**term))
            .map(|(_, weight)| weight)
            .sum::<f64>()
            / whole;
        if alike <= 0.0 {
            continue;
        }
        closest = closest.max(alike);
        let vote = alike * alike / libm::sqrt(files.len() as f64);
        for file in *files {
            *votes.entry(file).or_insert(0.0) += vote;
        }
    }
    // A file that no longer exists had its reasons, and they are not of this request.
    votes.retain(|id, _| {
        map.files
            .binary_search_by(|f| f.id.as_str().cmp(id))
            .is_ok()
    });
    let best = votes.values().copied().fold(0.0, f64::max);
    votes
        .into_iter()
        .map(|(id, vote)| (id.to_owned(), vote / best * closest))
        .collect()
}

fn keys(tokens: &Tokens) -> BTreeSet<String> {
    tokens.terms.iter().map(|t| fold_inflection(t)).collect()
}
