import { test, expect } from "@playwright/test";
import { judgePreview, judgeSend, type ResultPanel } from "../tools/modules/rfm-offwaitlist";

// Ready for Merchant → Clarity /admin/ba/offwaitlist. Send only on a 1/1 preview for THIS
// adID; SENT only when Clarity's own sentence names THIS adID. Anything else is reported.
const AD = "samplepharmacy-gr";
const panel = (summary: string, title: string, status: string, body: string): ResultPanel =>
  ({ summary, items: [{ title, status, body }], text: `${summary}\n${title}\n${status}\n${body}` });

test.describe("off-waitlist gate", () => {
  test("preview 1/1 Success for the adID passes and reads recipients", () => {
    const v = judgePreview(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success",
      "Emails:\nmerchant@example.com\nSubject: Your brand agent is ready to go live!"), AD);
    expect(v.ok).toBe(true);
    expect(v.recipients).toBe("merchant@example.com");
  });

  test("preview for a different adID, a failure, or 0 succeeded is not sent", () => {
    expect(judgePreview(panel("Processed 1 request · 1 succeeded", "Advertiser ID: other-x", "Success", ""), AD).ok).toBe(false);
    expect(judgePreview(panel("Processed 1 request · 0 succeeded", `Advertiser ID: ${AD}`, "Failed", "No project"), AD).ok).toBe(false);
    expect(judgePreview(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Error", ""), AD).ok).toBe(false);
    expect(judgePreview({ summary: "", items: [], text: "" }, AD).ok).toBe(false);
  });

  test("send: the verbatim success sentence verifies and parses project + partner", () => {
    const v = judgeSend(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success",
      `Emails sent successfully to project admins of project demo0proj1, with shopify partner name Sampleco Pharmacy and advertiserId: ${AD}`), AD);
    expect(v).toMatchObject({ ok: true, project: "demo0proj1", partner: "Sampleco Pharmacy" });
  });

  test("send: Success without the sentence, or a sentence for another adID, is NOT sent", () => {
    expect(judgeSend(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success", "Emails:\nx@y.com"), AD).ok).toBe(false);
    expect(judgeSend(panel("Processed 1 request · 1 succeeded", `Advertiser ID: ${AD}`, "Success",
      "Emails sent successfully to project admins of project p1, with shopify partner name X and advertiserId: other-x"), AD).ok).toBe(false);
  });
});
