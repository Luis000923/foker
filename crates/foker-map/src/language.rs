//! Languages of the Project Map and which files belong in it.
//!
//! Three groups, by what Foker can say about them:
//!
//! - grammar: TypeScript, JavaScript, Rust, PHP and Python;
//! - outline (`outline.rs`): declarations and imports found by pattern;
//! - text: anything readable that Foker does not know. It is searchable and has no symbols of its own.

/// Language of an indexed file.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[allow(missing_docs)]
pub enum Language {
    TypeScript,
    Tsx,
    JavaScript,
    Jsx,
    Rust,
    Php,
    Python,
    Vue,
    Svelte,
    Astro,
    Java,
    Kotlin,
    CSharp,
    Go,
    Ruby,
    Dart,
    Swift,
    C,
    Cpp,
    Html,
    Css,
    Sql,
    Shell,
    PowerShell,
    /// Web server configuration (`.htaccess`, `nginx.conf`, `web.config`).
    Config,
    /// Readable text in a language Foker does not know.
    Text,
}

/// Extensions that are never source text: data, documents, media, archives and locks.
const NOT_SOURCE: [&str; 78] = [
    "md",
    "mdx",
    "txt",
    "rst",
    "adoc",
    "json",
    "jsonc",
    "json5",
    "yaml",
    "yml",
    "toml",
    "ini",
    "cfg",
    "conf",
    "properties",
    "xml",
    "xsd",
    "xsl",
    "plist",
    "lock",
    "sum",
    "mod",
    "csv",
    "tsv",
    "log",
    "svg",
    "map",
    "png",
    "jpg",
    "jpeg",
    "gif",
    "webp",
    "avif",
    "ico",
    "bmp",
    "psd",
    "pdf",
    "doc",
    "docx",
    "xls",
    "xlsx",
    "ppt",
    "pptx",
    "odt",
    "zip",
    "gz",
    "tar",
    "7z",
    "rar",
    "jar",
    "war",
    "class",
    "exe",
    "dll",
    "so",
    "dylib",
    "bin",
    "dat",
    "db",
    "sqlite",
    "sqlite3",
    "mdb",
    "woff",
    "woff2",
    "ttf",
    "eot",
    "otf",
    "mp3",
    "mp4",
    "webm",
    "wav",
    "ogg",
    "avi",
    "mov",
    "bak",
    "swp",
    "pyc",
    "po",
];

impl Language {
    /// Every language, in order.
    pub const ALL: [Language; 26] = [
        Language::TypeScript,
        Language::Tsx,
        Language::JavaScript,
        Language::Jsx,
        Language::Rust,
        Language::Php,
        Language::Python,
        Language::Vue,
        Language::Svelte,
        Language::Astro,
        Language::Java,
        Language::Kotlin,
        Language::CSharp,
        Language::Go,
        Language::Ruby,
        Language::Dart,
        Language::Swift,
        Language::C,
        Language::Cpp,
        Language::Html,
        Language::Css,
        Language::Sql,
        Language::Shell,
        Language::PowerShell,
        Language::Config,
        Language::Text,
    ];

