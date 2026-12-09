/**
 * tests/rollout.spec.ts
 *
 * Rollout % from the Discussion (2026-10-09). Only "Pre-publish applied (default percentage: N)"
 * is the live rollout; a pre-authorization with no later APPLIED has not gone live; an unread
 * Discussion is UNKNOWN, never 0.
 *
 * Pure logic — no browser, no network. Run with: npm run test:unit
 */

import { test, expect } from "@playwright/test";
import { parseRollout, rolloutPercent, rolloutLabel, type PiRow } from "../tools/modules/product-index";

const ev = (timestamp: string, text: string) => ({ timestamp, text, user: "x", type: "comment" });
const PRE   = (n: string) => `Merchant pre-authorized going live (pending default percentage: ${n})`;
const REV   = (n: string) => `Merchant revoked pre-authorization for going live (pending default percentage: ${n})`;
const APPLY = (n: string) => `Pre-publish applied (default percentage: ${n})`;
const pi = (items: unknown[] | null): PiRow => ({ adID: "a.myshopify.com", ...(items ? { rollout: parseRollout(items) } : {}) } as PiRow);

test("applied 100 → 100, ready for enrichment", () => {
  const r = pi([ev("2026-04-18T19:33:26Z", PRE("100")), ev("2026-04-19T10:00:00Z", APPLY("100"))]);
  expect(rolloutPercent(r)).toBe(100);
  expect(rolloutLabel(r)).toMatch(/^100% applied 2026-04-19 — ready for enrichment$/);
});

test("applied 0 is a real 0, not live", () => {
  const r = pi([ev("2026-04-18T00:00:00Z", PRE("100")), ev("2026-04-19T00:00:00Z", REV("0")), ev("2026-04-20T00:00:00Z", APPLY("0"))]);
  expect(rolloutPercent(r)).toBe(0);
  expect(rolloutLabel(r)).toMatch(/0% applied .* not live/);
});

test("partial rollout keeps its number", () => {
  const r = pi([ev("2026-04-18T00:00:00Z", PRE("25")), ev("2026-04-19T00:00:00Z", APPLY("25"))]);
  expect(rolloutPercent(r)).toBe(25);
  expect(rolloutLabel(r)).toMatch(/partial rollout/);
});

test("pre-authorized only → no live %, says pending", () => {
  const r = pi([ev("2026-04-18T00:00:00Z", PRE("100"))]);
  expect(rolloutPercent(r)).toBeNull();
  expect(rolloutLabel(r)).toMatch(/^Not live — pending 100% .* never applied$/);
});

test("revoked None parses", () => {
  const r = pi([ev("2026-04-18T00:00:00Z", REV("None"))]);
  expect(r.rollout![0]).toMatchObject({ kind: "revoked", percent: null });
  expect(rolloutLabel(r)).toMatch(/revoked/);
});

test("a change after the applied value is shown, the applied value stands", () => {
  const r = pi([ev("2026-04-19T00:00:00Z", APPLY("100")), ev("2026-05-01T00:00:00Z", PRE("50"))]);
  expect(rolloutPercent(r)).toBe(100);
  expect(rolloutLabel(r)).toMatch(/since then: pending 50%/);
});

test("UNKNOWN ≠ 0: unread Discussion vs read-and-empty", () => {
  expect(rolloutPercent(pi(null))).toBeUndefined();
  expect(rolloutLabel(pi(null))).toMatch(/^UNKNOWN/);
  expect(rolloutPercent(undefined)).toBeUndefined();
  expect(rolloutPercent(pi([]))).toBeNull();
  expect(rolloutLabel(pi([ev("2026-04-18T00:00:00Z", "unrelated")]))).toMatch(/No rollout event/);
});
