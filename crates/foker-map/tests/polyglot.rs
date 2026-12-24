//! Projects outside the npm and Cargo ecosystems: legacy PHP, Python, mixed repositories and unknown languages.
use foker_map::{
    config::MapConfig,
    engine::{MapEngine, RefreshOptions},
    model::{Confidence, EdgeKind, FileKind, ProjectMap},
};
use std::{collections::BTreeSet, fs, path::Path};

fn write(root: &Path, id: &str, text: impl AsRef<[u8]>) {
    let path = root.join(id);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn map(files: &[(&str, &str)]) -> ProjectMap {
    let dir = tempfile::tempdir().unwrap();
    for (id, text) in files {
        write(dir.path(), id, text);
    }
    build(dir.path())
}

fn build(root: &Path) -> ProjectMap {
    let mut engine = MapEngine::open(root, MapConfig::default()).unwrap();
    engine.refresh(&RefreshOptions::default()).unwrap();
    engine.map().unwrap().clone()
}

fn files(map: &ProjectMap) -> Vec<&str> {
    map.files.iter().map(|f| f.id.as_str()).collect()
}

fn edges<'a>(map: &'a ProjectMap, from: &str) -> BTreeSet<(&'static str, &'a str)> {
    map.edges
        .iter()
        .filter(|e| e.from == from || e.from.starts_with(&format!("{from}#")))
        .map(|e| (e.kind.as_str(), e.to.as_str()))
        .collect()
}

const LEGACY: &[(&str, &str)] = &[
    (
        "index.php",
        "<?php\nrequire_once 'includes/db.php';\ninclude(\"includes/\" . 'header.php');\n$page = $_GET['p'];\ninclude \"pages/$page.php\";\n?>\n<h1>Tienda</h1>\n<form action=\"api/save.php\" method=\"post\"></form>\n<script src=\"assets/app.js\"></script>\n<script>\nfunction sendOrder() { $.post('api/save.php'); }\n</script>\n",
    ),
    (
        "includes/db.php",
        "<?php\ndefine('DB_NAME', 'shop');\n/** Opens the connection. */\nfunction db_connect($name) {\n  return mysql_connect('localhost');\n}\n",
    ),
    ("includes/header.php", "<html><? echo 1; ?>\n"),
    (
        "pages/list.php",
        "<?php\n$c = db_connect(DB_NAME);\nif (!function_exists('fmt')) { function fmt($v) { return $v; } }\n",
    ),
    ("pages/detail.php", "<?php\necho fmt(2);\n"),
    (
        "api/save.php",
        "<?php\nrequire dirname(__FILE__) . '/../includes/db.php';\nrequire __DIR__ . '/missing.php';\ndb_connect('x');\n",
    ),
    (
        "assets/app.js",
        "function load() { location.href = 'pages/list.php?x=1'; }\n",
    ),
    ("assets/jquery-3.6.0.js", "function jQuery() {}\n"),
    (
        ".htaccess",
        "RewriteEngine On\nRewriteRule ^p/(.*)$ pages/detail.php?id=$1 [L]\n",
    ),
    (
        "database.sql",
        "CREATE TABLE `orders` (\n  id INT,\n  total DECIMAL(10,2)\n);\nINSERT INTO orders VALUES (1, 'Ana Real');\n",
    ),
];

#[test]
fn a_php_site_without_manifests_is_connected() {
    let map = map(LEGACY);
    assert!(!files(&map).contains(&"assets/jquery-3.6.0.js"));
    let index = edges(&map, "index.php");
    for expected in [
        ("imports", "includes/db.php"),
        ("imports", "includes/header.php"),
        ("imports", "pages/list.php"),
        ("imports", "pages/detail.php"),
        ("imports", "api/save.php"),
        ("imports", "assets/app.js"),
    ] {
        assert!(index.contains(&expected), "{expected:?} in {index:?}");
    }
    let save = edges(&map, "api/save.php");
    assert!(save.contains(&("imports", "includes/db.php")));
    assert!(save.contains(&("uses_symbol", "includes/db.php#db_connect")));
    assert!(edges(&map, "pages/detail.php").contains(&("uses_symbol", "pages/list.php#fmt")));
    assert!(edges(&map, "assets/app.js").contains(&("imports", "pages/list.php")));
    assert!(edges(&map, ".htaccess").contains(&("imports", "pages/detail.php")));
    // A literal include that does not exist is reported once; run-time built-ins are not.
    let missing: Vec<_> = map
        .diagnostics
        .iter()
        .filter(|d| d.code == "FKR-MAP-104")
        .map(|d| d.subject.as_deref().unwrap())
        .collect();
    assert_eq!(missing, ["./missing.php"]);
    let symbol = |id: &str| map.symbols.iter().find(|s| s.id == id).unwrap();
    let connect = symbol("includes/db.php#db_connect");
    assert_eq!(connect.signature, "function db_connect($name)");
    assert_eq!(connect.doc.as_deref(), Some("Opens the connection."));
    assert_eq!(symbol("index.php#sendOrder").range.start.line, 10);
    assert_eq!(symbol("database.sql#orders").name, "orders");
    // Name lookups are marked as such.
    assert!(map.edges.iter().any(|e| {
        e.kind == EdgeKind::UsesSymbol
            && e.from == "pages/detail.php"
            && e.confidence == Confidence::Heuristic
    }));
    assert_eq!(map.stats.parse_errors, 0);
}