    /// Language of a path, by name or extension. `None` for unknown extensions: see [`Self::may_be_text`].
    pub fn from_id(id: &str) -> Option<Self> {
        let name = id.rsplit('/').next().unwrap_or(id);
        if matches!(name, ".htaccess" | "nginx.conf" | "httpd.conf")
            || name.eq_ignore_ascii_case("web.config")
        {
            return Some(Language::Config);
        }
        if name.ends_with(".blade.php") {
            return Some(Language::Html);
        }
        if is_build_manifest(name) {
            return Some(Language::Config);
        }
        let ext = name.rsplit_once('.')?.1;
        // JavaScript, TypeScript and Rust extensions are case sensitive, as before; the rest are not, because
        // projects that come from Windows have `INDEX.PHP`.
        let known = match ext {
            "ts" | "mts" | "cts" => Some(Language::TypeScript),
            "tsx" => Some(Language::Tsx),
            "js" | "mjs" | "cjs" => Some(Language::JavaScript),
            "jsx" => Some(Language::Jsx),
            "rs" => Some(Language::Rust),
            _ => None,
        };
        if known.is_some() {
            return known;
        }
        Some(match ext.to_ascii_lowercase().as_str() {
            "php" | "php3" | "php4" | "php5" | "php7" | "phtml" | "inc" | "ctp" => Language::Php,
            "py" | "pyi" => Language::Python,
            "vue" => Language::Vue,
            "svelte" => Language::Svelte,
            "astro" => Language::Astro,
            "java" => Language::Java,
            "kt" | "kts" => Language::Kotlin,
            "cs" => Language::CSharp,
            "go" => Language::Go,
            "rb" | "rake" => Language::Ruby,
            "dart" => Language::Dart,
            "swift" => Language::Swift,
            "c" | "h" => Language::C,
            "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" => Language::Cpp,
            "html" | "htm" | "xhtml" | "twig" | "jinja" | "jinja2" | "erb" | "ejs" | "hbs"
            | "njk" | "cshtml" | "razor" | "jsp" | "asp" | "aspx" | "ascx" | "master" | "tpl"
            | "liquid" => Language::Html,
            "css" | "scss" | "sass" | "less" => Language::Css,
            "sql" => Language::Sql,
            "sh" | "bash" | "zsh" => Language::Shell,
            "ps1" | "psm1" => Language::PowerShell,
            _ => return None,
        })
    }

    /// Value in the schema.
    pub fn as_str(self) -> &'static str {
        match self {
            Language::TypeScript => "typescript",
            Language::Tsx => "tsx",
            Language::JavaScript => "javascript",
            Language::Jsx => "jsx",
            Language::Rust => "rust",
            Language::Php => "php",
            Language::Python => "python",
            Language::Vue => "vue",
            Language::Svelte => "svelte",
            Language::Astro => "astro",
            Language::Java => "java",
            Language::Kotlin => "kotlin",
            Language::CSharp => "csharp",
            Language::Go => "go",
            Language::Ruby => "ruby",
            Language::Dart => "dart",
            Language::Swift => "swift",
            Language::C => "c",
            Language::Cpp => "cpp",
            Language::Html => "html",
            Language::Css => "css",
            Language::Sql => "sql",
            Language::Shell => "shell",
            Language::PowerShell => "powershell",
            Language::Config => "config",
            Language::Text => "text",
        }
    }

    /// Languages that the npm and Cargo ecosystems already cover.
    pub fn is_ecosystem_native(self) -> bool {
        matches!(
            self,
            Language::TypeScript
                | Language::Tsx
                | Language::JavaScript
                | Language::Jsx
                | Language::Rust
        )
    }

    /// Files that accompany the code of a project. In an npm or Cargo repository they are left out of the map, so
    /// its ranking does not change; in any other project they are part of the application.
    pub fn is_companion(self) -> bool {
        matches!(
            self,
            Language::Html
                | Language::Css
                | Language::Sql
                | Language::Shell
                | Language::PowerShell
                | Language::Config
                | Language::Text
        )
    }

    /// Resolved with the rules of its own language instead of the ones of Node.
    pub(crate) fn has_own_imports(self) -> bool {
        !self.is_ecosystem_native()
            && !matches!(self, Language::Vue | Language::Svelte | Language::Astro)
    }

    /// A path with an extension Foker does not know that may still be source code.
    pub(crate) fn may_be_text(id: &str) -> bool {
        let name = id.rsplit('/').next().unwrap_or(id);
        name.rsplit_once('.').is_some_and(|(stem, ext)| {
            !stem.is_empty()
                && !ext.is_empty()
                && ext.len() <= 6
                && ext.chars().all(|c| c.is_ascii_alphanumeric())
                && !NOT_SOURCE.contains(&ext.to_ascii_lowercase().as_str())
        })
    }
}

/// Files that declare how a project is built and what it depends on, by the fixed names of the official tools. The
/// ones of npm and Cargo have their own handling. Free configuration (`*.properties`, `*.yml`) stays out: its values
/// have no form that tells a credential from anything else.
fn is_build_manifest(name: &str) -> bool {
    matches!(
        name,
        "pom.xml"
            | "go.mod"
            | "composer.json"
            | "pyproject.toml"
            | "Directory.Build.props"
            | "Directory.Packages.props"
    ) || [".csproj", ".fsproj", ".vbproj"]
        .iter()
        .any(|end| name.len() > end.len() && name.ends_with(end))
}

