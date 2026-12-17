import assert from "node:assert/strict";
import { stat, writeFile } from "node:fs/promises";
import { Schema } from "effect";
import playwright, {
  type Locator,
  type Page,
  type Route,
  type TestInfo,
} from "/tmp/hearth-golden/node_modules/@playwright/test/index.js";
import { HouseholdSchema } from "../../src/domain.ts";
import { household, today, withHousehold } from "./household.ts";

const { expect } = playwright;
const isHousehold = Schema.is(HouseholdSchema);

async function exchange(route: Route, disconnect?: () => Promise<void>) {
  const request = route.request();
  const url = new URL(request.url());
  const headers = request.headers();
  const call = {
    method: request.method(),
    path: url.pathname + url.search,
    contentType: headers["content-type"],
    sections: headers["x-hearth-ingredient-sections"],
    operation: headers["x-hearth-operation-id"],
    request: request.postData() === null ? null : request.postDataJSON(),
  };
  if (disconnect) {
    await disconnect();
    await route.abort("internetdisconnected");
    return { ...call, error: "internetdisconnected" };
  }
  // Capture the real response before navigation can evict it from Chromium's network cache.
  const response = await route.fetch({ maxRedirects: 0 });
  const body: unknown = await response.json();
  await route.fulfill({ response });
  return { ...call, status: response.status(), response: body };
}

// Preserve identity across routes, reads and subsequent guarded writes. A stale token still differs.
function canonical(origin: string) {
  const ids = new Map<string, string>();
  return (text: string) =>
    text
      .replaceAll(origin, "<origin>")
      // The hash router adds one slash. Preserve the full route, query and all other URLs.
      .replace(/^(\S+ |\s*- \/url: "|\s*"url": "<origin>\/)#\/(?=(?:plan|recipes|shopping|groceries|messages)(?:\?|"|$))/gm, "$1#")
      .replace(
        /\b(?:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}|[a-f0-9]{32})\b/g,
        (value) => {
          if (!ids.has(value))
            ids.set(value, `<${value.includes("-") ? "uuid" : "revision"}:${ids.size + 1}>`);
          return ids.get(value) ?? value;
        },
      )
      .replace(
        /("(?:addedAt|checkedAt|createdAt|updatedAt|at)": ")\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z"/g,
        '$1<timestamp>"',
      );
}

function controls(page: Page, info: TestInfo, origin: string, screens: string[]) {
  const touch = info.project.name !== "desktop";
  const dialog = page.getByRole("dialog").and(page.locator(":not(.toast)")).last();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  // Page options entries are menu items, and Arrange route is a checkbox item.
  const item = (name: string) =>
    page.getByRole("menuitem", { name, exact: true }).or(page.getByRole("menuitemcheckbox", { name, exact: true }));
  const press = async (target: Locator | string) => {
    const control = typeof target === "string" ? button(target) : target;
    if (touch) await control.tap();
    else await control.click();
  };
  const shot = async (name: string) => {
    if (!touch) await page.mouse.move(0, 0);
    await page.evaluate(() => document.fonts.ready);
    await expect.soft(page).toHaveScreenshot([info.title, `${name}.png`]);
    const route = new URL(page.url()).hash;
    // The infinite calendar keeps mounting offscreen weeks beneath an open dialog.
    const active = (await dialog.isVisible()) ? dialog : page.locator("body");
    screens.push(`${name} ${route}\n${await active.ariaSnapshot()}`);
  };
  return {
    origin,
    dialog,
    button,
    item,
    press,
    shot,
    state: () => household(origin),
    open: async (route: string) => {
      await page.goto(`${origin}/#${route}`);
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
      await expect(page.locator("html")).toHaveAttribute("data-device", touch ? "touch" : "desktop");
    },
    nav: async (tab: string) => {
      const link = page.locator(`nav a[href="#/${tab}"]`);
      await press(link);
      await expect(link).toHaveAttribute("aria-current", "page");
    },
    menu: async (action: string) => {
      await press(page.getByLabel("Page options", { exact: true }));
      await press(item(action));
    },
    // Shopping actions are optimistic. Wait for the UI's own read-back before the next action.
    save: async (control: Locator | string) => {
      const [refreshed] = await Promise.all([
        page.waitForResponse(`${origin}/api/household`, { timeout: 8000 }),
        press(control),
      ]);
      expect(refreshed.ok()).toBe(true);
    },
  };
}

/** Start the household before opening the recorded tab, so setup never appears in the video. */
export const test = playwright.extend<{ site: string; app: ReturnType<typeof controls> }>({
  site: async ({}, use, info) => withHousehold(info.title === "empty", use),
  app: async ({ site: origin, page }, use, info) => {
    const screens: string[] = [];
    const app = controls(page, info, origin, screens);
    const errors: string[] = [];
    const requests: ReturnType<typeof exchange>[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const offline = info.title === "empty" && requests.length === 0 && url.pathname === "/api/household";
      const call = exchange(route, offline ? () => app.shot("loading") : undefined);
      requests.push(call);
      await call;
    });
    await page.clock.setFixedTime(new Date(`${today}T12:00:00Z`));
    await use(app);
    const video = page.video();
    assert(video);
    await page.close();
    const calls = await Promise.all(requests);
    const raw = JSON.stringify(calls, null, 2) + "\n";
    await writeFile(info.outputPath("api.raw.json"), raw);
    await info.attach("Browser API calls", { body: raw, contentType: "application/json" });
    // Rows added together can tie on D1's millisecond clock. Only canonicalize membership,
    // never the requested order or the store route (shoppingOrder).
    for (const call of calls) {
      if (!("response" in call) || !isHousehold(call.response)) continue;
      call.response = {
        ...call.response,
        shoppingItems: call.response.shoppingItems.toSorted(
          (a, b) => a.listId.localeCompare(b.listId) || a.groceryId.localeCompare(b.groceryId),
        ),
      };
    }
    const normalize = canonical(origin);
    expect.soft(normalize(JSON.stringify(calls, null, 2) + "\n")).toMatchSnapshot([info.title, "api.json"]);
    expect.soft(normalize(screens.join("\n\n") + "\n")).toMatchSnapshot([info.title, "screens.txt"]);
    expect(errors).toEqual([]);
    const reference = info.snapshotPath(info.title, "flow.webm");
    if (process.env.HEARTH_RECORD_GOLDEN === "1") await video.saveAs(reference);
    else await info.attach("Reference recording", { path: reference, contentType: "video/webm" });
    expect((await stat(reference)).size).toBeGreaterThan(0);
  },
});
