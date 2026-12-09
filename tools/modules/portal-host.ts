/**
 * THE SemantIQ portal host — one definition for every tool.
 *
 * 2026-11-20: the portal moved from `old-portal.example.invalid` to an
 * Azure Front Door host. The old host was hardcoded in 13 files; it now answers 401 (HTML)
 * to the debug Chrome, whose session cookie lives on the new host, and every live pull read
 * that as "Brand list fetch failed — sign in". Override with `SEMANTIQ_BASE_URL` on the next
 * move instead of editing code.
 *
 * No imports on purpose — every module (and the CLIs) can depend on this without a cycle.
 */
export const PORTAL_BASE: string =
  (process.env.SEMANTIQ_BASE_URL || "https://semantiq.example.invalid").replace(/\/+$/, "");

/** Hostname used to FIND the signed-in SemantIQ tab among the debug Chrome's pages. */
export const PORTAL_HOST: string = new URL(PORTAL_BASE).host;

/**
 * Headers EVERY POST to the portal must carry. 2026-11-23: the new host answers HTTP 403
 * (empty body) to a POST with no `Referer` — GETs are unaffected, so list / readiness reads
 * kept working while every webhook batch read "no webhook result" and every Merchant Fixer
 * write would have been refused. `Origin` alone is not enough; `Referer` is what it checks.
 */
export const PORTAL_POST_HEADERS: Record<string, string> = {
  "content-type": "application/json",
  Referer: `${PORTAL_BASE}/portal/brands`,
  Origin: PORTAL_BASE,
};