/// Test files by the convention of their language (the configurable globs cover the npm ones).
pub(crate) fn is_test(id: &str, language: Language) -> bool {
    let name = id.rsplit('/').next().unwrap_or(id);
    let stem = name.split('.').next().unwrap_or(name);
    match language {
        Language::Python => {
            stem.starts_with("test_") || stem.ends_with("_test") || stem == "conftest"
        }
        Language::Php => stem.ends_with("Test") || stem.ends_with("TestCase"),
        Language::Java | Language::Kotlin | Language::CSharp | Language::Swift => {
            stem.ends_with("Test") || stem.ends_with("Tests")
        }
        Language::Go | Language::Dart => stem.ends_with("_test"),
        Language::Ruby => stem.ends_with("_spec") || stem.ends_with("_test"),
        _ => false,
    }
}

/// A copy of a public library kept inside the project (`jquery-3.6.0.js`, `bootstrap.bundle.min.css`).
pub(crate) fn is_library_copy(id: &str) -> bool {
    let name = id.rsplit('/').next().unwrap_or(id).to_ascii_lowercase();
    if name.ends_with(".min.js") || name.ends_with(".min.css") {
        return true;
    }
    if !(name.ends_with(".js") || name.ends_with(".css")) {
        return false;
    }
    let known = [
        "jquery",
        "bootstrap",
        "popper",
        "moment",
        "lodash",
        "underscore",
        "angular",
        "vue",
        "react",
        "chart",
        "select2",
        "datatables",
        "sweetalert",
        "font-awesome",
        "fontawesome",
        "modernizr",
        "html5shiv",
        "tinymce",
        "ckeditor",
    ];
    known.iter().any(|library| {
        name.strip_prefix(library).is_some_and(|rest| {
            // `jquery.js`, `jquery-3.6.js`, `bootstrap.bundle.js`; not `jquery-orders.js`.
            let middle = rest.trim_end_matches(".js").trim_end_matches(".css");
            middle.split(['.', '-']).filter(|p| !p.is_empty()).all(|p| {
                p.starts_with(|c: char| c.is_ascii_digit())
                    || matches!(
                        p,
                        "bundle"
                            | "slim"
                            | "core"
                            | "ui"
                            | "esm"
                            | "all"
                            | "theme"
                            | "grid"
                            | "reboot"
                            | "js"
                            | "migrate"
                    )
            })
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_extensions() {
        for (id, language) in [
            ("INDEX.PHP", Some(Language::Php)),
            ("inc/db.inc", Some(Language::Php)),
            ("resources/views/a.blade.php", Some(Language::Html)),
            (".htaccess", Some(Language::Config)),
            ("a/.htaccess", Some(Language::Config)),
            ("api/pom.xml", Some(Language::Config)),
            ("src/Shop.csproj", Some(Language::Config)),
            ("go.mod", Some(Language::Config)),
            ("layout.xml", None),
            ("application.properties", None),
            ("README", None),
            ("a.cbl", None),
            ("a.TS", None),
        ] {
            assert_eq!(Language::from_id(id), language, "{id}");
        }
        assert!(Language::may_be_text("src/PAY.cbl"));
        assert!(!Language::may_be_text("photo.JPG"));
        assert!(!Language::may_be_text(".gitignore"));
        assert!(!Language::may_be_text("Makefile"));
    }

    #[test]
    fn library_copies() {
        for id in [
            "js/jquery.js",
            "js/jquery-3.6.0.js",
            "css/bootstrap.bundle.css",
            "x.min.js",
            "jquery-ui.js",
        ] {
            assert!(is_library_copy(id), "{id}");
        }
        for id in [
            "js/jquery-orders.js",
            "js/app.js",
            "js/chart-sales.js",
            "jquery.php",
        ] {
            assert!(!is_library_copy(id), "{id}");
        }
    }
}
