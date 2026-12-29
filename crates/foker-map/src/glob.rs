//! Globs con una única semántica para todo Foker (`matchGlobs` en la API nativa).
//!
//! - Se evalúan sobre ids normalizados (POSIX, relativos al root).
//! - `*` y `?` no cruzan `/`; `**` cruza cualquier número de directorios.
//! - Un glob sin `/` se compara con el nombre del archivo a cualquier profundidad
//!   (`.env` casa con `.env` y con `apps/web/.env`), como en `.gitignore`.
//! - Un glob que termina en `/**` casa con todo lo que hay bajo ese directorio.

use std::cell::RefCell;

use globset::{GlobBuilder, GlobSet, GlobSetBuilder};

/// Error al compilar un glob.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("glob inválido {glob:?}: {message}")]
pub struct GlobError {
    /// Glob original.
    pub glob: String,
    /// Motivo.
    pub message: String,
}

/// Conjunto compilado de globs.
#[derive(Debug, Clone)]
pub struct GlobMatcher {
    set: GlobSet,
    empty: bool,
}

impl GlobMatcher {
    /// Compila `globs`. Con `case_insensitive` ignora mayúsculas (útil para globs de secretos).
    pub fn new<S: AsRef<str>>(globs: &[S], case_insensitive: bool) -> Result<Self, GlobError> {
        let mut builder = GlobSetBuilder::new();
        for glob in globs {
            let original = glob.as_ref();
            let trimmed = original.trim_start_matches("./");
            let pattern = if trimmed.contains('/') {
                trimmed.to_owned()
            } else {
                format!("**/{trimmed}")
            };
            let compiled = GlobBuilder::new(&pattern)
                .literal_separator(true)
                .case_insensitive(case_insensitive)
                .backslash_escape(true)
                .empty_alternates(true)
                .build()
                .map_err(|e| GlobError {
                    glob: original.to_owned(),
                    message: e.kind().to_string(),
                })?;
            builder.add(compiled);
        }
        let set = builder.build().map_err(|e| GlobError {
            glob: String::new(),
            message: e.to_string(),
        })?;
        Ok(GlobMatcher {
            set,
            empty: globs.is_empty(),
        })
    }

    /// `true` si algún glob casa con el id.
    pub fn is_match(&self, id: &str) -> bool {
        !self.empty && self.set.is_match(id)
    }

    /// `true` si no hay globs.
    pub fn is_empty(&self) -> bool {
        self.empty
    }
}

/// How many lists of globs are kept compiled. The engine uses a few fixed lists, each of them for every file.
const KEPT: usize = 32;
thread_local! {
    /// Most recent last. The key is the whole list, so a hit gives what compiling it again would give.
    static COMPILED: RefCell<Vec<(Vec<String>, GlobMatcher)>> = const { RefCell::new(Vec::new()) };
}

/// `true` si algún glob de `globs` casa con `id`. Globs inválidos → `Err`.
pub fn match_globs<S: AsRef<str>>(id: &str, globs: &[S]) -> Result<bool, GlobError> {
    let same = |kept: &[String]| {
        kept.len() == globs.len() && kept.iter().zip(globs).all(|(a, b)| a == b.as_ref())
    };
    COMPILED.with_borrow_mut(|kept| {
        if let Some(at) = kept.iter().position(|(list, _)| same(list)) {
            kept[at..].rotate_left(1);
        } else {
            // An invalid list is not kept: it fails each time.
            let matcher = GlobMatcher::new(globs, false)?;
            if kept.len() == KEPT {
                kept.remove(0);
            }
            kept.push((
                globs.iter().map(|g| g.as_ref().to_owned()).collect(),
                matcher,
            ));
        }
        Ok(kept.last().is_some_and(|(_, matcher)| matcher.is_match(id)))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_kept_list_answers_as_a_new_one() {
        let ids = [
            "src/a.ts",
            "src/x/b.rs",
            ".env",
            "apps/web/.env",
            "data/1",
            "a,b",
        ];
        // More lists than are kept, asked for in turns, and lists that differ only in order, case or division.
        let mut lists: Vec<Vec<String>> =
            (0..KEPT + 8).map(|n| vec![format!("data/{n}")]).collect();
        for list in [
            &["src/**", ".env"][..],
            &[".env", "src/**"],
            &["SRC/**"],
            &["a,b"],
            &["a", "b"],
            &[],
        ] {
            lists.push(list.iter().map(|g| (*g).to_owned()).collect());
        }
        for _ in 0..3 {
            for list in &lists {
                for id in ids {
                    let fresh = GlobMatcher::new(list, false).unwrap().is_match(id);
                    assert_eq!(match_globs(id, list).unwrap(), fresh, "{id} {list:?}");
                }
            }
        }
        assert!(COMPILED.with_borrow(|kept| kept.len()) <= KEPT);
    }

    #[test]
    fn an_invalid_list_fails_each_time() {
        for _ in 0..2 {
            assert!(match_globs("a", &["ok", "[z-a]"]).is_err());
        }
        assert!(match_globs("a", &["a"]).unwrap());
    }
}
