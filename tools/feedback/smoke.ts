import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Schema } from "effect";
import { FeedbackDraftSchema, FeedbackInputSchema, FeedbackSchema } from "../../src/feedback-contract.ts";

// Supplied by task ui:setup, not a production dependency.
const { default: { chromium, webkit, devices } } = await import("/tmp/hearth-ui/node_modules/playwright/index.js");
const live = process.argv.includes("--live-intake");
assert(process.argv.slice(2).every(arg => arg === "--live-intake"));
const url = "http://127.0.0.1:8790";
const artifacts = resolve(".amp/in/artifacts");
await mkdir(artifacts, { recursive: true });
await mkdir(".amp/feedback-state", { recursive: true, mode: 0o700 });
const initial = await (await fetch(`${url}/api/household`)).text();
const browsers = [];
let savedTicket;
if (live) {
  try { savedTicket = Schema.decodeUnknownSync(FeedbackInputSchema)(JSON.parse(await readFile(".amp/feedback-state/validation-ticket-v2.json", "utf8"))); }
  catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error; }
}
try {
  for (const [name, engine, profile] of [
    ["desktop", chromium, { viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2 }],
    ["iphone", webkit, devices["iPhone 14"]],
    ["ipad", webkit, devices["iPad Pro 11"]],
  ] as const) {
    const browser = await engine.launch();
    browsers.push(browser);
    const context = await browser.newContext({ ...profile, deviceScaleFactor: 2 });
    // Approximate installed display mode; this is not a physical-device/installation test.
    if (name !== "desktop") await context.addInitScript(() => {
      const original = window.matchMedia.bind(window);
      window.matchMedia = (query) => query === "(display-mode: standalone)" ? Object.defineProperty(original(query), "matches", { value: true }) : original(query);
    });
    const page = await context.newPage();
    const errors: string[] = [];
    const submissions: unknown[] = [];
    page.on("pageerror", (error: Error) => errors.push(error.message));
    page.on("request", request => { if (new URL(request.url()).pathname === "/api/feedback") submissions.push(request.postDataJSON()); });
    await page.goto(`${url}/?source=feedback-smoke&access_token=disposable-query-credential#/shopping?mode=arrange`);
    await page.getByRole("heading", { name: "Shopping list", exact: true }).waitFor();
    await page.getByLabel("Page options", { exact: true }).waitFor();
    // The header precedes household hydration, which canonicalizes the initial route.
    await page.locator(".shopping-layout").waitFor();
    await page.evaluate(() => history.replaceState(history.state, "", `${location.href}&api_key=disposable-fragment-credential`));
    const open = async () => {
      await page.locator(".calendar,.recipe-list,.shopping-layout,.grocery-catalog").first().waitFor();
      const before = page.url();
      await page.getByLabel("Page options", { exact: true }).click();
      await page.getByRole("menuitem", { name: "File a ticket", exact: true }).click();
      await page.getByRole("dialog", { name: "File a ticket" }).waitFor();
      assert.equal(page.url(), before, "Feedback does not change routing/history");
      assert(!(await page.getByRole("dialog").and(page.locator(":not(.toast)")).innerText()).includes("http"), "Payload URL is not displayed in submission UI");
      assert.equal(await page.getByRole("dialog").and(page.locator(":not(.toast)")).getByRole("button", { name: "Share link" }).count(), 0, "Transient feedback cannot expose a URL-copy prompt");
    };
    await open();
    const field = page.getByLabel("Your request", { exact: true });
    assert(await field.evaluate(element => element === document.activeElement), `${name} autofocus`);
    if (name !== "desktop") assert(await page.evaluate(() => matchMedia("(pointer: coarse)").matches), `${name} touch pointer`);
    assert(await page.getByRole("button", { name: "Send ticket", exact: true }).isDisabled());
    await field.fill("Keyboard check, not submitted");
    await field.press("Shift+Enter");
    assert((await field.inputValue()).endsWith("\n"), `${name} Shift+Enter keeps a new line`);
    await field.dispatchEvent("keydown", { key: "Enter", isComposing: true });
    assert.equal(await page.evaluate(() => sessionStorage.getItem("hearth-feedback-attempt")), null, `${name} IME Enter does not submit`);
    const deviceDraftStorage = await page.evaluate(() => sessionStorage.getItem("hearth-feedback-draft"));
    assert(deviceDraftStorage !== null, `${name} device draft persisted`);
    const deviceDraftRaw = JSON.parse(deviceDraftStorage);
    const deviceDraft = Schema.decodeUnknownSync(FeedbackDraftSchema)(deviceDraftRaw);
    assert.equal(deviceDraft.context.browser.viewport.width, await page.evaluate(() => innerWidth));
    assert.equal(deviceDraft.context.browser.userAgent, await page.evaluate(() => navigator.userAgent));
    if (name !== "desktop") assert.equal(deviceDraft.context.browser.display, "standalone");
    assert(!JSON.stringify(deviceDraftRaw).includes("disposable-query-credential") && !JSON.stringify(deviceDraftRaw).includes("disposable-fragment-credential"), "URL credential parameters redacted before draft persistence");
    assert.equal(new URL(deviceDraft.context.page.url).searchParams.get("source"), "feedback-smoke");
    assert.equal(new URL(deviceDraft.context.page.url).searchParams.get("access_token"), "[redacted]");
    assert(new URL(deviceDraft.context.page.url).hash.includes("mode=arrange"), "Full navigation query/hash preserved");
    await field.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".modal[data-open]"));
    await page.evaluate(() => sessionStorage.removeItem("hearth-feedback-draft"));
    await page.goto(`${url}/#/groceries?search=Bearer+disposable-search-credential`);
    await open();
    await field.fill("Privacy check, not submitted");
    const privateSearchStorage = await page.evaluate(() => sessionStorage.getItem("hearth-feedback-draft"));
    assert(privateSearchStorage !== null, `${name} private search draft persisted`);
    const privateSearchRaw = JSON.parse(privateSearchStorage);
    const privateSearchDraft = Schema.decodeUnknownSync(FeedbackDraftSchema)(privateSearchRaw);
    assert.equal(privateSearchDraft.context.page.view.search, "[redacted]");
    assert(!JSON.stringify(privateSearchRaw).includes("disposable-search-credential"), "Structured search cannot reintroduce a redacted credential");
    await field.press("Escape");
    await page.goto(`${url}/?source=feedback-smoke#/shopping?mode=arrange`);
    await page.evaluate(ticket => {
      if (ticket) sessionStorage.setItem("hearth-feedback-draft", JSON.stringify(ticket));
      else sessionStorage.removeItem("hearth-feedback-draft");
    }, savedTicket);
    await open();
    if (!savedTicket) {
      assert(await page.getByRole("button", { name: "Send ticket", exact: true }).isDisabled());
      await field.fill("Isolated intake validation: improve the empty shopping-list explanation to say how to add groceries using Add an item. Build a local review demo only, with disposable sample data.");
      await field.press("Shift+Enter");
      await field.press("End");
      await field.type("Keep the existing Hearth design.");
      assert((await field.inputValue()).includes("\n"), "Shift+Enter adds a line without submitting");
    }
    await page.screenshot({ path: `${artifacts}/feedback-${name}.png` });
    const draftStorage = await page.evaluate(() => sessionStorage.getItem("hearth-feedback-draft"));
    assert(draftStorage !== null, `${name} draft persisted before submission`);
    const draft = Schema.decodeUnknownSync(FeedbackDraftSchema)(JSON.parse(draftStorage));
    assert.equal(draft.context.page.name, "shopping");
    assert.equal(draft.context.page.view.mode, "arrange");
    // Real HTTP-boundary failure: no mocked component/dependency, no external event yet.
    let releaseFault: () => void = () => {};
    const gate = new Promise<void>(resolve => { releaseFault = resolve; });
    await page.route("**/api/feedback", async route => {
      await gate;
      await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Temporary validation outage. Retry safely with this draft." }) });
    });
    const beforeSubmission = Date.now();
    await field.press("Enter");
    await page.getByRole("button", { name: "Sending…" }).waitFor();
    const submittedStorage = await page.evaluate(() => sessionStorage.getItem("hearth-feedback-draft"));
    assert(submittedStorage !== null, `${name} submitted draft persisted`);
    const submittedRaw = JSON.parse(submittedStorage);
    const submitted = Schema.decodeUnknownSync(FeedbackInputSchema)(submittedRaw);
    if (!savedTicket) assert(Date.parse(submitted.clientSubmittedAt) >= beforeSubmission && Date.parse(submitted.clientSubmittedAt) <= Date.now(), "Client timestamp captures first submission, not dialog opening");
    assert(await page.getByRole("button", { name: "Sending…" }).isDisabled());
    await page.screenshot({ path: `${artifacts}/feedback-${name}-sending.png` });
    releaseFault();
    await page.getByRole("alert").filter({ hasText: "Temporary validation outage" }).waitFor();
    assert.equal(await field.inputValue(), submitted.request);
    const newTicket = page.getByRole("button", { name: "Start a new ticket" });
    await newTicket.scrollIntoViewIfNeeded();
    const actionBounds = await newTicket.boundingBox();
    const dialogBounds = await page.getByRole("dialog").and(page.locator(":not(.toast)")).boundingBox();
    assert(actionBounds !== null, `${name} new-ticket action has a bounding box`);
    assert(dialogBounds !== null, `${name} dialog has a bounding box`);
    assert(actionBounds.height >= 44);
    assert(actionBounds.y >= dialogBounds.y && actionBounds.y + actionBounds.height <= dialogBounds.y + dialogBounds.height, "New-ticket action is reachable inside the scrollable dialog");
    await page.screenshot({ path: `${artifacts}/feedback-${name}-error.png` });
    await page.goto(`${url}/#/shopping`);
    await page.locator(".shopping-layout").waitFor();
    await page.reload();
    await open();
    assert.equal(await field.inputValue(), submitted.request);
    assert(await field.getAttribute("readonly") !== null, "Attempt identity survives reload");
    const reloadedStorage = await page.evaluate(() => sessionStorage.getItem("hearth-feedback-draft"));
    assert(reloadedStorage !== null, `${name} submitted draft survived reload`);
    assert.deepEqual(JSON.parse(reloadedStorage), submittedRaw);
    await page.unroute("**/api/feedback");
    if (live) {
      // Persist validation identity before the external effect, including uncertain HTTP outcomes.
      await writeFile(".amp/feedback-state/validation-ticket-v2.json", JSON.stringify(submitted), { mode: 0o600 });
      await field.press("Enter");
      await page.getByRole("heading", { name: "On its way to Amp" }).waitFor();
      await page.screenshot({ path: `${artifacts}/feedback-${name}-success.png` });
      assert.equal(await page.evaluate(() => sessionStorage.getItem("hearth-feedback-draft")), null);
      await page.getByRole("button", { name: "Done", exact: true }).click();
      // Closing restores focus on the next animation frame, not synchronously with click.
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Page options");
      assert(await page.getByLabel("Page options", { exact: true }).evaluate(element => element === document.activeElement), "Focus returns to entry point");
      savedTicket = submitted;
      const envelope = Schema.decodeUnknownSync(FeedbackSchema)(JSON.parse(await readFile(".amp/feedback-state/validation-envelope-v2.json", "utf8")));
      assert("context" in envelope, "Browser submission produces a browser envelope, not an MCP one");
      assert.deepEqual(envelope.context, submitted.context);
      assert.equal(envelope.clientSubmittedAt, submitted.clientSubmittedAt);
      assert.equal(envelope.delivery.identity, null, "Local demo does not invent an authenticated user");
      assert.equal(envelope.delivery.correlation.operationId, submitted.id);
      assert(envelope.delivery.build !== "unversioned");
      await writeFile(`${artifacts}/feedback-payload-v2.json`, JSON.stringify(envelope, null, 2));
    } else {
      await field.press("Enter");
      await page.getByRole("alert").filter({ hasText: "isn’t connected" }).waitFor();
      await page.getByLabel("Close dialog").click();
    }
    assert.equal(submissions.length, 2, `${name} captured initial submission and retry`);
    assert.deepEqual(submissions[0], submissions[1], "Retry keeps exact request, timestamp and originating page/device context after navigation/reload");
    assert.deepEqual(errors, [], `${name} browser errors`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} no page overflow`);
    console.log(`PASS ${name}: labelled dialog, focus, Enter/Shift+Enter, preserved context and draft, ${live ? "real Worker/Amp acknowledgement" : "honest disconnected state"}${name === "desktop" ? "" : ", coarse pointer and standalone display emulation"}`);
    await context.close();
  }
  assert.equal(await (await fetch(`${url}/api/household`)).text(), initial, "No household mutations");
  if (live) {
    const privateConfig = JSON.parse(await readFile(".amp/feedback-state/owner.json", "utf8"));
    const assets = ".amp/in/feedback/dist/assets";
    for (const name of await readdir(assets)) if (name.endsWith(".js")) {
      const asset = await readFile(`${assets}/${name}`, "utf8");
      assert(!asset.includes(privateConfig.signingKey) && !asset.includes((await readFile(".amp/feedback-state/webhook-url", "utf8")).trim()), "No credentials in browser assets");
    }
  }
  console.log("PASS household unchanged; review screenshots in .amp/in/artifacts; live runs reuse one ticket across devices");
} finally {
  for (const browser of browsers) await browser.close();
}
