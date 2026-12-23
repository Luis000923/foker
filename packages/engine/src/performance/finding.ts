import { redactFreeText } from '@foker/policy';
import { canonicalDigest } from '../integrity/canonical.js';
import type { Area, Confidence, Finding, Severity } from './types.js';

export const AREA_CODES: Record<Area, string> = {
  frontend: 'FE',
  backend: 'BE',
  database: 'DB',
  infrastructure: 'INF',
  dependencies: 'DEP',
  seo: 'SEO',
  accessibility: 'A11Y',
};

export interface Draft {
  path: string;
  line?: number;
  evidence: string;
  auto_fixable?: boolean;
  severity?: Severity;
  confidence?: Confidence;
  /** Specific instruction when the rule's generic one can be completed. */
  fix?: string;
  /** The whole element the finding is about: identifies it wherever it moves. */
  element?: string;
}

export interface Rule {
  area: Area;
  n: number;
  severity: Severity;
  confidence: Confidence;
  message: string;
  fix: string;
}

export const ruleId = (rule: Pick<Rule, 'area' | 'n'>): string =>
  `PERF-${AREA_CODES[rule.area]}-${String(rule.n).padStart(3, '0')}`;

/** Evidence comes from project files: redacted, single line, bounded. */
const clean = (text: string) => redactFreeText(text.slice(0, 400)).replace(/\s+/g, ' ').trim().slice(0, 160);

export function finding(rule: Rule, draft: Draft): Finding {
  return {
    id: ruleId(rule),
    area: rule.area,
    severity: draft.severity ?? rule.severity,
    path: draft.path,
    ...(draft.line ? { line: draft.line } : {}),
    message: rule.message,
    evidence: clean(draft.evidence),
    fix: draft.fix ?? rule.fix,
    ...(draft.element ? { fingerprint: canonicalDigest(draft.element.replace(/\s+/g, ' ')) } : {}),
    auto_fixable: draft.auto_fixable ?? false,
    confidence: draft.confidence ?? rule.confidence,
  };
}

const r = (area: Area, n: number, severity: Severity, confidence: Confidence, message: string, fix: string): Rule => ({
  area,
  n,
  severity,
  confidence,
  message,
  fix,
});

export const RULES = {
  heavyImage: r('frontend', 1, 'warning', 'high', 'Heavy image', 'Resize or recompress the image'),
  legacyImage: r('frontend', 2, 'info', 'medium', 'Legacy image format', 'Serve it as WebP or AVIF'),
  imageSize: r(
    'frontend',
    3,
    'warning',
    'high',
    '<img> without width and height (layout shift)',
    'Declare width and height from the image file',
  ),
  imageLoading: r(
    'frontend',
    4,
    'info',
    'low',
    '<img> without a loading attribute',
    'Add loading="lazy" to images below the fold',
  ),
  bundle: r('frontend', 5, 'warning', 'high', 'Large JavaScript or CSS bundle', 'Split the bundle or drop code'),
  blockingScript: r(
    'frontend',
    6,
    'warning',
    'high',
    'Render-blocking script in <head>',
    'Add defer or async, or move it to the end of <body>',
  ),
  fontDisplay: r('frontend', 7, 'warning', 'high', '@font-face without font-display', 'Add font-display: swap'),
  fontFiles: r('frontend', 8, 'info', 'medium', 'Too many or legacy font files', 'Keep few WOFF2 files'),
  wholeLibrary: r(
    'frontend',
    9,
    'warning',
    'high',
    'Whole-library import',
    'Import only the functions used, or use a lighter library',
  ),
  awaitInLoop: r(
    'backend',
    1,
    'info',
    'low',
    'Sequential await in a loop over I/O',
    'Run independent calls concurrently with a bounded pool',
  ),
  syncInHandler: r(
    'backend',
    2,
    'warning',
    'medium',
    'Synchronous fs or crypto call in a request handler',
    'Use the asynchronous API',
  ),
  noPagination: r('backend', 3, 'info', 'low', 'List query without a limit', 'Paginate the result'),
  staticCache: r('backend', 4, 'warning', 'medium', 'Static assets served without cache headers', 'Set maxAge'),
  unboundedAll: r('backend', 5, 'info', 'low', 'Unbounded Promise.all over input', 'Limit the concurrency'),
  selectStar: r('database', 1, 'warning', 'high', 'SELECT *', 'Select only the columns used'),
  queryInLoop: r('database', 2, 'warning', 'medium', 'Query inside a loop (N+1)', 'Batch it in one query'),
  missingIndex: r('database', 3, 'warning', 'medium', 'Foreign key or filter column without index', 'Add an index'),
  clientPerRequest: r(
    'database',
    4,
    'warning',
    'medium',
    'Database client created per request',
    'Create one client and reuse it',
  ),
  singleStage: r('infrastructure', 1, 'warning', 'medium', 'Dockerfile without multi-stage build', 'Use stages'),
  fatBase: r('infrastructure', 2, 'info', 'medium', 'Base image is not slim', 'Use a -slim or -alpine image'),
  noDockerignore: r('infrastructure', 3, 'warning', 'high', 'Missing .dockerignore', 'Add a .dockerignore'),
  devDeps: r(
    'infrastructure',
    4,
    'warning',
    'medium',
    'Development dependencies in the final image',
    'Install production dependencies only in the last stage',
  ),
  copyOrder: r(
    'infrastructure',
    5,
    'warning',
    'high',
    'COPY order busts the install cache',
    'Copy manifests, install, then copy the sources',
  ),
  noLimits: r('infrastructure', 6, 'info', 'high', 'Compose service without resource limits', 'Set limits'),
  unusedDependency: r(
    'dependencies',
    1,
    'warning',
    'medium',
    'Dependency declared and not referenced',
    'Confirm that no tool loads it, then remove it',
  ),
  duplicatePurpose: r('dependencies', 2, 'info', 'medium', 'Several dependencies for one purpose', 'Keep one'),
  unreferencedFile: r('dependencies', 3, 'info', 'low', 'Source file that nothing imports', 'Confirm and remove it'),
  noTitle: r('seo', 1, 'error', 'high', 'Page without <title>', 'Add a descriptive title'),
  noDescription: r('seo', 2, 'warning', 'high', 'Page without meta description', 'Add a meta description'),
  noLang: r('seo', 3, 'warning', 'high', '<html> without lang', 'Declare the page language'),
  noCanonical: r('seo', 4, 'info', 'medium', 'Page without canonical link', 'Add rel="canonical"'),
  noViewport: r('seo', 5, 'warning', 'high', 'Page without viewport meta', 'Add the viewport meta'),
  noRobots: r('seo', 6, 'info', 'medium', 'No robots.txt or sitemap', 'Add robots.txt and a sitemap'),
  noAlt: r('accessibility', 1, 'error', 'high', 'Image without alt', 'Add alt text (empty for decoration)'),
  noLabel: r('accessibility', 2, 'warning', 'medium', 'Form control without label', 'Add a label or aria-label'),
  headingOrder: r('accessibility', 3, 'info', 'medium', 'Heading level skipped', 'Use consecutive heading levels'),
  noName: r('accessibility', 4, 'warning', 'medium', 'Button or link without accessible name', 'Name it'),
} satisfies Record<string, Rule>;
