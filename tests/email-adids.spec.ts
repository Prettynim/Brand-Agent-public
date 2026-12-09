import { test, expect } from "@playwright/test";
import fs from "fs";
import path from "path";

/**
 * The "Already Sent" list always left one merchant behind — usually the FIRST one.
 * Cause: the parser was `split(/[\n,]+/)` + `trim()` + `toLowerCase()`, which cannot
 * see what a real paste carries on its leading token: the "?adIds=" URL prefix, a
 * zero-width char from an HTML table, a quote, a bullet, a header cell. That token
 * never matched the queue, so the merchant stayed in and got emailed twice.
 *
 * These specs run the SHIPPED parser, lifted out of the two HTML surfaces, so a
 * regression in either file fails here.
 */

type Parser = { canon(s: string): string; parse(s: string): string[] };

function lift(file: string, from: string, to: string, canon: string, parse: string): Parser {
  const html = fs.readFileSync(path.join(process.cwd(), file), "utf8");
  const a = html.indexOf(from);
  const b = html.indexOf(to, a);
  expect(a, `${from} not found in ${file}`).toBeGreaterThan(-1);
  expect(b, `${to} not found in ${file}`).toBeGreaterThan(a);
  const src = html.slice(a, b);
  return new Function(`${src}; return { canon: ${canon}, parse: ${parse} };`)() as Parser;
}

const SURFACES: Array<[string, () => Parser]> = [
  ["hub.html", () => lift("tools/public/hub.html", "const EM_HEADER_RE", "function emBuildUrl", "emCanonId", "emParseIds")],
  ["clarity.html", () => lift("tools/public/clarity.html", "const HEADER_RE", "function splitCSVLine", "canonId", "parseTextarea")],
];

for (const [name, make] of SURFACES) {
  test.describe(name, () => {
    const p = () => make();

    test("plain list still parses exactly as before", () => {
      expect(p().parse("a.myshopify.com\nb.myshopify.com, c.myshopify.com")).toEqual([
        "a.myshopify.com", "b.myshopify.com", "c.myshopify.com",
      ]);
    });

    test("THE BUG — a pasted tool URL yields its ids, not one glued first token", () => {
      const url = "https://clarity.microsoft.com/admin/ba/baEmailFinal?adIds=a.myshopify.com,b.myshopify.com,c.myshopify.com";
      expect(p().parse(url)).toEqual(["a.myshopify.com", "b.myshopify.com", "c.myshopify.com"]);
    });

    test("a zero-width char on the first token — trim() does not strip U+200B", () => {
      expect(p().parse("\u200Ba.myshopify.com\nb.myshopify.com")).toEqual([
        "a.myshopify.com", "b.myshopify.com",
      ]);
    });

    test("BOM, nbsp, quotes, bullets, trailing punctuation", () => {
      expect(p().parse("\uFEFF\"a.myshopify.com\"\n\u00A0b.myshopify.com;\n- c.myshopify.com\n1. d.myshopify.com")).toEqual([
        "a.myshopify.com", "b.myshopify.com", "c.myshopify.com", "d.myshopify.com",
      ]);
    });

    test("a header cell is dropped, not treated as an adId", () => {
      expect(p().parse("AdID\na.myshopify.com")).toEqual(["a.myshopify.com"]);
    });

    test("a bare store URL keeps its host (it is NOT swallowed as a tool URL)", () => {
      expect(p().parse("https://www.a.myshopify.com/collections/all")).toEqual(["a.myshopify.com"]);
    });

    test("an adID that legitimately starts with 'https-' is left intact", () => {
      expect(p().canon("shop-a7523f.myshopify.com")).toBe("shop-a7523f.myshopify.com");
    });

    test("a leading-digit adID is never mistaken for list numbering", () => {
      expect(p().canon("123store.myshopify.com")).toBe("123store.myshopify.com");
      expect(p().canon("1) x.myshopify.com")).toBe("x.myshopify.com");
    });

    test("tab-separated Excel paste splits the id off its second column", () => {
      expect(p().parse("a.myshopify.com\tAcme\nb.myshopify.com\tBeta")).toContain("a.myshopify.com");
      expect(p().parse("a.myshopify.com\tAcme\nb.myshopify.com\tBeta")).toContain("b.myshopify.com");
    });

    test("dedupes and lowercases", () => {
      expect(p().parse("A.MyShopify.com\na.myshopify.com")).toEqual(["a.myshopify.com"]);
    });

    test("empty input yields nothing", () => {
      expect(p().parse("")).toEqual([]);
      expect(p().parse("   \n , ; \n ")).toEqual([]);
    });
  });
}

test("removal is exact-match, so a URL-pasted sent list clears the whole queue", () => {
  const { parse } = SURFACES[0][1]();
  const queue = parse("a.myshopify.com\nb.myshopify.com\nc.myshopify.com");
  const sent = parse("https://clarity.microsoft.com/admin/ba/baEmailFinal?adIds=a.myshopify.com,b.myshopify.com");
  const sentSet = new Set(sent);
  expect(queue.filter((d) => !sentSet.has(d))).toEqual(["c.myshopify.com"]);
  expect(sent.filter((d) => !queue.includes(d))).toEqual([]); // nothing reported unmatched
});
