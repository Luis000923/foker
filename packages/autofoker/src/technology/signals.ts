/**
 * Evidence that a technology is used. Adding a technology is adding a row here: nothing else decides on names.
 */
export type TechnologyKind =
  | 'framework'
  | 'cms'
  | 'library'
  | 'style'
  | 'database'
  | 'orm'
  | 'server'
  | 'test'
  | 'lint'
  | 'format'
  | 'build'
  | 'deployment'
  | 'auth'
  | 'service';

export type Registry = 'npm' | 'composer' | 'pip' | 'maven' | 'nuget' | 'gem' | 'go' | 'cargo' | 'pub';

export interface Signal {
  id: string;
  name: string;
  kind: TechnologyKind;
  /** Languages it belongs to; decides which skills and adapters apply. */
  languages?: readonly string[];
  /** Declared dependency: `registry:name`, where the name may end in `*`. */
  deps?: readonly string[];
  /** Path of a file that only this technology has. */
  files?: RegExp;
  /** Text in a source file. Weaker than a manifest: the result is `inferred`. */
  content?: RegExp;
  /** Extensions where `content` counts. */
  within?: RegExp;
  /** Reads the version from the text of a matching file. */
  version?: { file: RegExp; pattern: RegExp };
}

const s = (id: string, name: string, kind: TechnologyKind, rest: Omit<Signal, 'id' | 'name' | 'kind'>): Signal => ({
  id,
  name,
  kind,
  ...rest,
});

const PHP = /\.(php|inc|phtml|php\d)$/i;
const PY = /\.py$/i;
const JS = /\.(m|c)?(j|t)sx?$/i;
const PAGE = /\.(html?|php|inc|phtml|twig|tpl|jsp|aspx?|cshtml|erb|js)$/i;
const php = ['php'] as const;
const js = ['javascript', 'typescript'] as const;
const py = ['python'] as const;