#[test]
fn laravel_classes_routes_and_views() {
    let map = map(&[
        ("composer.json", "{\"name\":\"acme/shop\"}"),
        ("vendor/autoload.php", "<?php\nfunction vendored() {}\n"),
        (
            "routes/web.php",
            "<?php\nuse App\\Http\\Controllers\\OrderController;\nRoute::get('/orders', [OrderController::class, 'index']);\nRoute::get('/old', 'UserController@show');\n",
        ),
        (
            "app/Http/Controllers/Controller.php",
            "<?php\nnamespace App\\Http\\Controllers;\nabstract class Controller {}\n",
        ),
        (
            "app/Http/Controllers/UserController.php",
            "<?php\nnamespace App\\Http\\Controllers;\nclass UserController extends Controller {}\n",
        ),
        (
            "app/Http/Controllers/OrderController.php",
            "<?php\nnamespace App\\Http\\Controllers;\nuse App\\Models\\Order;\nclass OrderController extends Controller\n{\n    public function index(Order $order)\n    {\n        return view('orders.index', ['orders' => Order::all()]);\n    }\n    private function hidden() {}\n}\n",
        ),
        (
            "app/Models/Order.php",
            "<?php\nnamespace App\\Models;\nuse Illuminate\\Database\\Eloquent\\Model;\nclass Order extends Model { protected $fillable = ['total']; }\n",
        ),
        (
            "resources/views/orders/index.blade.php",
            "@extends('layouts.app')\n@foreach($orders as $o) {{ $o->total }} @endforeach\n",
        ),
        (
            "resources/views/layouts/app.blade.php",
            "<html>@yield('content')</html>\n",
        ),
        (
            "tests/Feature/OrderTest.php",
            "<?php\nclass OrderTest extends TestCase { public function test_total() {} }\n",
        ),
    ]);
    assert_eq!(map.project_name, "acme/shop");
    assert!(files(&map).iter().all(|f| !f.starts_with("vendor/")));
    let routes = edges(&map, "routes/web.php");
    assert!(routes.contains(&("imports", "app/Http/Controllers/OrderController.php")));
    assert!(routes.contains(&("imports", "app/Http/Controllers/UserController.php")));
    let controller = edges(&map, "app/Http/Controllers/OrderController.php");
    assert!(controller.contains(&("imports", "app/Models/Order.php")));
    assert!(controller.contains(&("imports", "resources/views/orders/index.blade.php")));
    assert!(controller.contains(&("extends", "app/Http/Controllers/Controller.php#Controller")));
    assert!(
        edges(&map, "resources/views/orders/index.blade.php")
            .contains(&("imports", "resources/views/layouts/app.blade.php"))
    );
    assert!(
        map.diagnostics.iter().all(|d| d.code != "FKR-MAP-104"),
        "{:?}",
        map.diagnostics
    );
    let test = map
        .files
        .iter()
        .find(|f| f.id.starts_with("tests/"))
        .unwrap();
    assert_eq!(test.kind, FileKind::Test);
}

#[test]
fn python_packages_and_django_strings() {
    let map = map(&[
        ("manage.py", "import os\n"),
        ("shop/__init__.py", ""),
        (
            "shop/urls.py",
            "from django.urls import include, path\nfrom . import views\nurlpatterns = [path('', views.home), path('o/', include('orders.urls'))]\n",
        ),
        (
            "shop/views.py",
            "from orders.models import Order as Model\nfrom .missing import nothing\n\ndef home(request):\n    \"\"\"Home page.\"\"\"\n    return render(request, 'shop/home.html', {'n': Model.objects.count()})\n",
        ),
        (
            "shop/templates/shop/home.html",
            "{% extends \"base.html\" %}\n",
        ),
        ("templates/base.html", "<html></html>\n"),
        ("orders/__init__.py", ""),
        ("orders/urls.py", "urlpatterns = []\n"),
        (
            "orders/models.py",
            "class Base:\n    pass\n\nclass Order(Base):\n    total = models.DecimalField(max_digits=10)\n\n    @property\n    def tax(self) -> int:\n        return 1\n",
        ),
        (
            "orders/tests/test_models.py",
            "from orders.models import Order\ndef test_tax(): assert Order().tax\n",
        ),
    ]);
    assert!(edges(&map, "shop/urls.py").contains(&("imports", "shop/views.py")));
    assert!(edges(&map, "shop/urls.py").contains(&("imports", "orders/urls.py")));
    let views = edges(&map, "shop/views.py");
    assert!(
        views.contains(&("uses_symbol", "orders/models.py#Order")),
        "{views:?}"
    );
    assert!(views.contains(&("imports", "shop/templates/shop/home.html")));
    assert!(
        edges(&map, "shop/templates/shop/home.html").contains(&("imports", "templates/base.html"))
    );
    assert!(edges(&map, "orders/models.py").contains(&("extends", "orders/models.py#Base")));
    let symbol = |id: &str| map.symbols.iter().find(|s| s.id == id).unwrap();
    assert_eq!(
        symbol("shop/views.py#home").doc.as_deref(),
        Some("Home page.")
    );
    assert_eq!(
        symbol("orders/models.py#Order.tax").signature,
        "def tax(self) -> int"
    );
    assert!(
        map.diagnostics
            .iter()
            .any(|d| d.subject.as_deref() == Some(".missing:nothing"))
    );
}

