import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { clock, draftOf, stepsOf } from "../src/cooking-contract.ts";
import { addDays } from "../src/domain.ts";
import { seedCookingWeekend, type CookingFixture } from "./cooking-fixtures.ts";
import { smokeArgs } from "./smoke-args.ts";

import { chromium, webkit, devices, expect } from "@playwright/test";
import type * as Playwright from "@playwright/test";

// The cooking agenda's acceptance checks on iPad landscape and portrait, iPhone and desktop. Every profile
// seeds its own disposable weekend, so shared checks and timers never cross profiles.

const { url, racing, selected, verify } = smokeArgs();
const root = new URL(url).origin;
assert(["localhost", "127.0.0.1"].includes(new URL(root).hostname), "Disposable local data only");
const artifacts = resolve(".amp/in/artifacts");
await mkdir(artifacts, { recursive: true });
const errors: string[] = [];
const seeded: CookingFixture[] = [];
let count = 0;

// Nothing an agent says or needs belongs in Hearth: the agenda has no agent, suggestion or subscription UI.
const agentWords = /\b(agent|suggest\w*|subscri\w*|approve\w*|amp)\b/i;

try {
  for (const [engine, profile, device, options] of [
    [webkit, "ipad-landscape", "touch", devices["iPad Pro 11 landscape"]],
    [webkit, "ipad-portrait", "touch", devices["iPad Pro 11"]],
    [webkit, "iphone", "touch", devices["iPhone 14"]],
    [chromium, "desktop", "desktop", { viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 }],
  ] as const) {
    if (racing && profile !== "desktop") continue;
    const browser = await engine.launch();
    const context = await browser.newContext({ ...options, timezoneId: "America/New_York" });
    const page = await context.newPage();
    // Advance the browser to its next poll. The Worker clock and all HTTP traffic remain real.
    if (racing) await page.clock.install();
    const nextPoll = async () => { if (racing) await page.clock.fastForward(5100); };
    let scenario = "initial load";

    page.on("pageerror", (error) => {
      const message = `${profile}: ${scenario}: ${error.name}: ${error.message}`;
      errors.push(message);
      console.error(message);
    });

    try {
      // Match the whole label before seeding: even a single word may name a check, not a profile.
      const checks: { name: string; run: () => Promise<void> }[] = [];
      const check = (name: string, run: () => Promise<void>) => {
        if (selected(`${profile}: ${name}`)) checks.push({ name, run });
      };

      const link = (date: string, cook = true) =>
        `${root}/?device=${device}#/plan?week=${saturday}${cook ? `&view=cook&date=${date}` : ""}`;

      // Writes are sent one after another and a page that goes away drops the ones still waiting, so
      // a check lets them finish before it reloads: no write in flight, and none started for a moment.
      let writing = 0;
      let wrote = 0;
      page.on("request", (request) => { if (request.method() !== "GET") { writing++; wrote++; } });
      const settled = (request: Playwright.Request) => { if (request.method() !== "GET") writing--; };
      page.on("requestfinished", settled);
      page.on("requestfailed", settled);

      const saved = async () => {
        for (let seen = -1; writing > 0 || seen !== wrote; ) {
          seen = wrote;
          await page.waitForTimeout(300);
        }
      };

      const open = async (target: Playwright.Page, date: string) => {
        if (target === page && !racing) await saved();
        await target.goto("about:blank");
        await target.goto(link(date));
        // The loading shell is also .agenda. Only block refreshes after the initial read has rendered.
        await expect(target.locator(".agenda-progress, .agenda-setup")).toBeVisible();
      };

      const shot = async (name: string, fullPage = false) => {
        if (racing) return;
        await page.evaluate(() => document.fonts.ready);
        await page.screenshot({ path: resolve(artifacts, `cooking-${profile}-${name}.png`), fullPage });
      };

      const agenda = page.locator(".agenda");
      const dialog = () => page.locator(".modal[data-open]");
      const progress = (target = page) => target.locator(".agenda-progress");
      const row = (title: string, target = page) => target.locator(".agenda-row:not(.forward)", { has: target.getByText(title, { exact: true }) });
      const timeOf = async (title: string) => (await row(title).locator(".agenda-time").innerText()).split("\n")[0];
      const tray = page.locator(".agenda-tray");
      const seconds = (text: string) => { const [m, s] = text.split(":").map(Number); return m * 60 + s; };
      const left = async (name: string) => seconds(await tray.locator("span", { hasText: name }).locator("b").innerText());
      const timerOn = async (date: string, id: string) => (await fixture.day(date))?.tasks.flatMap((task) => (task.kind === "step" && task.id === id && task.timer ? [task.timer] : []))[0];
      // Advance only this document's wall clock. Observe native Web Audio without replacing playback.
      const expire = (target: Playwright.Page, endsAt: number) => target.evaluateHandle((deadline) => {
        const tones: number[] = [];
        const start = OscillatorNode.prototype.start;
        OscillatorNode.prototype.start = function (...args) {
          tones.push(this.frequency.value);
          start.apply(this, args);
        };
        Date.now = () => deadline;
        window.dispatchEvent(new Event("focus"));
        return tones;
      }, endsAt);

      check("the date and Cook this day open the agenda, and Back returns to the plan", async () => {
        await page.goto(link(saturday, false), { waitUntil: "networkidle" });
        const day = page.locator(`#plan-${saturday}`);
        await expect(day.locator(".meal-card")).toHaveCount(5);
        await expect(day.getByRole("button", { name: /^Add meal for/ })).toBeVisible();
        const cook = day.getByRole("button", { name: /^Cook this day/ });
        const box = await cook.boundingBox();
        assert(box && box.width >= 44 && box.height >= 44, "Cook this day is a 44 px target");
        await day.evaluate((element) => element.scrollIntoView({ block: "start" }));
        await shot("plan");
        await day.getByRole("button", { name: /^Open the cooking agenda for Saturday/ }).click();
        await expect(agenda.getByRole("heading", { name: "Cooking agenda" })).toBeVisible();
        expect(page.url()).toContain(`view=cook&date=${saturday}`);
        await page.goBack();
        await expect(day.locator(".meal-card")).toHaveCount(5);
        await cook.click();
        await expect(agenda).toBeVisible();
        await agenda.getByRole("button", { name: "Meal plan" }).click();
        await expect(agenda).toHaveCount(0);
        await expect(day.locator(".meal-card")).toHaveCount(5);
        // Meal cards keep their own gestures: a card still opens its meal, not the agenda.
        await day.locator(".meal-card").first().click();
        await expect(dialog()).toHaveAttribute("aria-label", "Meal details");
      });

      check("Saturday shows five dishes, four untimed prep windows and interleaved lunch", async () => {
        await open(page, saturday);
        await expect(progress()).toContainText("16 of 37 done");
        await expect(agenda.locator(".agenda-label")).toHaveText(/Saturday, [a-z]+ \d+, 20\d\d/i);
        const next = agenda.locator(".agenda-row.now");
        await expect(next).toContainText("Bake at 425°F");
        await expect(next.locator(".agenda-time")).toContainText("11:55 AM");
        await expect(next.locator(".agenda-time")).toContainText(/up next/i);
        // The next unfinished action is in view on arrival.
        await expect(next).toBeInViewport();
        const order = await agenda.locator(".agenda-row:not(.forward) .agenda-task b").allInnerTexts();
        assert.deepEqual(order.slice(0, 5), ["Bake at 425°F", "Roll the meatballs", "Simmer the meatballs", "Lower the oven to 350°F", "Fry the tortilla strips"]);
        assert.deepEqual(await Promise.all(order.slice(0, 5).map(timeOf)), ["11:55 AM", "11:56 AM", "12:07 PM", "12:10 PM", "12:11 PM"]);
        await shot("agenda");
        await agenda.getByRole("button", { name: /Prep ahead · 3\/5 done/ }).click();
        const windows = await agenda.locator(".agenda-prep .agenda-window").allInnerTexts();
        // The phone layout puts the date on the window's own line, so compare the window's name only.
        assert.deepEqual(windows.map((text) => text.replace(/\s*[A-Z][a-z]{2}, [A-Z][a-z]+ \d+$/, "")), ["Up to 3 days ahead", "Up to 2 days ahead", "Up to 1 day ahead", "The morning of", "The morning of"]);
        assert(windows.every((text) => !/\d:\d\d/.test(text)), "Prep windows carry dates, never clock times");
        assert.match(windows[0], /Wed, [A-Z][a-z]+ \d+/);
        await shot("prep");
        await agenda.getByRole("button", { name: /Show 13 earlier steps/ }).click();
        const dishes = new Set(await agenda.locator(".agenda-task small").allInnerTexts());
        assert.equal(dishes.size, 5, `Five dishes, got ${[...dishes].join(", ")}`);
        assert(!agentWords.test(await page.locator("body").innerText()), "No agent UI in Hearth");
      });

      check("prep checks undo, survive reload and share one count with another device", async () => {
        await open(page, saturday);
        const prep = agenda.getByRole("button", { name: /Prep ahead/ });
        if ((await prep.getAttribute("aria-expanded")) === "false") await prep.click();
        const sequence = (await fixture.day(saturday))?.sequence ?? 0;
        await agenda.getByRole("button", { name: "Complete Clean the leeks" }).click();
        await expect(progress()).toContainText("17 of 37 done");
        await agenda.getByRole("button", { name: "Undo Clean the leeks" }).click();
        await expect(progress()).toContainText("16 of 37 done");
        await agenda.getByRole("button", { name: "Complete Clean the leeks" }).click();
        await expect(progress()).toContainText("17 of 37 done");
        // All three taps are saved, in order.
        await saved();
        assert.equal((await fixture.day(saturday))?.sequence, sequence + 3);
        assert.equal((await fixture.day(saturday))?.tasks.find((task) => task.title === "Clean the leeks")?.done, true);
        await saved();
        await page.reload({ waitUntil: "networkidle" });
        await expect(progress()).toContainText("17 of 37 done");
        const other = await (await browser.newContext({ ...options, timezoneId: "America/New_York" })).newPage();
        await open(other, saturday);
        await expect(progress(other)).toContainText("17 of 37 done");
        const otherPrep = other.locator(".agenda").getByRole("button", { name: /Prep ahead/ });
        if ((await otherPrep.getAttribute("aria-expanded")) === "false") await otherPrep.click();
        await other.locator(".agenda").getByRole("button", { name: "Undo Clean the leeks" }).click();
        // The first device learns of it by rereading the day, without a reload.
        await expect(progress()).toContainText("16 of 37 done", { timeout: 15000 });
        await other.context().close();
      });

      check("checkbox, text and timer are separate 44 px targets and a step opens without losing the place", async () => {
        await open(page, saturday);
        const next = agenda.locator(".agenda-row.now");
        const boxes = [];
        for (const part of [".agenda-check", ".agenda-task", ".agenda-timer"]) {
          const box = await next.locator(part).boundingBox();
          assert(box && box.width >= 44 && box.height >= 44, `${part} is at least 44 × 44`);
          boxes.push(box);
        }
        const [a, b, c] = boxes;
        const before = (p: typeof a, q: typeof a) => p.x + p.width <= q.x + 0.5 || p.y + p.height <= q.y + 0.5;
        const apart = (p: typeof a, q: typeof a) => before(p, q) || before(q, p);
        assert(apart(a, b) && apart(b, c) && apart(a, c), "Targets do not overlap");
        const task = next.locator(".agenda-task");
        await row("Fry the tortilla strips").scrollIntoViewIfNeeded();
        const fry = row("Fry the tortilla strips").locator(".agenda-task");
        const scrolled = await page.evaluate(() => scrollY);
        await fry.click();
        await expect(dialog()).toContainText("Heat 2 cups oil to 375°F");
        await expect(dialog()).toContainText("Vegetarian Tortilla Soup · Step 3");
        await expect(dialog()).toContainText("Starts 12:11 PM");
        await expect(dialog()).toContainText("Still to do first: Cut the tortilla strips");
        await shot("step");
        await page.keyboard.press("Escape");
        await expect(dialog()).toHaveCount(0);
        await expect(fry).toBeFocused();
        assert(Math.abs((await page.evaluate(() => scrollY)) - scrolled) <= 2, "Escape restores the scroll position");
        await fry.click();
        await dialog().getByRole("button", { name: "Back to agenda" }).click();
        await expect(dialog()).toHaveCount(0);
        await expect(fry).toBeFocused();
        await fry.click();
        await expect(dialog()).toBeVisible();
        // Outside the sheet: its backdrop.
        await page.mouse.click(4, 4);
        await expect(dialog()).toHaveCount(0);
        assert(Math.abs((await page.evaluate(() => scrollY)) - scrolled) <= 2, "Tapping outside restores the scroll position");
        await row("Roll the meatballs").locator(".agenda-task").click();
        await expect(dialog()).toContainText("Note: Keep a few meatballs plain for the kids.");
        await dialog().getByRole("button", { name: "Mark done" }).click();
        await expect(dialog()).toHaveCount(0);
        await expect(progress()).toContainText("17 of 37 done");
        await expect(row("Roll the meatballs")).toHaveClass(/done/);
        await row("Roll the meatballs").getByRole("button", { name: "Undo Roll the meatballs" }).click();
        await expect(progress()).toContainText("16 of 37 done");
        await expect(task).toBeVisible();
      });

      check("a confirmed check survives a failed refresh and a stale day until a newer undo", async () => {
        const title = "Roll the meatballs";
        const day = `**/api/cooking-days/${saturday}`;
        await open(page, saturday);
        const before = await fixture.day(saturday);
        assert(before);
        let failed = 0;
        await page.route(day, async (route) => { await route.abort(); failed++; });
        const response = page.waitForResponse(`${day}/tasks/**`);
        await row(title).getByRole("button", { name: `Complete ${title}` }).click();
        const result = await response;
        assert.equal(result.status(), 200);
        assert.equal(result.request().postDataJSON().mealId, fixture.mealId("albondigas"));
        // Wait past settlement, not just for the immediate prediction.
        await expect.poll(() => failed).toBeGreaterThan(0);
        await nextPoll();
        await expect.poll(() => failed, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
        const checked = (await fixture.day(saturday))?.tasks.find((task) => task.id === ids.roll)?.done;
        console.log("  check 200; failed GETs:", failed, "API done:", checked, "agenda:", await progress().innerText());
        assert.equal(checked, true);
        await expect(row(title)).toHaveClass(/done/);
        await expect(progress()).toContainText("17 of 37 done");
        await shot("confirmed-check");
        await page.unroute(day);
        await page.route(day, (route) => route.fulfill({ json: { day: before } }));
        // A second poll proves the first stale response finished processing.
        for (let i = 0; i < 2; i++) {
          const stale = page.waitForResponse(day);
          await nextPoll();
          await (await stale).finished();
        }
        await expect(row(title)).toHaveClass(/done/);
        await fixture.act(saturday, ids.roll, { type: "uncheck" });
        await page.unroute(day);
        await nextPoll();
        await expect(progress()).toContainText("16 of 37 done", { timeout: 15000 });
        await expect(row(title)).not.toHaveClass(/done/);
      });

      check("an unanswered start reconciles off the agenda without a second start", async () => {
        const title = "Bake at 425°F";
        const day = `**/api/cooking-days/${saturday}`;
        const task = `${day}/tasks/**`;
        const header = page.locator(".timer-toggle");
        await open(page, saturday);
        const sequence = (await fixture.day(saturday))?.sequence;
        assert(sequence);
        const requests = new Set<string>();
        let failed = 0;
        let release = () => {};
        const gate = new Promise<void>((resolve) => { release = resolve; });
        await page.route(day, async (route) => { await route.abort(); failed++; });
        await page.route(task, async (route) => {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          const sent = route.request().postDataJSON();
          assert.equal(sent.mealId, fixture.mealId("gougeres"));
          requests.add(sent.requestId);
          await gate;
          await route.abort();
        });
        try {
          await row(title).locator(".agenda-timer").click();
          await expect.poll(() => requests.size).toBeGreaterThan(0);
          await agenda.getByRole("button", { name: "Meal plan" }).click();
          await expect(agenda).toHaveCount(0);
          await expect(header).toContainText(title);
          const before = failed;
          release();
          await expect.poll(() => failed).toBeGreaterThan(before);
          const timer = await timerOn(saturday, ids.bake);
          assert(timer);
          assert.deepEqual([...requests], [timer.id]);
          assert.equal((await fixture.day(saturday))?.sequence, sequence + 1);
          console.log("  answers lost; distinct IDs:", requests.size, "API:", timer.status, "header:", await header.innerText());
          await expect(header).toContainText(title);
          await fixture.act(saturday, ids.bake, { type: "extendTimer", timerId: timer.id, timerVersion: timer.version, minutes: 5 });
          await page.unroute(day);
          await nextPoll();
          await expect(header).toContainText(/00:19:\d\d/, { timeout: 15000 });
          const updated = await timerOn(saturday, ids.bake);
          assert(updated && updated.id === timer.id && updated.version === 2);
          assert.deepEqual([...requests], [timer.id]);
          assert.equal((await fixture.day(saturday))?.sequence, sequence + 2, "one start and one extension");
          console.log("  after recovery:", await header.innerText(), "version:", updated.version, "one durable start");
          await shot("reconciled-start");
          const tones = await expire(page, updated.endsAt);
          await expect.poll(() => tones.jsonValue()).toEqual([523.25, 659.25]);
          await fixture.act(saturday, ids.bake, { type: "stopTimer", timerId: updated.id, timerVersion: updated.version });
        } finally {
          release();
          await page.unroute(task);
          await page.unroute(day);
          await page.reload({ waitUntil: "networkidle" });
        }
      });

      check("a real refusal restores a predicted timer stop even when the refresh fails", async () => {
        await fixture.act(saturday, ids.bake, { type: "startTimer", minutes: 15 });
        const timer = await timerOn(saturday, ids.bake);
        assert(timer);
        await open(page, saturday);
        const day = `**/api/cooking-days/${saturday}`;
        const task = `${day}/tasks/**`;
        await page.route(day, (route) => route.abort());
        await fixture.act(saturday, ids.bake, { type: "extendTimer", timerId: timer.id, timerVersion: timer.version, minutes: 5 });
        let release = () => {};
        const gate = new Promise<void>((resolve) => { release = resolve; });
        await page.route(task, async (route) => { await gate; await route.continue(); });
        const response = page.waitForResponse(task);
        await tray.getByRole("button", { name: "Cancel Bake at 425°F timer" }).click();
        await expect(tray).toHaveCount(0);
        release();
        assert.equal((await response).status(), 409);
        await expect(agenda.getByRole("alert")).toContainText("changed since it was shown");
        await expect(tray).toContainText("Bake at 425°F");
        assert.equal((await timerOn(saturday, ids.bake))?.version, 2);
        console.log("  stop 409; restored:", await tray.innerText());
        await page.unroute(task);
        await page.unroute(day);
        await fixture.act(saturday, ids.bake, { type: "stopTimer", timerId: timer.id, timerVersion: 2 });
      });

      check("a confirmed timer survives leaving the agenda and a failed read, and only its starter rings", async () => {
        const title = "Bake at 425°F";
        const day = `**/api/cooking-days/${saturday}`;
        const task = `${day}/tasks/**`;
        const other = await browser.newPage({ ...options, timezoneId: "America/New_York" });
        const header = (target: Playwright.Page) => target.locator(".timer-toggle");
        let release = () => {};
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let writes = 0;
        let failures = 0;
        try {
          await open(page, saturday);
          await page.route(task, async (route) => {
            writes++;
            await gate;
            await route.continue();
          });
          await page.route(day, async (route) => {
            await route.abort();
            failures++;
          });
          const started = page.waitForResponse(task);
          await row(title).locator(".agenda-timer").click();
          await expect(tray).toContainText(title);
          await agenda.getByRole("button", { name: "Meal plan" }).click();
          await expect(agenda).toHaveCount(0);
          await expect(header(page)).toContainText(title);
          const before = failures;
          release();
          assert.equal((await started).status(), 200);
          await expect.poll(() => failures).toBeGreaterThan(before);
          const timer = (await fixture.day(saturday))?.tasks.flatMap((t) => t.id === ids.bake && t.kind === "step" && t.timer ? [t.timer] : [])[0];
          assert(timer);
          await open(other, saturday);
          // Enable sound on both devices so a silent observer actually tests ownership.
          await header(other).click();
          await other.getByRole("button", { name: "Collapse timers" }).click();
          await expect(header(other)).toContainText("Next timer due");
          // A fast load can still show 15:00. Observe a tick before advancing to the deadline.
          await expect(header(page)).toContainText(/Bake at 425°F00:14:\d\d/);
          await shot("confirmed");
          const observer = await expire(other, timer.endsAt);
          const starter = await expire(page, timer.endsAt);
          await expect(header(other)).toContainText("1 timer finished");
          await shot("finished");
          // A later poll must pick up an extension from another device without repeating the start.
          await fixture.act(saturday, ids.bake, { type: "extendTimer", timerId: timer.id, timerVersion: timer.version, minutes: 5 });
          await page.unroute(day);
          await nextPoll();
          await expect.poll(async () => ({
            writes, starter: await starter.jsonValue(), observer: await observer.jsonValue(),
            recovered: await header(page).textContent(),
          }), { timeout: 11000 }).toEqual({
            writes: 1, starter: [523.25, 659.25], observer: [], recovered: expect.stringContaining("00:05:00"),
          });
          await shot("recovered");
          await fixture.act(saturday, ids.bake, { type: "stopTimer", timerId: timer.id, timerVersion: timer.version + 1 });
        } finally {
          release();
          await other.close();
          await page.unroute(task);
          await page.unroute(day);
          await page.reload({ waitUntil: "networkidle" });
        }
      });

      check("timers start in one tap, run together, extend without moving the schedule, restore and cancel", async () => {
        await open(page, saturday);
        await row("Bake at 425°F").locator(".agenda-timer").click();
        await expect(tray).toContainText("Bake at 425°F");
        // Starting a timer does not check the step off.
        await expect(progress()).toContainText("16 of 37 done");
        await expect(row("Bake at 425°F")).not.toHaveClass(/done/);
        await row("Bake at 425°F").getByRole("button", { name: "Complete Bake at 425°F" }).click();
        await expect(progress()).toContainText("17 of 37 done");
        await expect(tray).toContainText("Bake at 425°F");
        await row("Lower the oven to 350°F").locator(".agenda-timer").click();
        await expect(tray.locator("> span")).toHaveCount(2);
        // Earliest deadline first.
        assert.deepEqual((await tray.locator(".agenda-tray-name span").allInnerTexts()), ["Lower the oven to 350°F", "Bake at 425°F"]);
        const was = await left("Bake at 425°F");
        assert(was > 14 * 60 && was <= 15 * 60, `A 15 minute timer, got ${was}s`);
        await tray.getByRole("button", { name: "Add 1 minute to Bake at 425°F" }).click();
        await expect.poll(() => left("Bake at 425°F")).toBeGreaterThan(15 * 60 + 30);
        assert.equal(await timeOf("Lower the oven to 350°F"), "12:10 PM", "An extension never moves the schedule");
        await expect.poll(async () => (await fixture.day(saturday))?.tasks.find((task) => task.id === ids.bake && task.kind === "step" && task.timer?.version === 2)?.id).toBe(ids.bake);
        await shot("timers");
        // Running timers can make the page's bar taller; Done still sits below it however far the list scrolls.
        await agenda.getByRole("button", { name: "Edit", exact: true }).click();
        await page.evaluate(() => window.scrollTo(0, 900));
        const done = await agenda.getByRole("button", { name: "Done" }).boundingBox();
        const bar = await page.locator(".topbar").boundingBox();
        assert(done && bar && done.y >= bar.y + bar.height, "Done is not covered by the page's bar");
        await agenda.getByRole("button", { name: "Done" }).click();
        // Timers keep running while reading other steps and meals, and after a reload.
        await agenda.getByRole("button", { name: /^Dinner/ }).click();
        await expect(tray.locator("> span")).toHaveCount(2);
        await saved();
        await page.reload({ waitUntil: "networkidle" });
        await expect(tray.locator("> span")).toHaveCount(2);
        await expect.poll(() => left("Bake at 425°F")).toBeGreaterThan(15 * 60);
        // Away from the agenda the header's timer panel lists the same countdowns.
        await agenda.getByRole("button", { name: "Meal plan" }).click();
        await expect(agenda).toHaveCount(0);
        const header = page.locator(".kitchen-timers");
        await expect(header.locator(".timer-toggle")).toContainText("Lower the oven to 350°F");
        await header.locator(".timer-toggle").click();
        await expect(header.locator(".timer-panel.is-open .timer-card")).toHaveCount(2);
        await expect(header.locator(".timer-card").nth(1)).toContainText("Bake at 425°F");
        // The panel slides in; the capture waits until it has arrived.
        await expect.poll(async () => (await header.locator(".timer-panel.is-open").boundingBox())?.x).toBe(0);
        await shot("header-timers");
        // The header's own controls act on the shared timer, not on a copy in this browser.
        await header.getByRole("button", { name: "Cancel Lower the oven to 350°F" }).click();
        await expect(header.locator(".timer-card")).toHaveCount(1);
        await expect.poll(async () => (await fixture.day(saturday))?.tasks.some((task) => task.id === ids.lowerOven && task.kind === "step" && task.timer !== null)).toBe(false);
        await fixture.act(saturday, ids.lowerOven, { type: "startTimer", minutes: 10 });
        await open(page, saturday);
        await tray.getByRole("button", { name: "Cancel Lower the oven to 350°F timer" }).click();
        await expect(tray.locator("> span")).toHaveCount(1);
        await expect(row("Lower the oven to 350°F").locator(".agenda-timer")).toBeVisible();
        await tray.getByRole("button", { name: "Cancel Bake at 425°F timer" }).click();
        await expect(tray).toHaveCount(0);
        await expect.poll(async () => (await fixture.day(saturday))?.tasks.some((task) => task.kind === "step" && task.timer)).toBe(false);
      });

      check("the header follows timers on two dates and drops one that another device stopped", async () => {
        const stop = async (date: string, id: string) => {
          const timer = await timerOn(date, id);
          assert(timer, `A timer on ${id}`);
          await fixture.act(date, id, { type: "stopTimer", timerId: timer.id, timerVersion: timer.version });
        };
        await fixture.act(saturday, ids.lowerOven, { type: "startTimer", minutes: 10 });
        await open(page, saturday);
        await expect(tray).toContainText("Lower the oven to 350°F");
        await open(page, sunday);
        await row("Cover and cook on low").locator(".agenda-timer").click();
        await expect(tray).toContainText("Cover and cook on low");
        await expect.poll(() => timerOn(sunday, ids.cover)).toBeTruthy();
        await saved();
        await agenda.getByRole("button", { name: "Meal plan" }).click();
        await expect(agenda).toHaveCount(0);
        const header = page.locator(".kitchen-timers");
        if (!(await header.locator(".timer-panel.is-open").count())) await header.locator(".timer-toggle").click();
        const cards = header.locator(".timer-panel.is-open .timer-card");
        await expect(cards).toHaveCount(2);
        // Someone ends Sunday's countdown elsewhere while this device still follows Saturday's.
        await stop(sunday, ids.cover);
        await expect(cards).toHaveCount(1, { timeout: 15000 });
        await expect(cards).toContainText("Lower the oven to 350°F");
        await stop(saturday, ids.lowerOven);
        await expect(header.locator(".timer-card")).toHaveCount(0, { timeout: 15000 });
      });

      check("Shopping restores both timer dates independently and keeps the remaining starter's chime", async () => {
        const first = "Bake at 425°F";
        const second = "Cover and cook on low";
        await open(page, saturday);
        await agenda.getByRole("button", { name: /Show \d+ earlier steps/ }).click();
        await row(first).locator(".agenda-timer").click();
        await expect(tray).toContainText(first);
        await saved();
        await page.goto(link(sunday));
        await row(second).locator(".agenda-timer").click();
        await expect(tray).toContainText(second);
        await saved();
        await page.goto(`${root}/?device=${device}#/shopping`);
        await expect(agenda).toHaveCount(0);
        const cards = page.locator(".timer-card h3");
        await expect(cards).toHaveText([second, first]);
        const a = await timerOn(saturday, ids.bake);
        const b = await timerOn(sunday, ids.cover);
        assert(a && b && a.status === "running" && b.status === "running");
        await page.reload({ waitUntil: "networkidle" });
        await expect(cards).toHaveText([second, first]);
        const restored = await cards.allTextContents();
        console.log("  API running: 2; Shopping reload:", restored);
        for (const [blocked, visible] of [[saturday, second], [sunday, first]]) {
          const path = `**/api/cooking-days/${blocked}`;
          let failed = 0;
          await page.route(path, async (route) => { failed++; await route.abort(); });
          await page.reload({ waitUntil: "networkidle" });
          await expect(cards).toHaveText([visible]);
          const during = await cards.allTextContents();
          await page.unroute(path);
          console.log(`  ${blocked} unavailable (${failed} failed reads):`, during);
          assert(failed > 0);
          assert.deepEqual(during, [visible]);
          await nextPoll();
          await expect(cards).toHaveText([second, first], { timeout: 15000 });
        }
        assert.deepEqual(restored, [second, first]);
        await page.locator(".timer-toggle").click();
        await expect(page.locator(".timer-toggle")).toContainText("Next timer due");
        await expect.poll(async () => (await page.locator(".timer-panel.is-open").boundingBox())?.x).toBe(0);
        await shot("two-dates");
        await page.getByRole("button", { name: `Cancel ${first}` }).click();
        await saved();
        assert.equal(await timerOn(saturday, ids.bake), undefined);
        assert.deepEqual(await timerOn(sunday, ids.cover), b);
        await page.reload({ waitUntil: "networkidle" });
        await expect(cards).toHaveText([second]);
        await page.locator(".timer-toggle").click();
        await expect(page.locator(".timer-toggle")).toContainText("Next timer due");
        const tones = await expire(page, b.endsAt);
        await expect.poll(() => tones.jsonValue()).toEqual([523.25, 659.25]);
        console.log("  after stop and reload:", await cards.allTextContents(), "tones:", await tones.jsonValue());
        await fixture.act(sunday, ids.cover, { type: "stopTimer", timerId: b.id, timerVersion: b.version });
        await page.reload({ waitUntil: "networkidle" });
        await expect(cards).toHaveCount(0);
      });

      check("legacy single-day storage restores a starter on Shopping", async () => {
        await fixture.act(saturday, ids.bake, { type: "startTimer", minutes: 15 });
        const timer = await timerOn(saturday, ids.bake);
        assert(timer);
        await page.goto(`${root}/?device=${device}#/shopping`, { waitUntil: "networkidle" });
        await page.evaluate((stored) => localStorage.setItem("hearth-cooking-day-v1", JSON.stringify(stored)), { date: saturday, own: [timer.id] });
        await page.reload({ waitUntil: "networkidle" });
        await expect(page.locator(".timer-card h3")).toHaveText(["Bake at 425°F"]);
        await page.locator(".timer-toggle").click();
        await expect(page.locator(".timer-toggle")).toContainText("Next timer due");
        const tones = await expire(page, timer.endsAt);
        await expect.poll(() => tones.jsonValue()).toEqual([523.25, 659.25]);
        await fixture.act(saturday, ids.bake, { type: "stopTimer", timerId: timer.id, timerVersion: timer.version });
        await page.reload({ waitUntil: "networkidle" });
      });

      check("unfinished prep comes forward once when its step is next, and meal tabs focus one meal", async () => {
        for (const id of [ids.bake, ids.roll, ids.simmer, ids.lowerOven]) await fixture.act(saturday, id, { type: "complete" });
        await open(page, saturday);
        const total = Number((await progress().innerText()).match(/(\d+) of 37/)?.[1]);
        const forward = agenda.locator(".agenda-row.forward");
        await expect(forward).toHaveCount(1);
        await expect(forward).toContainText("Cut the tortilla strips");
        await expect(forward).toContainText("Prep first");
        await expect(agenda.locator(".agenda-row.now")).toContainText("Fry the tortilla strips");
        await shot("prep-forward");
        await forward.getByRole("button", { name: "Complete Cut the tortilla strips" }).click();
        await expect(forward).toHaveCount(0);
        // The same task, counted once.
        await expect(progress()).toContainText(`${total + 1} of 37 done`);
        assert.equal((await fixture.day(saturday))?.tasks.filter((task) => task.title === "Cut the tortilla strips").length, 1);
        await agenda.getByRole("button", { name: /^Dinner · 6:30 PM/ }).click();
        const dishes = new Set(await agenda.locator(".agenda-sheet:not(.agenda-prep) .agenda-task small").allInnerTexts());
        assert.deepEqual([...dishes], ["Leek and Mushroom Cottage Pie"]);
        await expect(agenda.locator(".agenda-serve")).toContainText("6:30 PM · Serve dinner");
        await agenda.getByRole("button", { name: /^Lunch · 12:30 PM/ }).click();
        await agenda.getByRole("button", { name: /Show \d+ earlier steps/ }).click();
        await expect(row("Soften the aromatics")).toHaveClass(/done/);
        await row("Soften the aromatics").getByRole("button", { name: "Undo Soften the aromatics" }).click();
        await expect(progress()).toContainText(`${total} of 37 done`);
        await agenda.getByRole("button", { name: /Next: Dinner/ }).click();
        await expect(agenda.getByRole("button", { name: /^Dinner/ })).toHaveAttribute("aria-pressed", "true");
      });

      check("moving Sunday dinner 15 minutes keeps done work, a running timer and Saturday", async () => {
        const saturdayBefore = await fixture.day(saturday);
        await open(page, sunday);
        await expect(progress()).toContainText("0 of 9 done");
        const edit = agenda.getByRole("button", { name: "Edit serve time" });
        await edit.click();
        await dialog().getByRole("button", { name: "15 minutes later" }).click();
        await expect(dialog().locator(".agenda-adjust b")).toHaveText("6:45 PM");
        await shot("serve-time");
        await dialog().getByRole("button", { name: "Cancel" }).click();
        assert.equal(await timeOf("Bring the rice to a boil"), "6:00 PM", "Cancel discards the change");
        await edit.click();
        await dialog().getByRole("button", { name: "15 minutes later" }).click();
        await dialog().getByRole("button", { name: "Update agenda" }).click();
        await expect(dialog()).toHaveCount(0);
        await expect(agenda.getByRole("button", { name: /^Dinner · 6:45 PM/ })).toBeVisible();
        assert.deepEqual(await Promise.all(["Bring the rice to a boil", "Add peas and salmon", "Check the fish and rice"].map(timeOf)), ["6:15 PM", "6:30 PM", "6:38 PM"]);
        await shot("sunday", true);
        // Again with the rice done and its covered cook counting down.
        await row("Bring the rice to a boil").getByRole("button", { name: "Complete Bring the rice to a boil" }).click();
        await row("Cover and cook on low").locator(".agenda-timer").click();
        await expect(tray).toContainText("Cover and cook on low");
        const deadline = async () => (await fixture.day(sunday))?.tasks.flatMap((task) => (task.kind === "step" && task.timer ? [task.timer.endsAt] : []))[0];
        await expect.poll(deadline).toBeGreaterThan(0);
        const endsAt = await deadline();
        await agenda.getByRole("button", { name: "Edit serve time" }).click();
        await dialog().getByRole("button", { name: "15 minutes later" }).click();
        await dialog().getByRole("button", { name: "Update agenda" }).click();
        await expect(dialog()).toHaveCount(0);
        await expect(agenda.getByRole("button", { name: /^Dinner · 7:00 PM/ })).toBeVisible();
        await agenda.getByRole("button", { name: /Show 1 earlier step/ }).click();
        assert.equal(await timeOf("Bring the rice to a boil"), "6:15 PM", "A finished step keeps its time");
        assert.equal(await timeOf("Cover and cook on low"), "6:20 PM", "A step with a running timer keeps its time");
        assert.equal(await timeOf("Add peas and salmon"), "6:45 PM");
        assert.equal(await deadline(), endsAt, "The running deadline is untouched");
        await expect(row("Bring the rice to a boil")).toHaveClass(/done/);
        assert.equal((await fixture.day(saturday))?.revision, saturdayBefore?.revision, "Saturday is untouched");
        await tray.getByRole("button", { name: "Cancel Cover and cook on low timer" }).click();
        await expect(tray).toHaveCount(0);
      });

      check("a failed check rolls back, a failed or stale serve-time save explains itself", async () => {
        await open(page, sunday);
        const done = (await progress().innerText()).match(/\d+ of \d+ done/)?.[0] ?? "";
        const day = `**/api/cooking-days/${sunday}`;
        const tasks = `${day}/tasks/**`;
        let resume = () => {};
        const gate = new Promise<void>((resolve) => { resume = resolve; });
        await page.route(day, async (route) => { await gate; await route.continue(); });
        await page.route(tasks, (route) => route.abort());
        await row("Mix the cucumber yogurt").getByRole("button", { name: "Complete Mix the cucumber yogurt" }).click();
        // A lost request stays uncertain until the next read shows that nothing was saved.
        await expect(agenda.getByRole("alert")).toContainText(/couldn’t be confirmed/i, { timeout: 30000 });
        await expect(row("Mix the cucumber yogurt")).toHaveClass(/done/);
        resume();
        await expect(row("Mix the cucumber yogurt")).not.toHaveClass(/done/);
        await expect(progress()).toContainText(done);
        await shot("failed-check");
        await page.unroute(day);
        await page.unroute(tasks);
        await agenda.getByRole("alert").getByRole("button", { name: "Dismiss" }).click();
        await expect(agenda.getByRole("alert")).toHaveCount(0);
        const moves = `**/api/cooking-days/${sunday}/adjustments`;
        await page.route(moves, (route) => route.abort());
        await agenda.getByRole("button", { name: "Edit serve time" }).click();
        await dialog().getByRole("button", { name: "15 minutes earlier" }).click();
        await dialog().getByRole("button", { name: "Update agenda" }).click();
        await expect(dialog().getByRole("alert")).toContainText(/may or may not have been saved/);
        await page.unroute(moves);
        // Another cook moves dinner while this dialog is open: the stale save is refused, not applied.
        const current = await fixture.day(sunday);
        assert(current);
        await fixture.call(`cooking-days/${sunday}/adjustments`, "POST", { requestId: crypto.randomUUID(), expectedRevision: current.revision, adjustments: [{ kind: "serve", groupId: "dinner", serveAt: current.groups[0].serveAt + 30 }] });
        // The page behind the dialog picks the move up, so the save would carry the newest revision; the
        // time was still chosen against the schedule the dialog opened on, so it is refused all the same.
        await expect(agenda).toContainText(`Dinner · ${clock(current.groups[0].serveAt + 30)}`, { timeout: 20000 });
        await dialog().getByRole("button", { name: "15 minutes earlier" }).click();
        await dialog().getByRole("button", { name: "Update agenda" }).click();
        await expect(dialog().getByRole("alert")).toContainText("times changed while this was open");
        await saved();
        assert.equal((await fixture.day(sunday))?.groups[0].serveAt, current.groups[0].serveAt + 30, "The newer serving time stands");
        await shot("stale-serve-time");
        await dialog().getByRole("button", { name: "Cancel" }).click();
      });

      check("an impossible serving time explains the constraint", async () => {
        const current = await fixture.day(sunday);
        assert(current);
        // The rice is done and dinner needs the steps after it: serving before they fit is refused.
        const response = await fetch(`${root}/api/cooking-days/${sunday}/adjustments`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ requestId: crypto.randomUUID(), expectedRevision: current.revision, adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 10 }] }) });
        const text = await response.text();
        assert(response.status >= 400 && response.status < 500, `Refused, got ${response.status}: ${text}`);
        assert.match(text, /minute|before|earliest|midnight|fit/i, text);
        assert.equal((await fixture.day(sunday))?.revision, current.revision);
        console.log(`  refusal: ${JSON.parse(text).error}`);
      });

      check("a day without an agenda offers setup, an edited meal is flagged, and an empty day offers Add a meal", async () => {
        const date = addDays(sunday, 1);
        const recipeId = fixture.recipeId("gougeres");
        const mealId = `${fixture.mealId("setup")}`;
        await fixture.call("meals", "PUT", { id: mealId, recipeId, date, slot: "Dinner", scale: 2, note: "", expectedRevision: null });
        await fixture.call("meals", "PUT", { id: fixture.mealId("note"), recipeId: null, date, slot: "Lunch", scale: 1, note: "Leftover soup", expectedRevision: null });
        await page.goto(`${root}/?device=${device}#/plan?week=${saturday}&view=cook&date=${date}`, { waitUntil: "networkidle" });
        await saved();
        await page.reload({ waitUntil: "networkidle" });
        await expect(agenda).toContainText("Set up this day");
        await expect(agenda.getByRole("group", { name: "Dinner serving time" })).toContainText("6:30 PM");
        await expect(agenda.locator(".agenda-dish")).toHaveCount(2);
        await expect(agenda).toContainText("Note only · no steps");
        await agenda.getByRole("group", { name: "Dinner serving time" }).getByRole("button", { name: "15 minutes later" }).click();
        await shot("setup");
        await agenda.getByRole("button", { name: "Start cooking agenda" }).click();
        await expect(agenda.getByRole("button", { name: /^Dinner · 6:45 PM/ })).toBeVisible();
        // Recipe steps become an untimed checklist for review; a note-only meal invents none.
        await agenda.getByRole("button", { name: /^Dinner/ }).click();
        await expect(agenda.locator(".agenda-sheet:not(.agenda-prep) .agenda-row")).toHaveCount(4);
        await expect(agenda.locator(".agenda-time").first()).toContainText("Untimed");
        await agenda.getByRole("button", { name: /^Lunch/ }).click();
        await expect(agenda).toContainText("No steps yet");
        await shot("checklist");
        // Editing the planned meal afterwards never changes the saved steps; it is flagged for review.
        const meal = (await fixture.household()).meals.find((entry) => entry.id === mealId);
        await fixture.call("meals", "PUT", { id: mealId, recipeId, date, slot: "Dinner", scale: 3, note: "", expectedRevision: meal?.revision ?? null });
        await saved();
        await page.reload({ waitUntil: "networkidle" });
        await expect(agenda.locator(".agenda-notice")).toContainText("was edited in the meal plan");
        await shot("reconcile");
        await agenda.getByRole("button", { name: "Update agenda" }).click();
        await expect(agenda.locator(".agenda-notice")).toHaveCount(0);
        const empty = "2031-02-0" + (1 + seeded.length);
        await page.goto(`${root}/?device=${device}#/plan?week=${empty}&view=cook&date=${empty}`, { waitUntil: "networkidle" });
        await expect(agenda).toContainText("Nothing is planned for this day");
        assert(!agentWords.test(await page.locator("body").innerText()), "No agent UI in Hearth");
        // The existing add-meal flow, opened for this date over the plan.
        await agenda.getByRole("button", { name: "Add a meal" }).click();
        await expect(dialog()).toBeVisible();
      });

      const checklistMeals = new Set<string>();
      const planChecklist = async (date: string, id: string, title: string, count: number, instructions: string[]) => {
        const recipeId = fixture.recipeId("gougeres");
        const recipe = {
          id: recipeId, title, description: "", minutes: 10, servings: 2, category: "", photo: "", source: "",
          ingredients: Array.from({ length: count }, (_, i) => ({ name: `herb ${i + 1}`, quantity: 1.5, unit: "tsp" })),
          instructions,
        };
        await fixture.call("meals", "PUT", { id, recipeId, recipe, date, slot: "Dinner", scale: 2, note: "", expectedRevision: null });
        checklistMeals.add(id);
      };

      check("private checklists keep 40/41 ingredients, 4000/4001 characters and long IDs at setup and update", async () => {
        const date = addDays(sunday, 3);
        const prefix = fixture.mealId("private").padEnd(98, "x");
        const sizes = [[40, 4000], [41, 4001]];
        for (const stage of ["setup", "update"]) {
          for (const [count, length] of sizes) {
            const title = `${stage} soup ${count}`;
            const instruction = `${title}. `.padEnd(length - 11, "Stir gently. ") + "until done.";
            await planChecklist(date, `${prefix}${checklistMeals.size}x`, `Private ${title}`, count, [instruction, "Serve."]);
          }
          await open(page, date);
          await agenda.getByRole("button", { name: stage === "setup" ? "Start cooking agenda" : "Update agenda" }).click();
          await expect(progress()).toContainText(stage === "setup" ? "0 of 4 done" : "1 of 8 done");
          await open(page, date);
          for (const [count, length] of sizes) {
            const title = `${stage} soup ${count}`;
            await row(title).locator(".agenda-task").click();
            const detail = await dialog().locator(".agenda-step-detail").innerText();
            assert.equal(detail.length, length);
            assert(detail.endsWith("until done."));
            const lines = await dialog().locator(".agenda-quantities li").allInnerTexts();
            assert.equal(lines.length, count);
            assert.equal(lines.at(-1), `3 tsp herb ${count}`);
            await dialog().getByRole("button", { name: "Back to agenda" }).click();
          }
          if (stage === "setup") {
            await row("setup soup 40").getByRole("button", { name: "Complete setup soup 40" }).click();
            await saved();
          }
        }
        assert.deepEqual((await fixture.day(date))?.tasks.filter((task) => task.done).map((task) => task.title), ["setup soup 40"]);
      });

      check("an oversized checklist explains the limit before setup and update without writing", async () => {
        const date = addDays(sunday, 4);
        for (const title of ["Stock", "Soup", "Bread", "Salad"]) {
          const steps = Array.from({ length: title === "Salad" ? 1 : 100 }, (_, i) => `${title} step ${i + 1}.`);
          await planChecklist(date, fixture.mealId(title), title, 1, steps);
        }
        await open(page, date);
        const start = agenda.getByRole("button", { name: "Start cooking agenda" });
        const beforeSetup = wrote;
        await start.click();
        await expect(agenda.getByRole("alert")).toContainText("300 steps");
        assert.equal(wrote, beforeSetup);
        assert.equal(await fixture.day(date), null);
        await agenda.getByRole("checkbox", { name: "Salad" }).uncheck();
        await start.click();
        await expect(progress()).toContainText("0 of 300 done");
        const revision = (await fixture.day(date))?.revision;
        const beforeUpdate = wrote;
        await agenda.getByRole("button", { name: "Update agenda" }).click();
        await expect(agenda.getByRole("alert")).toContainText("300 steps");
        assert.equal(wrote, beforeUpdate);
        assert.equal((await fixture.day(date))?.revision, revision);
      });

      check("an untimed step is listed above the timed step that waits on it, and is up next", async () => {
        const date = addDays(sunday, 2);
        const mealId = fixture.mealId("mixed");
        await fixture.call("meals", "PUT", { id: mealId, recipeId: fixture.recipeId("gougeres"), date, slot: "Dinner", scale: 1, note: "", expectedRevision: null });
        const revision = (await fixture.household()).meals.find((entry) => entry.id === mealId)?.revision;
        const task = (id: string, title: string, minutes: number | null, after: string[]) => ({ kind: "step", id, mealId, title, detail: `${title}.`, steps: [1], quantities: [], minutes, after, attention: "hands-on" });
        // Nobody said how long the bake takes, so it has no clock time; plating still waits on it.
        await fixture.call(`cooking-days/${date}`, "PUT", { requestId: crypto.randomUUID(), expectedRevision: null, draft: {
          timeZone: "America/New_York", groups: [{ id: "dinner", label: "Dinner", serveAt: 1110 }],
          dishes: [{ mealId, revision, title: "Classic Gougères", groupId: "dinner" }],
          tasks: [task("pipe", "Pipe the dough", 10, []), task("bake", "Bake until puffed", null, ["pipe"]), task("plate", "Plate the gougères", 5, ["bake"])],
        } });
        await page.goto(`${root}/?device=${device}#/plan?week=${saturday}&view=cook&date=${date}`, { waitUntil: "networkidle" });
        await saved();
        await page.reload({ waitUntil: "networkidle" });
        const titles = agenda.locator(".agenda-sheet:not(.agenda-prep) .agenda-row .agenda-task b");
        await expect(titles).toHaveText(["Pipe the dough", "Bake until puffed", "Plate the gougères"]);
        await row("Pipe the dough").getByRole("button", { name: "Complete Pipe the dough" }).click();
        await expect(row("Bake until puffed")).toHaveClass(/now/);
        await expect(row("Bake until puffed").locator(".agenda-time")).toContainText("Untimed");
        await expect(row("Plate the gougères")).not.toHaveClass(/now/);
        await agenda.getByRole("button", { name: /earlier step/ }).click();
        await shot("mixed-order");
      });

      // Editing has a day of its own: soup and bread for one dinner, timed by hand so every expected time is plain.
      const editDate = () => addDays(sunday, 5);
      const seedEditing = async () => {
        const date = editDate();
        let current = await fixture.day(date);
        // Tasks keep their progress by ID, so an earlier check's ticks are cleared.
        for (const task of current?.tasks ?? []) if (task.done) await fixture.act(date, task.id, { type: "uncheck" });
        current = await fixture.day(date);
        const dishes: { mealId: string; title: string; revision: string | undefined; groupId: string }[] = [];
        for (const [key, title] of [["edit-soup", "Corn Soup"], ["edit-bread", "Skillet Bread"]]) {
          const id = fixture.mealId(key);
          if (!current) await planChecklist(date, id, title, 1, ["Cook."]);
          dishes.push({ mealId: id, title, revision: (await fixture.household()).meals.find((meal) => meal.id === id)?.revision, groupId: "dinner" });
        }
        const step = (id: string, dish: number, title: string, minutes: number, after: string[], extra = {}) => ({ kind: "step", id, mealId: dishes[dish].mealId, title, detail: `${title}.`, steps: [1], quantities: [], minutes, after, attention: "hands-on", ...extra });
        await fixture.call(`cooking-days/${date}`, "PUT", { requestId: crypto.randomUUID(), expectedRevision: current?.revision ?? null, draft: {
          timeZone: "America/New_York", groups: [{ id: "dinner", label: "Dinner", serveAt: 1110 }], dishes,
          tasks: [step("chop", 0, "Chop the corn", 10, []), step("simmer", 0, "Simmer the soup", 30, ["chop"], { timerMinutes: 25 }), step("season", 0, "Season the soup", 5, ["simmer"]),
            step("mix", 1, "Mix the batter", 10, []), step("bake", 1, "Bake the bread", 20, ["mix"], { ovenF: 425 })],
        } });
        await open(page, date);
        await agenda.getByRole("button", { name: "Edit", exact: true }).click();
        await expect(agenda.getByRole("heading", { name: "Edit agenda" })).toHaveCount(profile === "iphone" ? 0 : 1);
        return date;
      };
      const editLines = async () => (await agenda.locator("hearth-reorder [data-reorder-row]").evaluateAll((rows) => rows.map((element) => [element.querySelector(".agenda-time")?.textContent, element.querySelector("b")?.textContent].filter(Boolean).join(" "))));
      const field = (name: string) => dialog().getByLabel(name, { exact: true });
      const openStep = (title: string) => agenda.getByRole("button", { name: `Edit ${title}`, exact: true }).click();
      const drag = async (title: string, onto: string) => {
        const grip = agenda.getByRole("button", { name: `Drag ${title}` });
        await grip.scrollIntoViewIfNeeded();
        const from = await grip.boundingBox();
        const to = await agenda.locator("hearth-reorder [data-reorder-row]", { hasText: onto }).boundingBox();
        assert(from && to);
        const x = from.x + from.width / 2;
        const y = to.y + to.height / 2 + (to.y > from.y ? 6 : -6);
        await page.mouse.move(x, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(x, y, { steps: 12 });
        await page.waitForTimeout(80);
        await page.mouse.up();
      };

      check("editing a step changes every field, makes room for a longer one and keeps checks and timers", async () => {
        const date = await seedEditing();
        assert.deepEqual(await editLines(), ["5:45 PM Chop the corn", "5:55 PM Simmer the soup", "6:00 PM Mix the batter", "6:10 PM Bake the bread", "6:25 PM Season the soup", "6:30 PM · Serve dinner"]);
        for (const target of [agenda.getByRole("button", { name: "Done" }), agenda.locator(".agenda-row.editing .agenda-task").first(), agenda.locator(".agenda-grip").first(), agenda.getByRole("button", { name: "Add a step" })]) {
          const box = await target.boundingBox();
          assert(box && box.width >= 44 && box.height >= 44, "Editing targets are at least 44 px");
        }
        await fixture.act(date, "mix", { type: "complete" });
        await fixture.act(date, "bake", { type: "startTimer", minutes: 20 });
        await expect(tray).toContainText("Bake the bread", { timeout: 15000 });
        const timer = await timerOn(date, "bake");
        await shot("edit-mode");
        await openStep("Simmer the soup");
        await expect(field("Starts")).toHaveValue("17:55");
        await field("Name").fill("Simmer until sweet");
        await field("Details").fill("Keep it at a low bubble.");
        await field("Takes").fill("40");
        await field("Timer").fill("35");
        await expect(dialog().locator(".agenda-outcome")).toHaveText("5:45 PM to 6:25 PM. One other step starts sooner to make room.");
        await dialog().getByText("More", { exact: true }).click();
        await field("Amounts, one per line").fill("2 cups corn\n\n 1 tsp salt ");
        await field("Oven").fill("200");
        await field("Attention").selectOption("Hands-off");
        await shot("edit-step");
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog()).toHaveCount(0);
        await expect(agenda.getByRole("button", { name: "Edit Simmer until sweet" })).toBeFocused();
        const day = await fixture.day(date);
        const simmer = day?.tasks.find((task) => task.id === "simmer");
        assert(simmer?.kind === "step");
        const { title, detail, minutes, timerMinutes, quantities, ovenF, attention, startAt, after } = simmer;
        assert.deepEqual({ title, detail, minutes, timerMinutes, quantities, ovenF, attention, startAt, after }, { title: "Simmer until sweet", detail: "Keep it at a low bubble.", minutes: 40, timerMinutes: 35, quantities: ["2 cups corn", "1 tsp salt"], ovenF: 200, attention: "passive", startAt: 1065, after: ["chop"] });
        assert.deepEqual(day?.tasks.flatMap((task) => (task.kind === "step" ? [[task.id, task.startAt, task.done]] : [])), [["chop", 1055, false], ["simmer", 1065, false], ["season", 1105, false], ["mix", 1080, true], ["bake", 1090, false]]);
        assert.deepEqual(await timerOn(date, "bake"), timer, "The running countdown is untouched");
        // A start the cook picks is kept or refused with the reason, never quietly moved.
        await openStep("Simmer until sweet");
        await field("Starts").fill("18:10");
        await expect(dialog().locator(".agenda-outcome.problem")).toContainText("can start no later than 5:45 PM");
        await shot("edit-too-late");
        const revision = (await fixture.day(date))?.revision;
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog().getByRole("alert")).toContainText("can start no later than 5:45 PM");
        assert.equal((await fixture.day(date))?.revision, revision, "Nothing was saved");
        await field("Starts").fill("17:30");
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog()).toHaveCount(0);
        assert.deepEqual((await editLines()).slice(0, 2), ["5:20 PM Chop the corn", "5:30 PM Simmer until sweet"]);
        // Done returns to cooking with the change in place; the open step offers the same sheet.
        await agenda.getByRole("button", { name: "Done" }).click();
        await row("Simmer until sweet").locator(".agenda-task").click();
        await expect(dialog()).toContainText("Keep it at a low bubble.");
        await dialog().getByRole("button", { name: "Edit" }).click();
        await expect(field("Name")).toHaveValue("Simmer until sweet");
        await page.keyboard.press("Escape");
        await expect(dialog()).toHaveCount(0);
        assert(timer);
        await fixture.act(date, "bake", { type: "stopTimer", timerId: timer.id, timerVersion: timer.version });
      });

      check("steps and prep are added, turned into each other, moved between dishes and removed", async () => {
        const date = await seedEditing();
        const task = async (name: string) => (await fixture.day(date))?.tasks.find((item) => item.title === name);
        await agenda.getByRole("button", { name: "Add a step" }).click();
        await dialog().getByRole("button", { name: "Add", exact: true }).click();
        await expect(dialog()).toContainText("Give it a name.");
        await field("Name").fill("Warm the bowls");
        await field("Takes").fill("soon");
        await dialog().getByRole("button", { name: "Add", exact: true }).click();
        await expect(dialog()).toContainText("Enter 0 to 720 minutes.");
        await field("Takes").fill("5");
        await shot("add-step");
        await dialog().getByRole("button", { name: "Add", exact: true }).click();
        await expect(dialog()).toHaveCount(0);
        // It goes at the end of its dish, and the dish starts sooner to make room.
        assert.deepEqual((await editLines()).filter((line) => /corn|soup|bowls/.test(line)), ["5:40 PM Chop the corn", "5:50 PM Simmer the soup", "6:20 PM Season the soup", "6:25 PM Warm the bowls"]);
        await agenda.getByRole("button", { name: "Add prep" }).click();
        await field("Name").fill("Shuck the corn");
        await field("When").selectOption("Prep, up to 2 days ahead");
        await field("Needed for").selectOption("Chop the corn");
        await dialog().getByRole("button", { name: "Add", exact: true }).click();
        await expect(agenda.locator(".agenda-prep")).toContainText("Shuck the corn");
        const prep = await task("Shuck the corn");
        assert(prep?.kind === "prep" && prep.daysAhead === 2 && prep.neededBy === "chop");
        // A step made into prep leaves the clock, and what waited on it closes up.
        await openStep("Chop the corn");
        await field("When").selectOption("Prep, that morning");
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog()).toHaveCount(0);
        const chop = await task("Chop the corn");
        const simmer = await task("Simmer the soup");
        assert(chop?.kind === "prep" && simmer?.kind === "step");
        assert.deepEqual([chop.id, simmer.after, (await task("Shuck the corn"))?.kind], ["chop", [], "prep"]);
        await openStep("Warm the bowls");
        await field("Dish").selectOption("Skillet Bread");
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog()).toHaveCount(0);
        assert.equal((await task("Warm the bowls"))?.mealId, fixture.mealId("edit-bread"));
        await openStep("Season the soup");
        await dialog().getByRole("button", { name: "Remove" }).click();
        await expect(dialog().getByRole("alert")).toContainText("Remove “Season the soup” from the agenda?");
        await shot("remove-step");
        await dialog().getByRole("button", { name: "Keep it" }).click();
        await dialog().getByRole("button", { name: "Remove" }).click();
        await dialog().getByRole("button", { name: "Remove", exact: true }).click();
        await expect(dialog()).toHaveCount(0);
        assert.equal(await task("Season the soup"), undefined);
        await expect(agenda).not.toContainText("Season the soup");
      });

      check("dragging a step reorders it where it is dropped, across dishes, or says why it cannot", async () => {
        const date = await seedEditing();
        // Bread's batter goes ahead of all the soup work, and takes a time that keeps it there.
        await drag("Mix the batter", "Chop the corn");
        await expect.poll(editLines).toEqual(["5:45 PM Mix the batter", "5:45 PM Chop the corn", "5:55 PM Simmer the soup", "6:10 PM Bake the bread", "6:25 PM Season the soup", "6:30 PM · Serve dinner"]);
        await saved();
        await page.reload({ waitUntil: "networkidle" });
        await expect(agenda.locator(".agenda-task b").first()).toHaveText("Mix the batter");
        await agenda.getByRole("button", { name: "Edit", exact: true }).click();
        const revision = (await fixture.day(date))?.revision;
        await drag("Simmer the soup", "Serve dinner");
        await expect(agenda.getByRole("alert")).toContainText("“Simmer the soup” can’t go there");
        assert.equal((await editLines())[2], "5:55 PM Simmer the soup", "A refused drop goes back");
        assert.equal((await fixture.day(date))?.revision, revision);
        await agenda.getByRole("alert").getByRole("button", { name: "Dismiss" }).click();
        // The common case: two recipes' own steps, with no times at all.
        const untimed = addDays(sunday, 6);
        for (const [key, title] of [["plain-a", "Beans"], ["plain-b", "Rice"]]) await planChecklist(untimed, fixture.mealId(key), title, 1, [`${title} one.`, `${title} two.`, `${title} three.`]);
        await open(page, untimed);
        await agenda.getByRole("button", { name: "Start cooking agenda" }).click();
        await agenda.getByRole("button", { name: "Edit", exact: true }).click();
        const order = async () => (await editLines()).map((line) => line.replace("Untimed ", ""));
        assert.deepEqual(await order(), ["Beans one", "Rice one", "Beans two", "Rice two", "Beans three", "Rice three", "6:30 PM · Serve dinner"]);
        await drag("Rice three", "Beans one");
        await expect.poll(order).toEqual(["Rice three", "Beans one", "Rice one", "Beans two", "Rice two", "Beans three", "6:30 PM · Serve dinner"]);
        await saved();
        await drag("Beans one", "Rice two");
        await expect.poll(order).toEqual(["Rice three", "Rice one", "Beans two", "Rice two", "Beans one", "Beans three", "6:30 PM · Serve dinner"]);
        await saved();
        assert(stepsOf(await fixture.day(untimed) ?? { tasks: [] }).every((step) => step.startAt === null), "Untimed steps stay untimed");
        await agenda.getByRole("button", { name: "Done" }).click();
        await expect(agenda.locator(".agenda-row.now")).toContainText("Rice three");
        await shot("reordered");
      });

      check("a serving time is renamed and moved, and its dishes go to another time or off the agenda", async () => {
        const date = await seedEditing();
        await agenda.getByRole("button", { name: "Edit Dinner serving time" }).click();
        await field("Meal").fill("Supper");
        await field("Serve at").fill("18:50");
        await dialog().getByLabel("When to serve Skillet Bread").selectOption("At its own time");
        await shot("edit-serving");
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog()).toHaveCount(0);
        assert.deepEqual((await fixture.day(date))?.groups.map((group) => [group.label, group.serveAt]), [["Supper", 1130], ["Skillet Bread", 1130]]);
        assert.deepEqual((await editLines()).slice(0, 2), ["6:05 PM Chop the corn", "6:15 PM Simmer the soup"]);
        await agenda.getByRole("button", { name: "Edit Skillet Bread serving time" }).click();
        await field("Serve at").fill("19:30");
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog()).toHaveCount(0);
        assert.deepEqual((await editLines()).slice(-3), ["7:00 PM Mix the batter", "7:10 PM Bake the bread", "7:30 PM · Serve skillet bread"]);
        await agenda.getByRole("button", { name: "Edit Skillet Bread serving time" }).click();
        await dialog().getByLabel("When to serve Skillet Bread").selectOption("Off the agenda");
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog()).toHaveCount(0);
        assert.deepEqual((await fixture.day(date))?.dishes.map((dish) => dish.title), ["Corn Soup"]);
        await expect(agenda.locator(".agenda-notice")).toContainText("“Skillet Bread” is planned for this day but isn’t on the agenda");
        assert((await fixture.household()).meals.some((meal) => meal.id === fixture.mealId("edit-bread")), "The planned meal stays");
      });

      check("an edit survives another cook's check and a lost answer, and never overwrites their change", async () => {
        const date = await seedEditing();
        await openStep("Simmer the soup");
        await field("Name").fill("Simmer gently");
        // Closing with something typed asks first.
        await page.keyboard.press("Escape");
        await expect(dialog().getByRole("alert")).toContainText("Discard your changes?");
        await dialog().getByRole("button", { name: "Keep editing" }).click();
        await expect(field("Name")).toHaveValue("Simmer gently");
        await fixture.act(date, "chop", { type: "complete" });
        await expect(agenda.locator(".agenda-row.editing.done")).toContainText("Chop the corn", { timeout: 15000 });
        await expect(field("Name")).toHaveValue("Simmer gently");
        // The save lands but its answer and the reads after it are lost: the sheet keeps the draft until a read
        // shows the change is there, then closes by itself.
        const path = `**/api/cooking-days/${date}`;
        const sent: string[] = [];
        await page.route(path, async (route) => {
          if (route.request().method() !== "PUT") return route.abort();
          sent.push(route.request().postDataJSON().requestId);
          await route.fetch();
          await route.abort();
        });
        const before = (await fixture.day(date))?.sequence ?? 0;
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog().getByRole("alert")).toContainText("may or may not have been saved");
        await page.unroute(path);
        const after = await fixture.day(date);
        assert.equal(after?.sequence, before + 1);
        assert.deepEqual(after?.tasks.filter((task) => task.done).map((task) => task.id), ["chop"]);
        await expect(dialog()).toHaveCount(0, { timeout: 15000 });
        await expect(agenda.getByRole("button", { name: "Edit Simmer gently" })).toBeFocused();
        await expect(agenda.getByRole("alert")).toHaveCount(0);
        assert.equal(sent.length, 1);
        // Discarded before the reads return: the late confirmation leaves the next sheet and its draft alone.
        await page.route(path, async (route) => {
          if (route.request().method() === "PUT") await route.fetch();
          await route.abort();
        });
        await openStep("Bake the bread");
        await field("Takes").fill("15");
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog().getByRole("alert")).toContainText("may or may not have been saved");
        await page.keyboard.press("Escape");
        await dialog().getByRole("button", { name: "Discard" }).click();
        await openStep("Season the soup");
        await field("Name").fill("Season to taste");
        await page.unroute(path);
        await expect(agenda.locator(".agenda-row", { hasText: "Bake the bread" })).toContainText("15 min", { timeout: 15000 });
        await expect(field("Name")).toHaveValue("Season to taste");
        await page.keyboard.press("Escape");
        await dialog().getByRole("button", { name: "Discard" }).click();
        // Someone else renames the step while it is open here.
        await openStep("Simmer gently");
        await field("Takes").fill("20");
        const day = await fixture.day(date);
        assert(day);
        const draft = draftOf(day);
        await fixture.call(`cooking-days/${date}`, "PUT", { requestId: crypto.randomUUID(), expectedRevision: day.revision, draft: { ...draft, tasks: draft.tasks.map((task) => (task.id === "simmer" ? { ...task, title: "Simmer with thyme" } : task)) } });
        await expect(agenda).toContainText("Simmer with thyme", { timeout: 15000 });
        await dialog().getByRole("button", { name: "Save" }).click();
        await expect(dialog().getByRole("alert")).toContainText("Someone changed this while it was open");
        const simmer = (await fixture.day(date))?.tasks.find((task) => task.id === "simmer");
        assert(simmer?.kind === "step" && simmer.title === "Simmer with thyme" && simmer.minutes === 30);
        await shot("edit-conflict");
        await dialog().getByRole("button", { name: "Close dialog" }).click();
        await dialog().getByRole("button", { name: "Discard" }).click();
        // A meal edited in the plan is brought in first, so an edit never saves against the old one.
        const meal = (await fixture.household()).meals.find((entry) => entry.id === fixture.mealId("edit-soup"));
        await fixture.call("meals", "PUT", { ...meal, scale: 3, expectedRevision: meal?.revision });
        await expect(agenda.locator(".agenda-notice")).toContainText("was edited in the meal plan", { timeout: 15000 });
        await page.reload({ waitUntil: "networkidle" });
        await agenda.getByRole("button", { name: "Edit", exact: true }).click();
        await expect(agenda.getByRole("alert")).toContainText("Choose Update agenda first");
        await agenda.getByRole("button", { name: "Update agenda" }).click();
        await expect(agenda.locator(".agenda-notice")).toHaveCount(0);
        await agenda.getByRole("button", { name: "Edit", exact: true }).click();
        await openStep("Simmer with thyme");
        await expect(field("Takes")).toHaveValue("30");
        await page.keyboard.press("Escape");
        assert(!agentWords.test(await page.locator("body").innerText()), "No agent UI in Hearth");
      });

      if (!checks.length) continue;
      const fixture = await seedCookingWeekend(root, { midLunch: true });
      seeded.push(fixture);
      const { saturday, sunday, ids } = fixture;
      const before = await fixture.household();
      for (const { name, run } of checks) {
        scenario = name;
        try {
          await run();
        } catch (error) {
          // What the page showed when a check failed, outside the reviewable artifacts.
          await page.screenshot({ path: `/tmp/cooking-smoke-${profile}-failure.png` }).catch(() => {});
          throw error;
        }
        count++;
        console.log(`PASS ${profile}: ${name}`);
      }

      // Cooking changes nothing else: the same meals at the same revisions, and the same shopping state.
      const after = await fixture.household();
      const own = (id: string) => checklistMeals.has(id) || [fixture.mealId("setup"), fixture.mealId("note"), fixture.mealId("mixed")].includes(id);
      assert.deepEqual(after.meals.filter((meal) => !own(meal.id)), before.meals, "Meals are untouched");
      assert.deepEqual([after.shoppingLists, after.shoppingItems, after.groceries], [before.shoppingLists, before.shoppingItems, before.groceries], "Shopping is untouched");
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, "No page overflow");
    } finally {
      await context.close();
      await browser.close();
    }
  }

  assert.deepEqual(errors, [], "No browser exceptions");
} finally {
  for (const fixture of seeded) await fixture.remove();
}

verify(count);
console.log(`PASS ${count} cooking agenda checks across ${seeded.length} profile(s).`);
