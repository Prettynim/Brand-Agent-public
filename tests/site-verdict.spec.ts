/**
 * tests/site-verdict.spec.ts
 *
 * Unit tests for the accessibility classifier (tools/modules/site-verdict.ts).
 *
 * Locks in the 2026-08-12 false-positive fix in both directions: a live storefront
 * must never be condemned by marketing copy, AND a genuine barrier must still be
 * caught. The "live storefront" fixtures are the real DOM shapes measured on the
 * merchants that the Blocked-on-Safety scan wrongly reported as inaccessible.
 */

import { test, expect } from "@playwright/test";
import {
  candidateHosts, classifyRendered, isLiveStorefront,
  EMPTY_STRUCTURE, type PageEvidence, type StorefrontStructure,
} from "../tools/modules/site-verdict";
import { createAcModule } from "../tools/modules/accessibility";

function evidence(over: Partial<PageEvidence> & { structure?: Partial<StorefrontStructure> }): PageEvidence {
  return {
    httpStatus: 200,
    finalUrl:   "https://example.com/",
    title:      "",
    h1:         "",
    bodyText:   "",
    ...over,
    structure:  { ...EMPTY_STRUCTURE, ...(over.structure ?? {}) },
  };
}

/** Shopify Dawn's default newsletter footer — the phrase that caused the outage. */
const DAWN_FOOTER =
  "Subscribe to our emails. Be the first to know about new collections and exclusive offers. Email";

test.describe("classifyRendered — live storefronts are never condemned by wording", () => {
  test("Dawn newsletter copy on a live Shopify store stays ACCESSIBLE", () => {
    // brandeca8.com: reported "Coming soon", actually 12 products / 236 collections.
    const r = classifyRendered(evidence({
      title:    "Honeysample Books - Worldwide Shipping – Honeysample Books (UK)",
      bodyText: `Vintage books, carefully packed. ${DAWN_FOOTER}`,
      structure: { productLinks: 12, collectionLinks: 236, cartRefs: 3, shopifySections: 16 },
    }));
    expect(r.verdict).toBe("ACCESSIBLE");
    expect(r.reason).toBe("");
  });

  test("a live store whose copy literally says 'coming soon' is still ACCESSIBLE", () => {
    const r = classifyRendered(evidence({
      title:    "Sample Rose Boutique, LLC",
      bodyText: "New arrivals coming soon! Shop denim & bottoms.",
      structure: { productLinks: 28, collectionLinks: 52, cartRefs: 6, shopifySections: 21 },
    }));
    expect(r.verdict).toBe("ACCESSIBLE");
    expect(r.evidence).toContain("overridden");
  });

  test("a live WooCommerce store with no Shopify markers is ACCESSIBLE", () => {
    // handmadebysample.pl: 287 woo markers, zero Shopify selectors.
    const r = classifyRendered(evidence({
      title:    "Biżuteria handmade z kamieniami naturalnymi",
      bodyText: "Darmowa dostawa do paczkomatu od 150zł. ".repeat(12),
      structure: { wooMarkers: 287 },
    }));
    expect(r.verdict).toBe("ACCESSIBLE");
  });

  test("a lazy theme that renders no body text but ships products is ACCESSIBLE", () => {
    // run2dz-03 / brandf838.com: bodyText length 0, 66 product links.
    const r = classifyRendered(evidence({
      title: "Paradise Items", bodyText: "",
      structure: { productLinks: 66, collectionLinks: 41, cartRefs: 9, shopifySections: 10 },
    }));
    expect(r.verdict).toBe("ACCESSIBLE");
  });
});

test.describe("classifyRendered — genuine barriers are still caught", () => {
  test("Shopify password page (structural form) is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({
      title: "Opening Soon", bodyText: "Enter store using password",
      structure: { passwordForms: 1, shopifySections: 4 },
    }));
    expect(r.verdict).toBe("INACCESSIBLE");
    expect(r.reason).toBe("Password protected");
  });

  test("password page detected by URL alone", () => {
    const r = classifyRendered(evidence({ finalUrl: "https://shop.myshopify.com/password" }));
    expect(r.reason).toBe("Password protected");
  });

  test("password page detected by template-password body class", () => {
    const r = classifyRendered(evidence({
      bodyText: "This shop will be available soon.",
      structure: { bodyClass: "gradient template-password" },
    }));
    expect(r.reason).toBe("Password protected");
  });

  test("a genuine pre-launch page with no commerce structure is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({
      title:    "Coming Soon",
      bodyText: "This store will be coming soon. Notify me when we launch.",
    }));
    expect(r.verdict).toBe("INACCESSIBLE");
    expect(r.reason).toBe("Coming soon — not yet launched");
  });

  test("a closed store is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({ bodyText: "Sorry, this store is currently unavailable." }));
    expect(r.verdict).toBe("INACCESSIBLE");
    expect(r.reason).toBe("Store closed or unavailable");
  });

  test("browser HTTP 404 is INACCESSIBLE", () => {
    const r = classifyRendered(evidence({ httpStatus: 404 }));
    expect(r.verdict).toBe("INACCESSIBLE");
  });
});

