/**
 * Routes of migration that a test of this repository demonstrates from end to end. A route is added here only with
 * that test: a prompt or a plan is not a verified route.
 */
export interface VerifiedRoute {
  from: string;
  to: string;
  /** Major versions, for a route between two versions of the same technology. */
  majors?: readonly [string, string];
  /** Everything that the demonstration changed. */
  layers: readonly ('language' | 'frontend' | 'backend' | 'database')[];
  /** Languages of the origin. */
  languages: readonly string[];
  /** What the demonstration covers. */
  scope: string;
}

/** All are run from the plan to the comparison by `scripts/demo-migrations.mjs`. */
export const VERIFIED_ROUTES: readonly VerifiedRoute[] = [
  {
    from: 'php',
    to: 'laravel',
    layers: ['backend'],
    languages: ['php'],
    scope:
      'Pages with sessions, forms, permissions and an existing MySQL database, to Laravel 13. The database is not changed and the old addresses redirect.',
  },
  {
    from: 'jquery',
    to: 'react',
    layers: ['frontend'],
    languages: ['javascript'],
    scope: 'The browser code of pages that a PHP server keeps rendering, to React 19. The server is not changed.',
  },
  {
    from: 'express',
    to: 'fastapi',
    layers: ['language', 'backend'],
    languages: ['javascript', 'typescript'],
    scope: 'A JSON API with filters, errors, a key in a header and a redirect, to FastAPI 0.128. Without a database.',
  },
  {
    from: 'mysql',
    to: 'postgresql',
    layers: ['database'],
    languages: ['python'],
    scope:
      'Schema, rows and queries of a Flask service, from MySQL 8.4 to PostgreSQL 17: text without case, booleans, ENUM, decimals and the next id. Two small tables.',
  },
  {
    from: 'php',
    to: 'php',
    majors: ['5', '8'],
    layers: ['language'],
    languages: ['php'],
    scope: 'Pages that use functions and syntax that PHP 7 and 8 removed, from 5.6 to 8.4. Without a database.',
  },
];

export const routeName = (r: VerifiedRoute): string =>
  `${r.from}${r.majors ? ` ${r.majors[0]}` : ''} to ${r.to}${r.majors ? ` ${r.majors[1]}` : ''}`;

/** A route from a library, as jQuery, says nothing about a project of the same language that does not use it. */
export function verifiedRoutes(language: string, technologies: ReadonlySet<string>): string[] {
  return VERIFIED_ROUTES.filter(
    (r) => r.languages.includes(language) && (r.from === language || technologies.has(r.from)),
  ).map(routeName);
}
