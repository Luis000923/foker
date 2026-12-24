//! Full-text lexical evidence over the files of the map (ADR-061).
//!
//! Words are indexed by their subterms and, when compound, also whole, so that `fromNative` in the
//! request prefers the files that write that identifier over files that merely mention `native`.
//!
//! Three BM25 fields per file — full content, path and symbol names/signatures/docs — are scored
//! separately, normalized to their own maximum and summed with fixed weights, so that a long body
//! never drowns a matching path. Only the query terms are counted: the index is built per request
//! from the files already admitted by the map (secret, ignored and generated files never are), and
//! nothing of their content leaves this module except which query terms matched.
use crate::{ContextParams, normalize::fold_inflection, rank::eligible};
use foker_map::{build::MapState, model::ProjectMap, text::subterms};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
};
use unicode_normalization::{IsNormalized, UnicodeNormalization, is_nfc_quick};

/// A file whose lines average more bytes than this is minified or packed data.
const MINIFIED_LINE_BYTES: usize = 500;

/// Weight of the lexicon alternatives relative to the words of the request.
const EXPANSION_WEIGHT: f64 = 0.6;

/// Combined lexical evidence of one file.
#[derive(Debug, Clone, PartialEq)]
pub struct Match {
    /// Score in (0, 1], relative to the best file of the map.
    pub score: f64,
    /// Query terms found in any field, sorted.
    pub terms: Vec<String>,
}

/// Query keys (folded) with their weight and the term shown as a reason.
struct Query(BTreeMap<String, (f64, String)>);

impl Query {
    fn new(terms: &[String], expanded: &[String], identifiers: &[String]) -> Self {
        let mut keys = BTreeMap::new();
        for identifier in identifiers {
            if subterms(identifier).len() > 1 {
                keys.insert(whole_key(identifier), (1.0, identifier.clone()));
            }
        }
        for term in terms {
            keys.entry(fold_inflection(term))
                .or_insert((1.0, term.clone()));
        }
        for term in expanded {
            keys.entry(fold_inflection(term))
                .or_insert((EXPANSION_WEIGHT, term.clone()));
        }
        Self(keys)
    }
}

/// Key of an unsplit identifier; `=` cannot occur in a subterm.
fn whole_key(word: &str) -> String {
    format!("={}", word.to_lowercase())
}

/// Occurrences of the query keys in one field of one file, and its length in subterms.
#[derive(Default)]
struct Field<'q> {
    counts: BTreeMap<&'q str, usize>,
    len: usize,
}

impl<'q> Field<'q> {
    /// `seen` memoizes the split of each distinct word: source code repeats the same identifiers.
    fn read(&mut self, text: &str, query: &'q Query, seen: &mut Words<'q>) {
        // A decomposed accent is not alphanumeric and would cut the word in two.
        let composed;
        let text = if text.is_ascii() || is_nfc_quick(text.chars()) == IsNormalized::Yes {
            text
        } else {
            composed = text.nfc().collect::<String>();
            &composed
        };
        for word in text.split(|c: char| !(c.is_alphanumeric() || c == '_')) {
            let word = word.trim_matches('_');
            if word.len() < 2 {
                continue;
            }
            if !seen.contains_key(word) {
                let parts = subterms(word);
                let whole = (parts.len() > 1)
                    .then(|| query.0.get_key_value(&whole_key(word)))
                    .flatten();
                let hits = parts
                    .iter()
                    .filter(|part| part.len() > 1)
                    .filter_map(|part| query.0.get_key_value(&fold_inflection(part)))
                    .chain(whole)
                    .map(|(key, _)| key.as_str())
                    .collect();
                seen.insert(word.to_owned(), (parts.len(), hits));
            }
            let (len, hits) = &seen[word];
            self.len += len;
            for key in hits {
                *self.counts.entry(key).or_insert(0) += 1;
            }
        }
    }
}

type Words<'q> = std::collections::HashMap<String, (usize, Vec<&'q str>)>;