test.describe("classifyRendered — unverifiable is REVIEW, never INACCESSIBLE", () => {
  test("a bot/CDN challenge that survived the retry is REVIEW", () => {
    // Shopify's own 429 interstitial — every sampled host served this to bare HTTP.
    const r = classifyRendered(evidence({
      title: "Verifying your connection...", bodyText: "Verifying your connection...",
    }));
    expect(r.verdict).toBe("REVIEW");
  });

  test("HTTP 500 is REVIEW, not INACCESSIBLE", () => {
    // a real store answered bare HTTP with 500 but renders a live store in a browser.
    const r = classifyRendered(evidence({ httpStatus: 500 }));
    expect(r.verdict).toBe("REVIEW");
  });

  test("an empty render is REVIEW, not ACCESSIBLE", () => {
    const r = classifyRendered(evidence({ bodyText: "  " }));
    expect(r.verdict).toBe("REVIEW");
  });
});

test.describe("isLiveStorefront", () => {
  test("any single product link or cart reference counts as live", () => {
    expect(isLiveStorefront({ ...EMPTY_STRUCTURE, productLinks: 1 })).toBe(true);
    expect(isLiveStorefront({ ...EMPTY_STRUCTURE, cartRefs: 1 })).toBe(true);
  });

  test("an empty page is not live", () => {
    expect(isLiveStorefront(EMPTY_STRUCTURE)).toBe(false);
  });

  test("Shopify sections alone need rendered text to count", () => {
    expect(isLiveStorefront({ ...EMPTY_STRUCTURE, shopifySections: 8 }, "")).toBe(false);
    expect(isLiveStorefront({ ...EMPTY_STRUCTURE, shopifySections: 8 }, "x".repeat(400))).toBe(true);
  });
});

test.describe("ac module — the scan latch always releases", () => {
  /**
   * A stuck `running` flag refuses every later scan with "Scan already running" and
   * can only be cleared by restarting the hub. The latch used to be released inside a
   * `finally` that wrapped only the browser phase, so a throw in hostname resolution
   * or the HTTP pre-filter wedged the tab.
   */
  /** Blows up during the HTTP pre-filter — i.e. before Chromium is ever launched. */
  const throwingBroadcast = () => (_ns: string, payload: Record<string, unknown>) => {
    if ((payload as { type?: string }).type === "p1") throw new Error("SSE write failed");
  };

  test("releases after a scan that throws before the browser phase", async () => {
    const ac = createAcModule(throwingBroadcast());
    expect(ac.isRunning()).toBe(false);

    await expect(ac.runScan(["example.com"])).rejects.toThrow("SSE write failed");

    // The throw escaped ahead of the browser phase — the latch must still be clear.
    expect(ac.isRunning()).toBe(false);
  });

  test("a later scan is not refused after an earlier one blew up", async () => {
    let failNext = true;
    const msgs: string[] = [];
    const ac = createAcModule((_ns, payload) => {
      const p = payload as { type?: string; msg?: string };
      if (failNext && p.type === "p1") throw new Error("SSE write failed");
      if (p.type === "error" && p.msg) msgs.push(p.msg);
    });

    await ac.runScan(["example.com"]).catch(() => {});
    failNext = false;
    await ac.runScan(["example.com"]).catch(() => {});

    expect(msgs).not.toContain("Scan already running");
    expect(ac.isRunning()).toBe(false);
  });
});

test.describe("candidateHosts — adID slugs are real domains", () => {
  test("a two-part TLD slug de-slugs", () => {
    // brand2949-com-co → brand2949.com.co (verified live, HTTP 200)
    expect(candidateHosts("brand2949-com-co")).toContain("brand2949.com.co");
    expect(candidateHosts("brand2fec-com-mx")).toContain("brand2fec.com.mx");
  });

  test("a single TLD slug de-slugs", () => {
    expect(candidateHosts("handmadebysample-pl")).toContain("handmadebysample.pl");
  });

  test("a hyphenated brand keeps its hyphen ahead of the TLD", () => {
    expect(candidateHosts("my-cool-shop-com")).toContain("my-cool-shop.com");
  });

  test("a real hostname is left alone", () => {
    expect(candidateHosts("shop-e5b80e.myshopify.com")).toEqual(["shop-e5b80e.myshopify.com"]);
  });

  test("the raw input is always tried first", () => {
    expect(candidateHosts("brand2949-com-co")[0]).toBe("brand2949-com-co");
  });
});
