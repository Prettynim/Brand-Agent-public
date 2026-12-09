import { test, expect } from "@playwright/test";
import { noConfigGate } from "../tools/modules/webhook-list";

// "No configurations found for the advertiser" on the Onboarding tab ⇒ webhooks are never
// registered by the Merchant Fixer (segment audit + pasted-list register). UNKNOWN ≠ clean.
test.describe("noConfigGate", () => {
  test("found anywhere in the onboarding summary, verbatim", () => {
    const g = noConfigGate({ onboardingSummary: { steps: { webhookRegistration: {
      success: false, error: "No configurations found for the advertiser x.myshopify.com" } } } });
    expect(g.state).toBe("found");
    expect(g.state === "found" && g.text).toContain("No configurations found for the advertiser");
  });

  test("case-insensitive, in a rollup reason too", () => {
    expect(noConfigGate({ onboardingOverallStatus: { failedSteps: [{ reason: "no configuration found for advertiser abc" }] } }).state).toBe("found");
  });

  test("read and absent ⇒ clean", () => {
    expect(noConfigGate({ onboardingSummary: { steps: {} } }).state).toBe("clean");
  });

  test("unread payload ⇒ UNKNOWN, never clean", () => {
    expect(noConfigGate(null).state).toBe("unknown");
    expect(noConfigGate(undefined).state).toBe("unknown");
    expect(noConfigGate("oops").state).toBe("unknown");
  });
});