/// BM25 of one field over all files, divided by its maximum.
fn bm25(fields: &[Field<'_>], query: &Query, params: &ContextParams) -> Vec<f64> {
    let documents = fields.len() as f64;
    let average = (fields.iter().map(|f| f.len).sum::<usize>() as f64 / documents).max(1.0);
    let mut frequencies: BTreeMap<&str, usize> = BTreeMap::new();
    for field in fields {
        for key in field.counts.keys() {
            *frequencies.entry(key).or_insert(0) += 1;
        }
    }
    let mut scores: Vec<f64> = fields
        .iter()
        .map(|field| {
            field
                .counts
                .iter()
                .map(|(key, &count)| {
                    let df = frequencies[key] as f64;
                    let idf = libm::log(1.0 + (documents - df + 0.5) / (df + 0.5));
                    let tf = count as f64;
                    let norm = 1.0 - params.bm25_b + params.bm25_b * field.len as f64 / average;
                    query.0[*key].0 * idf * tf * (params.bm25_k1 + 1.0)
                        / (tf + params.bm25_k1 * norm)
                })
                .sum()
        })
        .collect();
    let max = scores.iter().copied().fold(0.0, f64::max);
    if max > 0.0 {
        for score in &mut scores {
            *score /= max;
        }
    }
    scores
}

/// Scores every eligible file of the map against the request terms and their lexicon expansion.
/// A file that cannot be read any more only loses its content field.
pub fn search(
    state: &MapState,
    root: &Path,
    terms: &[String],
    expanded: &[String],
    identifiers: &[String],
    params: &ContextParams,
) -> BTreeMap<String, Match> {
    let query = Query::new(terms, expanded, identifiers);
    let files: Vec<_> = state.map.files.iter().filter(|f| eligible(f)).collect();
    if query.0.is_empty() || files.is_empty() {
        return BTreeMap::new();
    }
    let symbols = symbol_texts(&state.map);
    let mut seen = Words::new();
    let mut content = Vec::with_capacity(files.len());
    let mut paths = Vec::with_capacity(files.len());
    let mut declarations = Vec::with_capacity(files.len());
    for file in &files {
        let mut path = Field::default();
        path.read(&file.id, &query, &mut seen);
        let mut body = Field::default();
        body.read(&file.id, &query, &mut seen);
        let text = crate::render::read(root, &file.id).ok();
        // A minified file repeats every word of its source: only its path speaks for it.
        let packed = text.as_deref().is_some_and(minified);
        if let Some(text) = text.as_deref().filter(|_| !packed) {
            body.read(text, &query, &mut seen);
        }
        let mut declared = Field::default();
        declared.read(&file.id, &query, &mut seen);
        for text in symbols.get(file.id.as_str()).into_iter().flatten() {
            if !packed {
                declared.read(text, &query, &mut seen);
            }
        }
        content.push(body);
        paths.push(path);
        declarations.push(declared);
    }
    let fields = [
        (params.content_weight, content),
        (params.path_weight, paths),
        (params.symbol_weight, declarations),
    ];
    let mut scores = vec![0.0; files.len()];
    let mut matched = vec![BTreeSet::new(); files.len()];
    for (weight, field) in &fields {
        if *weight == 0.0 {
            continue;
        }
        for (index, score) in bm25(field, &query, params).into_iter().enumerate() {
            scores[index] += weight * score;
            matched[index].extend(
                field[index]
                    .counts
                    .keys()
                    .map(|key| query.0[*key].1.clone()),
            );
        }
    }
    let max = scores.iter().copied().fold(0.0, f64::max);
    files
        .iter()
        .zip(scores)
        .zip(matched)
        .filter(|((_, score), _)| *score > 0.0)
        .map(|((file, score), terms)| {
            (
                file.id.clone(),
                Match {
                    score: score / max,
                    terms: terms.into_iter().collect(),
                },
            )
        })
        .collect()
}

fn minified(text: &str) -> bool {
    text.len() / text.lines().count().max(1) > MINIFIED_LINE_BYTES
}

/// Names, signatures and docs of every symbol, exported or not, by declaring file.
fn symbol_texts(map: &ProjectMap) -> BTreeMap<&str, Vec<&str>> {
    let mut texts: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for symbol in &map.symbols {
        let entry = texts.entry(symbol.file()).or_default();
        entry.push(&symbol.name);
        entry.push(&symbol.signature);
        if let Some(doc) = &symbol.doc {
            entry.push(doc);
        }
    }
    texts
}
