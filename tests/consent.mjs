import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { withWorkbench } from "./workbench.mjs";

export async function checkConsent(page) {
  const lines = [];
  const responder = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    lines.push(JSON.parse(JSON.parse(body).messages[0].content).location.line);
    res.end("{}");
  });
  responder.listen(0, "127.0.0.1");
  await once(responder, "listening");
  const VP_LOCAL_URL = "http://127.0.0.1:" + responder.address().port + "/v1";
  try {
    await withWorkbench("/", { VP_LOCAL_URL }, async (url) => {
      await page.cdp("Emulation.setDeviceMetricsOverride", {
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await page.goto(url.href);
      await page.waitForSelector("input[type=checkbox]");
      const click = async (selector) => {
        await page.snapshot();
        await page.click(selector);
      };
      const unchecked = async () => {
        const state = await page.evaluate(() => [
          document.querySelector("input[type=checkbox]").checked,
          document.querySelector(".controls button").disabled,
        ]);
        assert.deepEqual(state, [false, true]);
      };
      const review = async () => {
        await click("input[type=checkbox]");
        await click('loc=role:button[name="Run review"]');
        await page.waitForFunction(() =>
          document.body.innerText.includes("Write blocked"),
        );
      };
      await unchecked();
      await click("input[type=checkbox]");
      await click('.queue button:has-text("MER-211")');
      await unchecked();
      await click('.queue button:has-text("MER-210")');
      await review();
      await click('.queue button:has-text("MER-211")');
      await unchecked();
      await page.evaluate(() =>
        document.querySelector(".controls button").click(),
      );
      assert.deepEqual(lines, [7, 7]);
      await review();
      assert.deepEqual(lines, [7, 7, 13, 13]);
      console.log("MER-211 requests before consent: 0, after consent: 2");
    });
  } finally {
    responder.close();
  }
}
