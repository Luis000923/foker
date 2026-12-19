/** Call before processing input in mutating handlers.
 * Compares against the request URL; the proxy must provide a trustworthy URL.
 * Does not trust X-Forwarded-* and does not replace authentication/authorization.
 */
export function assertSameOrigin(request: Request): void {
  const origin = request.headers.get('origin');
  if (!origin || origin !== new URL(request.url).origin) {
    throw new Error('Origin not allowed');
  }
}
