import assert from "node:assert/strict";
import test from "node:test";
import { findBrowser } from "./browser.ts";
import { fitTexts } from "./text-layout.ts";

test("text wraps at its size when it can, and shrinks when it must", async () => {
  const text = "Before, nothing on the page says that the change was saved.";
  const request = { text, size: 36, minSize: 20, weight: 400, width: 500 };

  const [roomy, tight] = await fitTexts(await findBrowser(), [
    { ...request, maxLines: 8 },
    { ...request, maxLines: 2 },
  ]);

  assert.ok(roomy && tight);
  assert.equal(roomy.size, 36);
  assert.ok(roomy.lines.length > 2);
  assert.equal(roomy.lines.join(" "), text);
  assert.ok(tight.size < 36);
  assert.equal(tight.lines.length, 2);
  assert.equal(tight.lines.join(" "), text);
});
