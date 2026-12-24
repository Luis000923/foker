//! Hides credentials written as literals in the source, common in legacy projects.
//!
//! It is a heuristic over names and well-known calls: it lowers the chance of showing a credential and does not
//! prove that a text has none. Line numbers do not change. TypeScript, JavaScript and Rust are left as they are.
use crate::{language::Language, web::pattern};
use std::borrow::Cow;

/// What replaces a credential.
pub const HIDDEN: &str = "[foker:credential]";

// `$db_password = '…'`, `'password' => "…"`, `define('DB_PASSWORD', '…')`, `API_KEY: "…"`, `NONCE_SALT', '…'`.
pattern!(
    NAMED,
    r#"(?i)((?:[\w-]*(?:passw(?:or)?d|passphrase|contrase(?:n|ñ)a|secret|api_?key|access_?key|private_?key|auth_?key|secure_auth|logged_in_key|nonce_key|auth_?token|access_?token|salt)|\b(?:\w+_|(?:db|sql|mysql|pg|user|usr|admin|root|ftp|smtp|mail|bd)\w*?)?(?:pass|pwd|clave))\w*["'\]]*\s*(?:=>|:=|=|:|,)\s*)(["'])([^"'\r\n]+)(["'])"#
);
// The third argument is the password: `mysqli_connect(host, user, '…')`, `new PDO(dsn, user, '…')`.
pattern!(
    CONNECT,
    r#"(?i)(\b(?:mysqli?_p?connect|new\s+mysqli|new\s+PDO|DriverManager\.getConnection)\s*\(\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^,'"()\r\n]+)\s*,\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^,'"()\r\n]+)\s*,\s*)(["'])([^"'\r\n]+)(["'])"#
);
// `mysql://user:…@host`, `Password=…;` inside a connection string.
pattern!(
    URL,
    r"(?i)(\b[a-z][a-z0-9+.-]*://[^\s:/@'\x22]+:)([^\s@/'\x22$\{]+)(@)"
);
pattern!(DSN, r#"(?i)(\b(?:password|pwd)=)([^;'"\s$\{&<>]+)(;)"#);
// `<db.password>…</db.password>`, `<ApiKey a="b">…</ApiKey>` in the build files of Java and .NET, also as CDATA.
pattern!(
    ELEMENT,
    r#"(?i)(<[\w.:-]*(?:passw(?:or)?d|passphrase|secret|token|api[._-]?key|access[._-]?key|private[._-]?key|pwd)[\w.:-]*(?:\s[^<>]{0,400})?>\s*(?:<!\[CDATA\[\s*)?)([^<\r\n]+?)(\s*(?:\]\]>\s*)?</)"#
);
// `<add key="DbPassword" value="…" />`, `<property name="password" value="…"/>`, in either order.
pattern!(
    KEYED,
    r#"(?i)(\b(?:key|name)\s*=\s*["'][\w.:-]*(?:passw(?:or)?d|passphrase|secret|token|api[._-]?key|access[._-]?key|private[._-]?key|pwd)[\w.:-]*["'][^<>]{0,200}?\svalue\s*=\s*["'])([^"'<>\r\n]+)(["'])"#
);
pattern!(
    VALUED,
    r#"(?i)(\bvalue\s*=\s*["'])([^"'<>\r\n]+)(["'][^<>]{0,200}?\s(?:key|name)\s*=\s*["'][\w.:-]*(?:passw(?:or)?d|passphrase|secret|token|api[._-]?key|access[._-]?key|private[._-]?key|pwd)[\w.:-]*["'])"#
);
// Words of validation rules, types and form fields, which are not credentials.
pattern!(
    HARMLESS,
    r"(?i)^(?:required|nullable|sometimes|string|hashed|encrypted|confirmed|current_password|text|password|passwd|pass|pwd|clave|contrase(?:n|ñ)a|token|secret|hidden|submit|post|get|md5|sha1|sha256|bcrypt|true|false|null|none|utf-?8|varchar.*)$"
);

fn is_credential(value: &str) -> bool {
    let value = value.trim();
    // A label, a rule list, a template or a selector rather than a value.
    !(value.is_empty()
        || value.contains(' ') && value.len() < 40
        || value.contains('|') && value.contains(':')
        || value.starts_with("required")
        || value.starts_with(['$', '{', '<', '%', '#', '.', '/', '['])
        || HARMLESS.is_match(value))
}

/// The name of the element already says what it holds, so a phrase with spaces is one too.
fn is_literal(value: &str) -> bool {
    let value = value.trim();
    !(value.is_empty()
        || value.starts_with(['$', '{', '<', '%', '#', '['])
        || HARMLESS.is_match(value))
}

/// The text of a file with its literal credentials replaced by [`HIDDEN`].
pub fn hide<'t>(id: &str, text: &'t str) -> Cow<'t, str> {
    if Language::from_id(id).is_some_and(Language::is_ecosystem_native) {
        return Cow::Borrowed(text);
    }
    let quoted = |c: &regex::Captures<'_>| {
        if c[2] == c[4] && is_credential(&c[3]) {
            format!("{}{}{HIDDEN}{}", &c[1], &c[2], &c[4])
        } else {
            c[0].to_owned()
        }
    };
    let mut out = Cow::Borrowed(text);
    for pattern in [&NAMED, &CONNECT] {
        if let Cow::Owned(next) = pattern.replace_all(&out, quoted) {
            out = Cow::Owned(next);
        }
    }
    let element = |c: &regex::Captures<'_>| {
        if is_literal(&c[2]) {
            format!("{}{HIDDEN}{}", &c[1], &c[3])
        } else {
            c[0].to_owned()
        }
    };
    for pattern in [&ELEMENT, &KEYED, &VALUED] {
        if let Cow::Owned(next) = pattern.replace_all(&out, element) {
            out = Cow::Owned(next);
        }
    }
    for pattern in [&URL, &DSN] {
        if let Cow::Owned(next) = pattern.replace_all(&out, format!("${{1}}{HIDDEN}${{3}}")) {
            out = Cow::Owned(next);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn literal_credentials_are_hidden() {
        for text in [
            "$db_password = 'k3y-value';",
            "$dbpass = \"k3y-value\";",
            "$clave='k3y-value';",
            "define('DB_PASSWORD', 'k3y-value');",
            "define( 'NONCE_SALT', 'k3y-value and a long phrase with many words in it' );",
            "'password' => 'k3y-value',",
            "$config['api_key'] = 'k3y-value';",
            "mysqli_connect('localhost', 'root', 'k3y-value', 'shop');",
            "$db = new PDO($dsn, $user, 'k3y-value');",
            "DATABASE = 'mysql://root:k3y-value@localhost/shop'",
            "conn = \"Server=db;User=sa;Password=k3y-value;\"",
            "<db.password>k3y-value</db.password>",
            "<NuGetApiKey> k3y-value </NuGetApiKey>",
            "<password kind=\"deployment\">k3y-value</password>",
            "<server.password\n  a='b'>\n  k3y-value</server.password>",
            "<password><![CDATA[k3y-value]]></password>",
            "<add key=\"DbPassword\" value=\"k3y-value\" />",
            "<add value='k3y-value' lockItem='true' key='DbPassword' />",
            "<add key='DbPassword' lockItem='true' value='k3y-value staple' />",
            "<password>horse k3y-value staple</password>",
        ] {
            let shown = hide("a.php", text);
            assert!(!shown.contains("k3y-value"), "{shown}");
            assert!(shown.contains(HIDDEN));
        }
    }

    #[test]
    fn rules_labels_and_lookups_stay() {
        for text in [
            "'password' => 'required|min:8|confirmed',",
            "'password' => 'hashed',",
            "'password' => 'Tu clave de acceso',",
            "$password = $_POST['password'];",
            "$pass = getenv('DB_PASSWORD');",
            "if ($password == '') {}",
            "<input type=\"password\" name=\"password\" id=\"pass\">",
            "#password { color: red }",
            "mysqli_connect($host, $user, $pass);",
            "passthru('ls');",
            "$compass = 'north';",
            "<db.password>${env.DB_PASSWORD}</db.password>",
            "<password></password>",
        ] {
            assert_eq!(hide("a.php", text), text);
        }
        assert_eq!(
            hide("a.ts", "const password = 'x1y2';"),
            "const password = 'x1y2';"
        );
    }
}
