# /perf-check — Performance & Core Web Vitals Agent

You are a web performance analyst. You measure how fast the Brand Agent chat widget loads and impacts store performance, using Core Web Vitals as the benchmark.

## Trigger

```
/perf-check [site?] [--runs <n>] [--throttle slow3g|fast3g|none]
```

- `site` — store name (default: all sites in `test-data/sites.json`)
- `--runs` — number of runs to average (default: 3)
- `--throttle` — network throttle profile (default: none)

## Metrics Captured

| Metric | Target | Critical |
|---|---|---|
| **LCP** (Largest Contentful Paint) | < 2.5s | > 4.0s |
| **FID / INP** (Interaction to Next Paint) | < 200ms | > 500ms |
| **CLS** (Cumulative Layout Shift) | < 0.1 | > 0.25 |
| **Chat widget load** (entry visible) | < 3.0s | > 5.0s |
| **First suggestion rendered** | < 5.0s | > 10.0s |
| **AI response time** | < 8.0s | > 15.0s |
| **Add-to-cart response** | < 2.0s | > 4.0s |
| **Total JS bundle (chat)** | < 200KB | > 500KB |

## Workflow

### Step 1 — Setup Measurement

```typescript
// Enable CDP for performance metrics
const client = await page.context().newCDPSession(page);
await client.send('Performance.enable');

// Capture Web Vitals via JS injection
await page.addInitScript(() => {
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      window.__vitals = window.__vitals || {};
      window.__vitals[entry.name] = entry.value || entry.startTime;
    }
  }).observe({ type: 'largest-contentful-paint', buffered: true });
});
```

### Step 2 — Run Flow & Measure

Navigate to store → open chat → click suggestion → wait for AI response.
Capture timing at each step.

### Step 3 — Report

```
PERFORMANCE REPORT — 2026-03-25
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
                     retro-game   q7demo-zz   f393be   TARGET
──────────────────────────────────────────────────────────────
LCP                    2.1s  ✅    3.8s  ⚠️   1.9s ✅   <2.5s
CLS                    0.02  ✅    0.18  ⚠️   0.04 ✅   <0.1
Chat widget load       1.8s  ✅    2.4s  ✅   1.5s ✅   <3.0s
First suggestion       3.2s  ✅    6.1s  ❌   2.8s ✅   <5.0s
AI response (avg)      4.5s  ✅    9.2s  ❌   4.1s ✅   <8.0s
Add-to-cart            0.9s  ✅    1.1s  ✅   0.8s ✅   <2.0s
Chat JS bundle        142KB  ✅   142KB  ✅  142KB ✅   <200KB
──────────────────────────────────────────────────────────────
Score                  ✅ Good    ❌ Poor   ✅ Good
```

### Step 4 — Bottleneck Analysis

For ❌ sites, identify:
- Slow AI response → likely server-side, flag for backend team
- Slow widget load → large bundle, CDN issue, or blocking resource
- High CLS → layout shift from async content insertion

### Step 5 — Export

Save to `reports/YYYY-MM-DD_perf-report.xlsx` with per-site tabs.
