/**
 * Routes of migration that a test of this repository demonstrates from end to end. A route is added here only with
 * that test: a prompt or a plan is not a verified route.
 */
export interface VerifiedRoute {
  from: string;
  to: string;
  /** Languages of the origin. */
  languages: readonly string[];
  /** What the demonstration covers. */
  scope: string;
}

export const VERIFIED_ROUTES: readonly VerifiedRoute[] = [];

export function verifiedRoutes(language: string): string[] {
  return VERIFIED_ROUTES.filter((r) => r.languages.includes(language)).map((r) => `${r.from} to ${r.to}`);
}
