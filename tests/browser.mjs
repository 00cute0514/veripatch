import assert from "node:assert/strict";
import { checkConsent } from "./consent.mjs";
const task = await createTaskSpace("VeriPatch browser checks");
const p = task.page("p1");
await p.goto("http://127.0.0.1:4173/");
await p.waitForFunction(
  () => document.body.innerText.includes("Review decision"),
  undefined,
  { timeout: 90000 },
);
async function inspect(view) {
  for (const [width, height] of [
    [1440, 900],
    [1280, 720],
    [390, 844],
  ]) {
    await p.cdp("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const result = await p.evaluate(async () => {
      await document.fonts.ready;
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
      const root = document.documentElement;
      return {
        width: innerWidth,
        height: innerHeight,
        x: root.scrollWidth - innerWidth,
        y: root.scrollHeight - innerHeight,
        overflow: [...document.querySelectorAll("body *")]
          .filter(
            (e) =>
              e.clientWidth &&
              e.scrollWidth > e.clientWidth + 1 &&
              !e.closest("svg"),
          )
          .map((e) => e.tagName),
      };
    });
    console.log(view, result);
    assert.deepEqual(result, { width, height, x: 0, y: 0, overflow: [] });
  }
}
async function button(name) {
  const current = await p.snapshot({ scope: "full_page" });
  assert.ok(current.includes(name), name);
  await p.click('loc=role:button[name="' + name + '"]');
}
await inspect("Review");
await button("Trace");
assert.ok(
  (await p.snapshot({ scope: "full_page" })).includes("HALLUCINATION_DETECTED"),
);
await inspect("Trace");
await button("Evaluations");
await inspect("Evaluations");
await button("Review");
await button("Review decision");
await p.evaluate(() =>
  Promise.all(document.getAnimations().map((a) => a.finished)),
);
await inspect("Decision");
await p.snapshot();
await p.fill('loc=role:textbox[name="Reason"]', "Require finance review");
await button("Reject with Reason");
await p.waitForFunction(() =>
  document.body.innerText.includes("Patch rejected"),
);
console.log("Review rejected, no source edit requested");
await checkConsent(p);