export const SIGNALS: readonly Signal[] = [
  // PHP
  s('laravel', 'Laravel', 'framework', { languages: php, deps: ['composer:laravel/framework'], files: /^artisan$/ }),
  s('symfony', 'Symfony', 'framework', {
    languages: php,
    deps: ['composer:symfony/framework-bundle', 'composer:symfony/symfony'],
    files: /^(config\/bundles\.php|symfony\.lock)$/,
  }),
  s('codeigniter', 'CodeIgniter', 'framework', {
    languages: php,
    deps: ['composer:codeigniter4/framework', 'composer:codeigniter/framework'],
    files: /^(system\/core\/CodeIgniter\.php|application\/config\/autoload\.php|spark)$/,
  }),
  s('wordpress', 'WordPress', 'cms', {
    languages: php,
    deps: ['composer:johnpbloch/wordpress', 'composer:roots/wordpress'],
    files: /(^|\/)(wp-config(-sample)?\.php|wp-includes\/version\.php|wp-load\.php)$/,
    content: /^[ \t]{0,20}\*?[ \t]{0,20}(Theme|Plugin) Name:[ \t]{0,20}\S|\badd_(action|filter|shortcode)\s*\(\s*['"]/m,
    within: /\.(php|css)$/i,
    version: { file: /(^|\/)wp-includes\/version\.php$/, pattern: /\$wp_version\s*=\s*'([\d.]+)/ },
  }),
  s('drupal', 'Drupal', 'cms', {
    languages: php,
    deps: ['composer:drupal/core*'],
    files: /(^|\/)core\/lib\/Drupal\.php$/,
  }),
  s('twig', 'Twig', 'library', { languages: php, deps: ['composer:twig/twig'], files: /\.twig$/ }),
  // JavaScript
  s('react', 'React', 'framework', { languages: js, deps: ['npm:react'] }),
  s('react-native', 'React Native', 'framework', { languages: js, deps: ['npm:react-native'] }),
  s('expo', 'Expo', 'framework', { languages: js, deps: ['npm:expo'] }),
  s('nextjs', 'Next.js', 'framework', { languages: js, deps: ['npm:next'], files: /(^|\/)next\.config\.\w+$/ }),
  s('vue', 'Vue', 'framework', {
    languages: js,
    deps: ['npm:vue'],
    content: /\bnew Vue\s*\(|\bVue\.createApp\s*\(/,
    within: PAGE,
  }),
  s('nuxt', 'Nuxt', 'framework', { languages: js, deps: ['npm:nuxt'], files: /(^|\/)nuxt\.config\.\w+$/ }),
  s('angular', 'Angular', 'framework', { languages: js, deps: ['npm:@angular/core'], files: /(^|\/)angular\.json$/ }),
  s('angularjs', 'AngularJS 1.x', 'framework', {
    languages: js,
    deps: ['npm:angular'],
    content: /\bangular\.module\s*\(|\bng-app\b/,
    within: PAGE,
  }),
  s('svelte', 'Svelte', 'framework', { languages: js, deps: ['npm:svelte'], files: /\.svelte$/ }),
  s('astro', 'Astro', 'framework', { languages: js, deps: ['npm:astro'], files: /(^|\/)astro\.config\.\w+$/ }),
  s('express', 'Express', 'framework', { languages: js, deps: ['npm:express'] }),
  s('nestjs', 'NestJS', 'framework', { languages: js, deps: ['npm:@nestjs/core'], files: /(^|\/)nest-cli\.json$/ }),
  s('fastify', 'Fastify', 'framework', { languages: js, deps: ['npm:fastify'] }),
  s('jquery', 'jQuery', 'library', {
    languages: js,
    deps: ['npm:jquery'],
    files: /(^|\/)jquery([.-]\d[\d.]*)?(\.min)?\.js$/i,
    content: /<script[^>]+jquery[^>]*\.js|\$\(\s*(document|function|['"][.#\w])/i,
    within: PAGE,
  }),
  // Styles
  s('bootstrap', 'Bootstrap', 'style', {
    deps: ['npm:bootstrap'],
    files: /(^|\/)bootstrap([.-]\d[\d.]{0,12})?(\.bundle)?(\.min)?\.(css|js)$/i,
    content: /(href|src)=["'][^"']*bootstrap[^"']*\.(css|js)/i,
    within: PAGE,
  }),
  s('tailwind', 'Tailwind CSS', 'style', {
    deps: ['npm:tailwindcss'],
    files: /(^|\/)tailwind\.config\.\w+$/,
    content: /["'](?:https?:)?\/\/cdn\.tailwindcss\.com[/"'@?]/,
    within: PAGE,
  }),
  // Python
  s('django', 'Django', 'framework', {
    languages: py,
    deps: ['pip:django'],
    files: /(^|\/)manage\.py$/,
    content: /^[ \t]*from django\b/m,
    within: PY,
  }),
  s('flask', 'Flask', 'framework', {
    languages: py,
    deps: ['pip:flask'],
    content: /^[ \t]*from flask import|\bFlask\(__name__/m,
    within: PY,
  }),
  s('fastapi', 'FastAPI', 'framework', {
    languages: py,
    deps: ['pip:fastapi'],
    content: /^[ \t]*from fastapi import/m,
    within: PY,
  }),
  // JVM, .NET, Go, Ruby, Dart, Rust
  s('spring', 'Spring', 'framework', {
    languages: ['java', 'kotlin'],
    deps: ['maven:org.springframework*'],
    content: /^import org\.springframework\./m,
    within: /\.(java|kt)$/,
  }),
  s('aspnet', 'ASP.NET', 'framework', {
    languages: ['csharp'],
    deps: ['nuget:Microsoft.AspNet*'],
    files: /(^|\/)(Global\.asax|web\.config|appsettings\.json)$|\.(aspx|cshtml|razor)$/i,
  }),
  s('rails', 'Ruby on Rails', 'framework', { languages: ['ruby'], deps: ['gem:rails'], files: /^bin\/rails$/ }),
  s('gin', 'Gin', 'framework', { languages: ['go'], deps: ['go:github.com/gin-gonic/gin'] }),
  s('flutter', 'Flutter', 'framework', { languages: ['dart'], deps: ['pub:flutter'] }),
  s('axum', 'axum', 'framework', { languages: ['rust'], deps: ['cargo:axum'] }),
  s('actix', 'Actix Web', 'framework', { languages: ['rust'], deps: ['cargo:actix-web'] }),
  // Databases and access to them
  s('mysql', 'MySQL / MariaDB', 'database', {
    deps: ['npm:mysql', 'npm:mysql2', 'pip:mysqlclient', 'pip:pymysql', 'maven:mysql*', 'maven:com.mysql*'],
    content:
      /\bmysqli?_connect\s*\(|\bnew\s+mysqli\b|['"]mysql:|\bENGINE\s*=\s*(InnoDB|MyISAM)|django\.db\.backends\.mysql|image:\s*["']?(mysql|mariadb)\b/i,
    within: /\.(php|inc|sql|py|js|ts|ya?ml|java|cs|rb)$/i,
  }),
  s('postgresql', 'PostgreSQL', 'database', {
    deps: ['npm:pg', 'npm:postgres', 'pip:psycopg*', 'maven:org.postgresql*', 'nuget:Npgsql*', 'gem:pg'],
    content:
      /\bpg_connect\s*\(|['"]pgsql:|django\.db\.backends\.postgresql|image:\s*["']?postgres\b|\bpostgres(ql)?:\/\//i,
    within: /\.(php|inc|sql|py|js|ts|ya?ml|java|cs|rb)$/i,
  }),
  s('sqlite', 'SQLite', 'database', {
    deps: ['npm:sqlite3', 'npm:better-sqlite3', 'gem:sqlite3'],
    files: /\.(sqlite3?|db3)$/i,
    content: /['"]sqlite:|django\.db\.backends\.sqlite3|^[ \t]*import sqlite3\b|node:sqlite/m,
    within: /\.(php|inc|py|js|ts|rb)$/i,
  }),
  s('sqlserver', 'SQL Server', 'database', {
    deps: ['npm:mssql', 'npm:tedious', 'pip:pymssql', 'nuget:Microsoft.Data.SqlClient', 'nuget:System.Data.SqlClient'],
    content: /\bsqlsrv_connect\s*\(|['"]sqlsrv:|\bSqlConnection\s*\(/,
    within: /\.(php|inc|cs|vb|py)$/i,
  }),
  s('mongodb', 'MongoDB', 'database', {
    deps: ['npm:mongodb', 'npm:mongoose', 'pip:pymongo', 'composer:mongodb/mongodb'],
    content: /\bmongodb(\+srv)?:\/\/|image:\s*["']?mongo\b/,
    within: /\.(php|py|js|ts|ya?ml|java|cs|rb)$/i,
  }),
  s('redis', 'Redis', 'service', {
    deps: ['npm:redis', 'npm:ioredis', 'pip:redis', 'composer:predis/predis'],
    content: /image:\s*["']?redis\b/,
    within: /\.ya?ml$/i,
  }),
  s('eloquent', 'Eloquent', 'orm', {
    languages: php,
    deps: ['composer:illuminate/database'],
    content: /\bextends\s+(Model|Authenticatable)\b[\s\S]*Illuminate|Illuminate\\Database\\Eloquent/,
    within: PHP,
  }),
  s('doctrine', 'Doctrine', 'orm', { languages: php, deps: ['composer:doctrine/orm'] }),
  s('prisma', 'Prisma', 'orm', { languages: js, deps: ['npm:prisma', 'npm:@prisma/client'], files: /\.prisma$/ }),
  s('typeorm', 'TypeORM', 'orm', { languages: js, deps: ['npm:typeorm'] }),
  s('sequelize', 'Sequelize', 'orm', { languages: js, deps: ['npm:sequelize'] }),
  s('drizzle', 'Drizzle', 'orm', { languages: js, deps: ['npm:drizzle-orm'] }),
  s('sqlalchemy', 'SQLAlchemy', 'orm', { languages: py, deps: ['pip:sqlalchemy', 'pip:flask-sqlalchemy'] }),
  // Servers and deployment
  s('apache', 'Apache', 'server', { files: /(^|\/)(\.htaccess|httpd\.conf|apache2?\.conf)$/ }),
  s('nginx', 'Nginx', 'server', {
    files: /(^|\/)nginx(\.conf|\/.+\.conf)$/,
    content: /image:\s*["']?nginx\b/,
    within: /\.ya?ml$/i,
  }),
  s('iis', 'IIS', 'server', { files: /(^|\/)web\.config$/i }),
  s('docker', 'Docker', 'deployment', { files: /(^|\/)(Dockerfile[\w.-]*|(docker-)?compose[\w.-]*\.ya?ml)$/ }),
  s('github-actions', 'GitHub Actions', 'deployment', { files: /^\.github\/workflows\/[^/]+\.ya?ml$/ }),
  s('gitlab-ci', 'GitLab CI', 'deployment', { files: /^\.gitlab-ci\.yml$/ }),
  s('vercel', 'Vercel', 'deployment', { files: /(^|\/)vercel\.json$/ }),
  s('netlify', 'Netlify', 'deployment', { files: /(^|\/)netlify\.toml$/ }),
  s('render', 'Render', 'deployment', { files: /^render\.yaml$/ }),
  s('heroku', 'Procfile', 'deployment', { files: /^Procfile$/ }),
  // Tests, lint, format
  s('phpunit', 'PHPUnit', 'test', {
    languages: php,
    deps: ['composer:phpunit/phpunit'],
    files: /(^|\/)phpunit(\.dist)?\.xml(\.dist)?$/,
  }),
  s('pest', 'Pest', 'test', { languages: php, deps: ['composer:pestphp/pest'] }),
  s('vitest', 'Vitest', 'test', { languages: js, deps: ['npm:vitest'] }),
  s('jest', 'Jest', 'test', { languages: js, deps: ['npm:jest'] }),
  s('mocha', 'Mocha', 'test', { languages: js, deps: ['npm:mocha'] }),
  s('playwright', 'Playwright', 'test', { deps: ['npm:playwright', 'npm:@playwright/test', 'pip:playwright'] }),
  s('cypress', 'Cypress', 'test', { languages: js, deps: ['npm:cypress'] }),
  s('pytest', 'pytest', 'test', { languages: py, deps: ['pip:pytest'], files: /(^|\/)(pytest\.ini|conftest\.py)$/ }),
  s('junit', 'JUnit', 'test', { languages: ['java', 'kotlin'], deps: ['maven:junit*', 'maven:org.junit*'] }),
  s('rspec', 'RSpec', 'test', { languages: ['ruby'], deps: ['gem:rspec*'], files: /^\.rspec$/ }),
  s('eslint', 'ESLint', 'lint', {
    languages: js,
    deps: ['npm:eslint'],
    files: /(^|\/)(\.eslintrc[\w.]*|eslint\.config\.\w+)$/,
  }),
  s('biome', 'Biome', 'lint', { languages: js, deps: ['npm:@biomejs/biome'], files: /(^|\/)biome\.jsonc?$/ }),
  s('phpstan', 'PHPStan', 'lint', {
    languages: php,
    deps: ['composer:phpstan/phpstan', 'composer:larastan/larastan'],
    files: /(^|\/)phpstan(\.dist)?\.neon(\.dist)?$/,
  }),
  s('ruff', 'Ruff', 'lint', { languages: py, deps: ['pip:ruff'], files: /(^|\/)\.?ruff\.toml$/ }),
  s('prettier', 'Prettier', 'format', { languages: js, deps: ['npm:prettier'], files: /(^|\/)\.prettierrc[\w.]*$/ }),
  s('pint', 'Laravel Pint', 'format', { languages: php, deps: ['composer:laravel/pint'], files: /^pint\.json$/ }),
  s('php-cs-fixer', 'PHP CS Fixer', 'format', {
    languages: php,
    deps: ['composer:friendsofphp/php-cs-fixer'],
    files: /^\.php-cs-fixer(\.dist)?\.php$/,
  }),
  s('black', 'Black', 'format', { languages: py, deps: ['pip:black'] }),
  // Build
  s('vite', 'Vite', 'build', { languages: js, deps: ['npm:vite'], files: /(^|\/)vite\.config\.\w+$/ }),
  s('webpack', 'webpack', 'build', { languages: js, deps: ['npm:webpack'], files: /(^|\/)webpack\.config\.\w+$/ }),
  s('gulp', 'Gulp', 'build', { languages: js, deps: ['npm:gulp'], files: /(^|\/)gulpfile\.\w+$/i }),
  s('grunt', 'Grunt', 'build', { languages: js, deps: ['npm:grunt'], files: /(^|\/)gruntfile\.\w+$/i }),
  // Authentication and external services
  s('php-session', 'PHP sessions', 'auth', { languages: php, content: /\bsession_start\s*\(/, within: PHP }),
  s('password-hash', 'password_hash', 'auth', {
    languages: php,
    content: /\bpassword_(hash|verify)\s*\(/,
    within: PHP,
  }),
  s('jwt', 'JWT', 'auth', {
    deps: [
      'npm:jsonwebtoken',
      'npm:jose',
      'pip:pyjwt',
      'pip:python-jose',
      'composer:firebase/php-jwt',
      'composer:tymon/jwt-auth',
    ],
  }),
  s('passport', 'Passport', 'auth', { languages: js, deps: ['npm:passport'] }),
  s('next-auth', 'Auth.js', 'auth', { languages: js, deps: ['npm:next-auth'] }),
  s('sanctum', 'Laravel Sanctum', 'auth', { languages: php, deps: ['composer:laravel/sanctum'] }),
  s('django-auth', 'django.contrib.auth', 'auth', { languages: py, content: /django\.contrib\.auth/, within: PY }),
  s('flask-login', 'Flask-Login', 'auth', { languages: py, deps: ['pip:flask-login'] }),
  s('stripe', 'Stripe', 'service', {
    deps: ['npm:stripe', 'pip:stripe', 'composer:stripe/stripe-php'],
    content: /["'](?:https?:)?\/\/js\.stripe\.com[/"']/,
    within: PAGE,
  }),
  s('paypal', 'PayPal', 'service', {
    deps: ['npm:@paypal/*'],
    content: /["'](?:https?:)?\/\/(?:www\.)?(?:sandbox\.)?paypal\.com[/](?:sdk|cgi-bin)[/"']/,
    within: PAGE,
  }),
  s('php-mail', 'PHP mail()', 'service', { languages: php, content: /(?<![\w>:$])mail\s*\(/, within: PHP }),
  s('phpmailer', 'PHPMailer', 'service', {
    languages: php,
    deps: ['composer:phpmailer/phpmailer'],
    content: /\bnew\s+PHPMailer\b/,
    within: PHP,
  }),
];

/** Constructs that a current version removed or that carry a known risk. */
export interface LegacySign {
  id: string;
  within: RegExp;
  pattern: RegExp;
  message: { en: string; es: string };
  /** Version that removed it. */
  removed?: { language: string; version: string };
  risk?: 'security' | 'compatibility' | 'maintenance';
}

export const LEGACY_SIGNS: readonly LegacySign[] = [
  {
    id: 'php-mysql-extension',
    within: PHP,
    pattern: /(?<![\w>:$])mysql_(connect|query|fetch_\w+|real_escape_string|select_db|num_rows|error)\s*\(/,
    message: { en: 'mysql_* functions, removed in PHP 7.0', es: 'funciones mysql_*, retiradas en PHP 7.0' },
    removed: { language: 'php', version: '7.0' },
    risk: 'compatibility',
  },
  {
    id: 'php-ereg',
    within: PHP,
    pattern: /(?<![\w>:$])(eregi?|eregi?_replace|spliti?)\s*\(\s*['"]/,
    message: {
      en: 'POSIX regular expressions, removed in PHP 7.0',
      es: 'expresiones regulares POSIX, retiradas en PHP 7.0',
    },
    removed: { language: 'php', version: '7.0' },
    risk: 'compatibility',
  },
  {
    id: 'php-create-function',
    within: PHP,
    pattern: /(?<![\w>:$])create_function\s*\(/,
    message: { en: 'create_function, removed in PHP 8.0', es: 'create_function, retirada en PHP 8.0' },
    removed: { language: 'php', version: '8.0' },
    risk: 'security',
  },
  {
    id: 'php-each',
    within: PHP,
    pattern: /=\s*each\s*\(\s*\$/,
    message: { en: 'each(), removed in PHP 8.0', es: 'each(), retirada en PHP 8.0' },
    removed: { language: 'php', version: '8.0' },
    risk: 'compatibility',
  },
  {
    id: 'php-magic-quotes',
    within: PHP,
    pattern: /\bget_magic_quotes_(gpc|runtime)\s*\(/,
    message: { en: 'magic quotes, removed in PHP 8.0', es: 'magic quotes, retiradas en PHP 8.0' },
    removed: { language: 'php', version: '8.0' },
    risk: 'compatibility',
  },
  {
    id: 'php-mcrypt',
    within: PHP,
    pattern: /\bmcrypt_\w+\s*\(/,
    message: { en: 'mcrypt, removed in PHP 7.2', es: 'mcrypt, retirada en PHP 7.2' },
    removed: { language: 'php', version: '7.2' },
    risk: 'security',
  },
  {
    id: 'php-old-constructor',
    within: PHP,
    pattern: /^[ \t]*var\s+\$\w+/m,
    message: { en: 'PHP 4 style class properties (var)', es: 'propiedades de clase al estilo de PHP 4 (var)' },
    risk: 'maintenance',
  },
  {
    id: 'php-short-tag',
    within: PHP,
    pattern: /<\?\s/,
    message: {
      en: 'short open tags, off by default in many servers',
      es: 'etiquetas cortas <?, desactivadas en muchos servidores',
    },
    risk: 'compatibility',
  },
  {
    id: 'sql-concatenation',
    within: PHP,
    pattern: /(SELECT|INSERT|UPDATE|DELETE)\b[^;\n]*(\$_(GET|POST|REQUEST|COOKIE)\b|['"]\s*\.\s*\$\w+)/i,
    message: {
      en: 'SQL built by concatenation: review for injection',
      es: 'SQL construido por concatenación: revisar inyección',
    },
    risk: 'security',
  },
  {
    id: 'password-md5',
    within: PHP,
    pattern: /\b(md5|sha1)\s*\([^)\n]*pass/i,
    message: { en: 'passwords hashed with md5 or sha1', es: 'contraseñas con md5 o sha1' },
    risk: 'security',
  },
  {
    id: 'python2-print',
    within: PY,
    pattern: /^[ \t]*print\s+["'\w]/m,
    message: { en: 'Python 2 print statement', es: 'print de Python 2' },
    removed: { language: 'python', version: '3.0' },
    risk: 'compatibility',
  },
  {
    id: 'python2-except',
    within: PY,
    pattern: /^[ \t]*except\s+\w+\s*,\s*\w+\s*:/m,
    message: { en: 'Python 2 exception syntax', es: 'sintaxis de excepciones de Python 2' },
    removed: { language: 'python', version: '3.0' },
    risk: 'compatibility',
  },
  {
    id: 'jquery-old',
    within: PAGE,
    pattern: /jquery[/.-]?(1|2)\.\d+[\d.]*(\/jquery)?(\.min)?\.js/i,
    message: { en: 'jQuery 1.x or 2.x, without maintenance', es: 'jQuery 1.x o 2.x, sin mantenimiento' },
    risk: 'security',
  },
  {
    id: 'react-class-api',
    within: JS,
    pattern: /\bcomponentWill(Mount|ReceiveProps|Update)\b|\bReactDOM\.render\s*\(/,
    message: {
      en: 'React lifecycle or API removed in later versions',
      es: 'ciclo de vida o API de React retirados en versiones posteriores',
    },
    risk: 'compatibility',
  },
];