#[test]
fn an_npm_repository_keeps_its_own_files_only() {
    let base = [
        ("package.json", "{\"name\":\"web\"}"),
        ("src/index.ts", "export const a = 1;\n"),
        ("index.html", "<script src=\"src/index.ts\"></script>\n"),
        ("src/a.css", "a {}\n"),
        ("deploy.sh", "run() {\n}\n"),
        ("src/x.xyz", "text\n"),
    ];
    assert_eq!(files(&map(&base)), ["src/index.ts"]);
    // With a PHP back end the pages are part of the application.
    let mut mixed = base.to_vec();
    mixed.push(("api/index.php", "<?php\n"));
    assert_eq!(
        files(&map(&mixed)),
        [
            "api/index.php",
            "deploy.sh",
            "index.html",
            "src/a.css",
            "src/index.ts",
            "src/x.xyz"
        ]
    );
}

#[test]
fn unknown_languages_are_text_without_symbols() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "PAY.cbl",
        "       IDENTIFICATION DIVISION.\n       PROGRAM-ID. PAY.\n",
    );
    write(dir.path(), "data.qqq", [0u8, 1, 2, 10]);
    write(dir.path(), "notes.md", "# x\n");
    let map = build(dir.path());
    assert_eq!(files(&map), ["PAY.cbl"]);
    assert_eq!(map.files[0].language.as_str(), "text");
    assert!(map.symbols.is_empty());
}

#[test]
fn latin1_sources_are_indexed() {
    let dir = tempfile::tempdir().unwrap();
    write(
        dir.path(),
        "a.php",
        b"<?php\n// a\xf1o\nfunction total() {}\n",
    );
    let map = build(dir.path());
    assert_eq!(map.symbols[0].id, "a.php#total");
}

#[test]
fn components_of_vue_and_astro() {
    let map = map(&[
        ("package.json", "{\"name\":\"web\"}"),
        (
            "src/App.vue",
            "<template><Card/></template>\n<script setup lang=\"ts\">\nimport { total } from './cart';\nfunction pay(): number { return total(); }\n</script>\n",
        ),
        ("src/cart.ts", "export function total() { return 1; }\n"),
        (
            "src/index.astro",
            "---\nimport { total } from './cart';\nconst t = total();\n---\n<p>{t}</p>\n",
        ),
    ]);
    assert!(edges(&map, "src/App.vue").contains(&("uses_symbol", "src/cart.ts#total")));
    assert!(edges(&map, "src/index.astro").contains(&("imports", "src/cart.ts")));
    let pay = map.symbols.iter().find(|s| s.name == "pay").unwrap();
    assert_eq!(pay.range.start.line, 3);
}

#[test]
fn a_long_concatenation_does_not_overflow_the_stack() {
    let long = format!(
        "<?php\n$x = 'a'{};\nfunction after() {{}}\n",
        " . 'a'".repeat(20_000)
    );
    assert!(
        map(&[("a.php", &long)])
            .symbols
            .iter()
            .any(|s| s.name == "after")
    );
}

#[test]
fn every_language_survives_the_cache() {
    let dir = tempfile::tempdir().unwrap();
    for (id, text) in LEGACY {
        write(dir.path(), id, text);
    }
    write(dir.path(), "tool/main.rs", "fn main() {}\n");
    write(dir.path(), "job.py", "def run(): pass\n");
    let mut writer = MapEngine::open(dir.path(), MapConfig::default()).unwrap();
    writer.refresh(&RefreshOptions::default()).unwrap();
    writer.save().unwrap();
    let first = writer.map().unwrap().clone();
    // A second engine reads the stored map instead of building it again.
    let engine = MapEngine::open(dir.path(), MapConfig::default()).unwrap();
    assert_eq!(
        engine.map().expect("stored map").content_hash,
        first.content_hash
    );
}
