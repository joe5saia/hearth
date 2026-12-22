import { afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { convertV4MiniflareOptions } from "miniflare";
import { TestWorker as Miniflare, type JsonBody } from "./fixtures/test-worker";
import { checkReplay, lateAnswer, waitForRetry } from "./fixtures/webhook";
import { interceptWrite, snapshotTables, writeRace } from "./fixtures/write-race";
import { rolldown } from "rolldown";
import { readFile, readdir } from "node:fs/promises";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JSONWebKeySet } from "jose";
import { Effect, Schema } from "effect";
import { expireCookingTimers } from "../src/cooking";
import { Storage } from "../src/storage";
import { CallToolResultSchema, JSONRPCResponseSchema, OAuthTokensSchema } from "@modelcontextprotocol/core";
import { HouseholdSchema } from "../src/domain";
import { recipeMcp } from "../src/mcp";
import { CookingDayStateSchema } from "../src/household-api";
import {
  basicDraft,
  clock,
  draftOf,
  reconcileDraft,
  stepsOf,
  type CookingDay,
} from "../src/cooking-contract";
import { moveStep, putTask, removeTask } from "../src/cooking-edits";
import server from "../src/server";
import type { WebsiteEnv } from "../alchemy.run";

// The website and MCP Workers on one disposable D1, with a receiver standing in for an agent harness's
// webhook. Sunday's salmon dinner is the plan's fixture: served at 6:30 PM, its steps start 30, 25, 24, 15,
// 14, 7 and 5 minutes before.

const mcpOrigin = "https://mcp.example.com";

const siteOrigin = "https://hearth.example.com";

const client = "https://harness.example.com/client.json";

const redirectUri = "http://localhost:3456/callback";

const hookUrl = "https://harness.example.com/api/plugin-triggers/abcd1234/capability";

// Marcus's own callback, an exact endpoint for support messages only.
const marcusUrl = "https://marcus.example.com/hooks/hearth";

const sunday = "2026-12-13";

let mcpScript = "";

let siteScript = "";

let signingKey: CryptoKey;

let publicKeys: JSONWebKeySet;

let worker: Miniflare;

let hookStatus = 200;

let hookGate: Promise<void> | undefined;

function holdResponse() {
  let release = () => {};

  hookGate = new Promise<void>((resolve) => {
    release = resolve;
  });

  return release;
}

type Delivery = { headers: Record<string, string>; body: string };

const deliveries: Delivery[] = [];

let delivered = () => {};

const people = {
  joe: { sub: "joe-sub", email: "joe5saia@gmail.com", name: "Joe" },
  shannon: { sub: "shannon-sub", email: "shannonnitroy@gmail.com", name: "Shannon" },
};

const assertion = (person: { sub: string; email: string; name: string }, audience: string) =>
  new SignJWT({ email: person.email, name: person.name })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer("https://saiaai.cloudflareaccess.com")
    .setAudience(audience)
    .setSubject(person.sub)
    .setExpirationTime("1h")
    .sign(signingKey);

async function outbound(request: Request) {
  if (request.url === "https://saiaai.cloudflareaccess.com/cdn-cgi/access/certs")
    return Response.json(publicKeys);

  if (request.url === client)
    return Response.json({
      client_id: client,
      client_name: "Test harness",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    });

  if (request.url === hookUrl) {
    // The answer is decided on arrival, so a slow receiver answers as it stood when the delivery came in.
    const status = hookStatus;
    deliveries.push({ headers: Object.fromEntries(request.headers), body: await request.text() });
    delivered();
    await hookGate;

    return new Response(null, { status });
  }

  return new Response("Not found", { status: 404 });
}

beforeAll(async () => {
  const keys = await generateKeyPair("RS256");
  signingKey = keys.privateKey;
  publicKeys = { keys: [{ ...(await exportJWK(keys.publicKey)), kid: "test", alg: "RS256" }] };

  const bundle = async (input: string) => {
    const build = await rolldown({
      input,
      platform: "browser",
      external: ["cloudflare:workers", "node:async_hooks"],
      resolve: { conditionNames: ["workerd", "browser", "import", "default"] },
    });

    const output = await build.generate({ format: "esm" });
    await build.close();
    const chunk = output.output.find((o) => o.type === "chunk" && o.isEntry);

    if (!chunk || chunk.type !== "chunk") throw new Error("Bundle missing");

    return chunk.code;
  };

  [mcpScript, siteScript] = await Promise.all([bundle("src/mcp-worker.ts"), bundle("src/server.ts")]);
}, 60000);

beforeEach(async () => {
  hookStatus = 200;
  hookGate = undefined;
  deliveries.length = 0;

  // The second prefix names a whole host, as an owner might write it.
  const events = {
    COOKING_WEBHOOK_PREFIXES: "https://harness.example.com/api/plugin-triggers/, https://bare.example.com",
    EVENTS_WEBHOOK_URLS: marcusUrl,
  };

  worker = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "mcp",
          modules: true,
          script: mcpScript,
          compatibilityDate: "2026-09-08",
          compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
          d1Databases: { DB: "household" },
          kvNamespaces: ["OAUTH_KV"],
          bindings: { MCP_ORIGIN: mcpOrigin, ACCESS_AUD: "mcp-test", ...events },
          outboundService: outbound,
          routes: ["mcp.example.com/*"],
        },
        {
          name: "site",
          modules: true,
          script: siteScript,
          compatibilityDate: "2026-09-08",
          compatibilityFlags: ["global_fetch_strictly_public"],
          d1Databases: { DB: "household" },
          bindings: { LOCAL_DEV: "false", ACCESS_AUD: "site-test", ...events },
          outboundService: outbound,
          routes: ["hearth.example.com/*"],
        },
      ],
    }),
  );

  const db = await worker.getD1Database("DB", "mcp");

  for (const file of (await readdir("migrations")).filter((name) => name.endsWith(".sql")).sort()) {
    const sql = await readFile(`migrations/${file}`, "utf8");
    await db.batch(
      sql
        .replace(/^--.*$/gm, "")
        .split(/;\s*\n(?=CREATE|INSERT|DROP|ALTER|UPDATE)|;\s*$/)
        .filter((s) => s.trim())
        .map((s) => db.prepare(s)),
    );
  }
}, 30000);

afterEach(async () => worker?.dispose());

const site = async (person: keyof typeof people, method: string, path: string, body?: JsonBody) =>
  worker.dispatchFetch(`${siteOrigin}${path}`, {
    method,
    headers: {
      "Cf-Access-Jwt-Assertion": await assertion(people[person], "site-test"),
      "Content-Type": "application/json",
    },
    body: body === undefined ? null : JSON.stringify(body),
  });

const decodeState = Schema.decodeUnknownSync(CookingDayStateSchema);

const decodeHousehold = Schema.decodeUnknownSync(HouseholdSchema);

/** Sends a cooking request and returns the agenda it answers with, failing the test on any other status. */
async function agenda(person: keyof typeof people, method: string, path: string, body?: JsonBody) {
  const response = await site(person, method, `/api/cooking-days/${path}`, body);
  const text = await response.text();
  expect(response.status, text).toBe(200);
  const { day } = decodeState(JSON.parse(text));

  if (!day) throw new Error("No cooking day");

  return day;
}

const refusal = async (response: Awaited<ReturnType<typeof site>>) => ({
  status: response.status,
  error: Schema.decodeUnknownSync(Schema.Struct({ error: Schema.String }))(await response.json()).error,
});

const household = async () => decodeHousehold(await (await site("joe", "GET", "/api/household")).json());

const act = (
  person: keyof typeof people,
  date: string,
  taskId: string,
  action: JsonBody,
  requestId = randomUUID(),
) => agenda(person, "POST", `${date}/tasks/${encodeURIComponent(taskId)}`, { requestId, action });

const clockTimes = (day: Pick<CookingDay, "tasks">) =>
  Object.fromEntries(stepsOf(day).map((step) => [step.id, step.startAt]));

const timerOf = (day: Pick<CookingDay, "tasks">, taskId: string) => {
  const timer = stepsOf(day).find((task) => task.id === taskId)?.timer;

  if (!timer) throw new Error(`No timer on ${taskId}`);

  return timer;
};

/** The timer a device shows on a step, as an extension or stop names it. */
const shown = (timer: { id: string; version: number }) => ({
  timerId: timer.id,
  timerVersion: timer.version,
});

/** A kitchen whose local time is about noon right now, whatever hour the suite runs at. */
function noonKitchen() {
  const now = new Date();
  const hour = now.getUTCHours();
  const today = now.toISOString().slice(0, 10);

  return {
    timeZone: hour >= 12 ? `Etc/GMT+${hour - 12}` : `Etc/GMT-${12 - hour}`,
    today,
    nowMinute: 12 * 60 + now.getUTCMinutes(),
    /** Minutes after the kitchen's midnight today of an instant. */
    minuteOf: (instant: number) => (instant - Date.parse(`${today}T00:00:00Z`)) / 60_000 + (12 - hour) * 60,
  };
}

/** Saves a recipe and plans it as a meal, returning the meal's revision. */
async function planMeal(
  id: string,
  date: string,
  slot: "Breakfast" | "Lunch" | "Dinner",
  title: string,
  scale = 1,
) {
  const recipe = {
    id: `recipe-${id}`,
    title,
    description: "",
    servings: 4,
    minutes: 1,
    category: "",
    photo: "",
    source: "",
    ingredients: [
      { name: "basmati rice", quantity: 1.5, unit: "cup" },
      { name: "salmon", quantity: 1.5, unit: "lb" },
    ],
    instructions: ["Bring the rice to a boil. Then cover.", "Add the peas and salmon.", "Fluff and plate."],
  };

  expect(
    (await site("joe", "PUT", "/api/recipes", { ...recipe, expectedRevision: null })).status,
    "recipe",
  ).toBe(200);
  expect(
    (
      await site("joe", "PUT", "/api/meals", {
        id,
        recipeId: recipe.id,
        date,
        slot,
        scale,
        note: "",
        expectedRevision: null,
      })
    ).status,
    "meal",
  ).toBe(200);

  const meal = (await household()).meals.find((entry) => entry.id === id);

  if (!meal?.revision) throw new Error("Meal was not saved");

  return meal.revision;
}

const step = (
  id: string,
  title: string,
  minutes: number | null,
  after: string[],
  more: { readonly [key: string]: JsonBody | undefined } = {},
) => ({
  kind: "step",
  id,
  mealId: "salmon",
  title,
  detail: `${title}.`,
  steps: [1],
  quantities: [],
  minutes,
  after,
  attention: "hands-on",
  ...more,
});

/** The plan's Sunday dinner: salmon and dill rice, with two prep tasks. */
const salmonDraft = (revision: string, timeZone = "America/New_York", serveAt = 1110) => ({
  timeZone,
  groups: [{ id: "dinner", label: "Dinner", serveAt }],
  dishes: [
    { mealId: "salmon", revision, title: "One-Pot Salmon and Dill Rice With Peas", groupId: "dinner" },
  ],
  tasks: [
    {
      kind: "prep",
      id: "measure-rice",
      mealId: "salmon",
      title: "Measure the rice",
      detail: "Set aside 1½ cups dry basmati rice.",
      steps: [1],
      quantities: ["1½ cups basmati rice"],
      daysAhead: 3,
      neededBy: "boil",
    },
    {
      kind: "prep",
      id: "measure-coriander",
      mealId: "salmon",
      title: "Measure the coriander",
      detail: "Set aside 2 tsp whole coriander seeds.",
      steps: [2],
      quantities: ["2 tsp coriander seeds"],
      daysAhead: 0,
      neededBy: "season",
    },
    step("boil", "Bring the rice to a boil", 5, []),
    step("cover", "Cover and cook on low", 10, ["boil"], { attention: "passive", timerMinutes: 10 }),
    step("season", "Season the salmon", 9, []),
    step("add", "Add peas and salmon", 8, ["cover", "season"], { attention: "passive", timerMinutes: 8 }),
    step("yogurt", "Mix the cucumber yogurt", 9, []),
    step("check", "Check the fish and rice", 2, ["add"]),
    step("fluff", "Fluff with dill and plate", 5, ["check", "yogurt"]),
  ],
});

async function setUpSalmon(date = sunday, timeZone?: string, serveAt?: number) {
  const revision = await planMeal("salmon", date, "Dinner", "One-Pot Salmon and Dill Rice With Peas");

  return agenda("joe", "PUT", date, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: salmonDraft(revision, timeZone, serveAt),
  });
}

const eventTypes = async () => {
  const db = await worker.getD1Database("DB", "mcp");
  const rows = await db.prepare("SELECT type FROM cooking_events ORDER BY day_id, seq").all();

  return rows.results.map((row) => row.type);
};

it("schedules backward from the serving time and shares one progress count between cooks", async () => {
  const empty = await site("shannon", "GET", `/api/cooking-days/${sunday}`);
  expect(decodeState(await empty.json()).day).toBeNull();

  const day = await setUpSalmon();

  // 6:30 PM dinner: 6:00, 6:05, 6:06, 6:15, 6:16, 6:23 and 6:25.
  expect(clockTimes(day)).toEqual({
    boil: 1080,
    cover: 1085,
    season: 1086,
    add: 1095,
    yogurt: 1096,
    check: 1103,
    fluff: 1105,
  });
  expect(day.dishes).toMatchObject([{ mealId: "salmon", status: "current" }]);
  expect(day.tasks.filter((task) => task.kind === "prep").map((task) => task.daysAhead)).toEqual([3, 0]);

  // Joe checks prep three days early; Shannon sees it, and the count holds each task once.
  await act("joe", sunday, "measure-rice", { type: "complete" });
  await act("joe", sunday, "boil", { type: "complete" });
  const seen = await agenda("shannon", "GET", sunday);
  expect(seen.tasks.filter((task) => task.done).map((task) => task.id)).toEqual(["measure-rice", "boil"]);
  expect(seen.tasks).toHaveLength(9);

  // Undo, and a repeated request after a lost response, each apply once.
  const requestId = randomUUID();
  const undone = await act("shannon", sunday, "measure-rice", { type: "uncheck" }, requestId);
  const again = await act("shannon", sunday, "measure-rice", { type: "uncheck" }, requestId);
  expect(again.sequence).toBe(undone.sequence);
  expect(again.tasks.find((task) => task.id === "measure-rice")?.done).toBe(false);
  // The unfinished prep is still linked to the step that needs it.
  expect(again.tasks.find((task) => task.id === "measure-rice")).toMatchObject({ neededBy: "boil" });
  expect(await eventTypes()).toEqual([
    "schedule.changed",
    "task.completed",
    "task.completed",
    "task.unchecked",
  ]);

  // Checking what is already checked changes nothing and records nothing.
  const same = await act("joe", sunday, "boil", { type: "complete" });
  expect(same.sequence).toBe(again.sequence);

  const missing = await refusal(
    await site("joe", "POST", `/api/cooking-days/${sunday}/tasks/nope`, {
      requestId: randomUUID(),
      action: { type: "complete" },
    }),
  );

  expect(missing.status).toBe(404);
});

it("moves dinner by 15 minutes without touching checked steps, running timers or other meals", async () => {
  const lunchRevision = await planMeal("soup", sunday, "Lunch", "Vegetarian Tortilla Soup", 2);
  const dinnerRevision = await planMeal("salmon", sunday, "Dinner", "One-Pot Salmon and Dill Rice With Peas");
  const base = salmonDraft(dinnerRevision);

  const day = await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      ...base,
      groups: [{ id: "lunch", label: "Lunch", serveAt: 750 }, ...base.groups],
      dishes: [
        { mealId: "soup", revision: lunchRevision, title: "Vegetarian Tortilla Soup", groupId: "lunch" },
        ...base.dishes,
      ],
      tasks: [
        ...base.tasks,
        { ...step("simmer", "Simmer the soup", 20, [], { attention: "passive" }), mealId: "soup" },
      ],
    },
  });

  expect(clockTimes(day).simmer).toBe(730);
  const before = await household();

  const moved = await agenda("joe", "POST", `${sunday}/adjustments`, {
    requestId: randomUUID(),
    expectedRevision: day.revision,
    adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 1125 }],
  });

  // Rice at 6:15, peas and fish at 6:30, the first doneness check at 6:38; lunch stays put.
  expect(clockTimes(moved)).toEqual({
    boil: 1095,
    cover: 1100,
    season: 1101,
    add: 1110,
    yogurt: 1111,
    check: 1118,
    fluff: 1120,
    simmer: 730,
  });
  expect(moved.groups).toEqual([
    { id: "lunch", label: "Lunch", serveAt: 750 },
    { id: "dinner", label: "Dinner", serveAt: 1125 },
  ]);

  // A stale proposal cannot overwrite the newer schedule.
  const stale = await refusal(
    await site("shannon", "POST", `/api/cooking-days/${sunday}/adjustments`, {
      requestId: randomUUID(),
      expectedRevision: day.revision,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 1140 }],
    }),
  );

  expect(stale.status).toBe(409);
  expect(stale.error).toContain("changed since it was read");

  // With the rice checked off and its timer running, moving back keeps both where they are.
  await act("joe", sunday, "boil", { type: "complete" });
  const timed = await act("joe", sunday, "cover", { type: "startTimer" });

  const back = await agenda("joe", "POST", `${sunday}/adjustments`, {
    requestId: randomUUID(),
    expectedRevision: timed.revision,
    adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 1110 }],
  });

  expect(clockTimes(back)).toMatchObject({ boil: 1095, cover: 1100, season: 1086, add: 1095, fluff: 1105 });
  const cover = stepsOf(back).find((task) => task.id === "cover");
  expect(cover?.timer).toMatchObject({ status: "running", version: 1 });
  expect(back.tasks.find((task) => task.id === "boil")?.done).toBe(true);

  // An impossible target is explained, and nothing moves.
  const impossible = await refusal(
    await site("joe", "POST", `/api/cooking-days/${sunday}/adjustments`, {
      requestId: randomUUID(),
      expectedRevision: back.revision,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 10 }],
    }),
  );

  expect(impossible.status).toBe(400);
  expect(impossible.error).toContain("would have to start the day before");
  expect(impossible.error).toContain("Nothing was changed");
  expect(clockTimes(await agenda("joe", "GET", sunday))).toEqual(clockTimes(back));

  // Nothing outside the agenda changed.
  const after = await household();
  expect(after.meals).toEqual(before.meals);
  expect(after.shoppingItems).toEqual(before.shoppingItems);
  expect(after.shoppingLists).toEqual(before.shoppingLists);
});

it("reports only the loop before scheduling, then checks deadlines without disturbing progress", async () => {
  const token = await login();
  const day = await setUpSalmon();
  await act("joe", sunday, "boil", { type: "complete" });
  const timed = await act("shannon", sunday, "cover", { type: "startTimer" });
  const draft = salmonDraft(day.dishes[0].revision);

  const propose = async (after: string[]) => {
    const result = await tool(token, "propose_cooking_day", {
      date: sunday,
      draft: {
        ...draft,
        tasks: draft.tasks.map((task) =>
          task.id === "add" ? { ...task, after } : task.id === "yogurt" ? { ...task, startAt: 1108 } : task,
        ),
      },
    });

    return Schema.decodeUnknownSync(
      Schema.Struct({ data: Schema.Struct({ problems: Schema.Array(Schema.String) }) }),
    )(result).data.problems.join(" ");
  };

  expect(await propose(["missing"])).toContain("comes after a step this day does not have");
  expect.soft(await propose(["add"])).toContain("in a loop");
  const loop = await propose(["cover", "check"]);
  expect(loop).toContain("in a loop");
  expect.soft(loop).not.toContain("Cover and cook on low");
  expect.soft(loop).not.toContain("Mix the cucumber yogurt");
  expect(await propose(["cover", "season"])).toContain("needs 9 minutes before");
  expect(await agenda("joe", "GET", sunday)).toEqual(timed);
});

it.each(["missing", "fluff"])(
  "rejects a broken saved link to %s instead of forecasting or moving dinner",
  async (id) => {
    const token = await login();
    await setUpSalmon();
    await act("joe", sunday, "boil", { type: "complete" });
    const timed = await act("shannon", sunday, "cover", { type: "startTimer" });
    const db = await worker.getD1Database("DB", "mcp");
    await db
      .prepare("UPDATE cooking_tasks SET plan=json_set(plan,'$.after',json_array(?)) WHERE id='season'")
      .bind(id)
      .run();
    const overview = await tool(token, "get_cooking_day", { date: sunday });

    const move = await site("joe", "POST", `/api/cooking-days/${sunday}/adjustments`, {
      requestId: randomUUID(),
      expectedRevision: timed.revision,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 1125 }],
    });

    await move.text();
    expect.soft("refused" in overview).toBe(true);
    expect.soft(move.status).toBe(500);
    expect.soft(await eventTypes()).toEqual(["schedule.changed", "task.completed", "timer.started"]);
    await db
      .prepare("UPDATE cooking_tasks SET plan=json_set(plan,'$.after',json_array()) WHERE id='season'")
      .run();
    expect(await agenda("joe", "GET", sunday)).toEqual(timed);
  },
);

it("refuses a deadline that cuts the rest after a checked running timer", async () => {
  const { today, timeZone, nowMinute } = noonKitchen();
  const revision = await planMeal("salmon", today, "Dinner", "Salmon");
  await agenda("joe", "PUT", today, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      ...salmonDraft(revision, timeZone, nowMinute + 60),
      tasks: [step("bake", "Bake", 20, [], { timerMinutes: 20, bufferMinutes: 10 })],
    },
  });
  await act("joe", today, "bake", { type: "startTimer" });
  const checked = await act("joe", today, "bake", { type: "complete" });

  const move = (minutes: number) =>
    site("joe", "POST", `/api/cooking-days/${today}/adjustments`, {
      requestId: randomUUID(),
      expectedRevision: checked.revision,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt: nowMinute + minutes }],
    });

  const short = await move(25);
  const text = await short.text();
  expect(short.status).toBe(400);
  expect(text).toContain("rest");
  expect(await agenda("shannon", "GET", today)).toEqual(checked);
  const later = decodeState(await (await move(35)).json());
  expect(later.day?.tasks).toEqual(checked.tasks);
});

it("carries the longest untimed rest through a fork when moving a dependent step", async () => {
  const { today, timeZone, nowMinute } = noonKitchen();
  const revision = await planMeal("salmon", today, "Dinner", "Salmon");
  await agenda("joe", "PUT", today, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      ...salmonDraft(revision, timeZone, nowMinute + 60),
      tasks: [
        step("plate", "Plate", 5, ["long", "short"]),
        step("short", "Cool sauce", null, ["bake"], { bufferMinutes: 2 }),
        step("long", "Rest fish", null, ["bake"], { bufferMinutes: 10 }),
        step("bake", "Bake", 20, [], { timerMinutes: 20 }),
      ],
    },
  });
  const timed = await act("joe", today, "bake", { type: "startTimer" });

  const move = (minutes: number, expectedRevision = timed.revision) =>
    site("joe", "POST", `/api/cooking-days/${today}/adjustments`, {
      requestId: randomUUID(),
      expectedRevision,
      adjustments: [{ kind: "step", taskId: "plate", startAt: nowMinute + minutes }],
    });

  const short = await move(25);
  const text = await short.text();
  expect(short.status).toBe(400);
  expect(text).toContain("10 minutes of rest");
  expect(await agenda("joe", "GET", today)).toEqual(timed);
  const later = decodeState(await (await move(35)).json()).day;

  if (!later) throw new Error("No adjusted day");
  expect(timerOf(later, "bake")).toEqual(timerOf(timed, "bake"));
  expect(clockTimes(later)).toEqual({ ...clockTimes(timed), plate: nowMinute + 35 });

  // Once the longer rest is done, only the two-minute path still holds the plate.
  const rested = await act("joe", today, "long", { type: "complete" });
  expect((await refusal(await move(21, rested.revision))).error).toContain("2 minutes of rest");
  expect((await move(25, rested.revision)).status).toBe(200);
});

it("does not push an untimed rest before midnight on a serving move", async () => {
  const revision = await planMeal("salmon", sunday, "Dinner", "Salmon");

  const day = await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: { ...salmonDraft(revision), tasks: [step("rest", "Rest", null, [], { bufferMinutes: 30 })] },
  });

  const move = await site("joe", "POST", `/api/cooking-days/${sunday}/adjustments`, {
    requestId: randomUUID(),
    expectedRevision: day.revision,
    adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 29 }],
  });

  const text = await move.text();
  expect(move.status).toBe(400);
  expect(text).toContain("would have to start the day before");
  expect(await agenda("joe", "GET", sunday)).toEqual(day);
});

it.each([
  { startAt: 5, rested: false, valid: false },
  { startAt: 14, rested: false, valid: false },
  { startAt: 15, rested: false, valid: true },
  { startAt: 5, rested: true, valid: true },
])(
  "checks a single step move against midnight at minute $startAt (rest done: $rested)",
  async ({ startAt, rested, valid }) => {
    const token = await login();
    const date = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const revision = await planMeal("salmon", date, "Dinner", "Salmon");
    await agenda("joe", "PUT", date, {
      requestId: randomUUID(),
      expectedRevision: null,
      draft: {
        ...salmonDraft(revision, "UTC", 60),
        tasks: [
          step("rest", "Rest", null, [], { bufferMinutes: 15 }),
          step("cook", "Cook", 5, ["rest"]),
          step("rice", "Steam rice", 10, [], { timerMinutes: 10 }),
        ],
      },
    });
    await act("joe", date, "rice", { type: "complete" });

    if (rested) await act("joe", date, "rest", { type: "complete" });
    const before = await act("joe", date, "rice", { type: "startTimer" });
    const events = await eventTypes();
    const adjustments = [{ kind: "step", taskId: "cook", startAt }];
    const proposal = await tool(token, "propose_cooking_day", { date, adjustments });
    expect.soft(proposal).toMatchObject({ data: { valid, expectedRevision: before.revision } });
    const pinned = draftOf(before);
    const tasks = pinned.tasks.map((task) => (task.id === "cook" ? { ...task, startAt } : task));
    expect
      .soft(await tool(token, "propose_cooking_day", { date, draft: { ...pinned, tasks } }))
      .toMatchObject({ data: { valid } });
    const move = { requestId: randomUUID(), expectedRevision: before.revision, adjustments };
    const response = await site("joe", "POST", `/api/cooking-days/${date}/adjustments`, move);
    const after = await agenda("shannon", "GET", date);

    if (!valid) {
      const reason = "would have to start the day before";
      expect.soft(response.status).toBe(400);
      expect.soft(await response.text()).toContain(reason);
      expect.soft(after).toEqual(before);
      expect.soft(await eventTypes()).toEqual(events);
      expect(
        await tool(token, "apply_cooking_day", {
          date,
          adjustments,
          expectedRevision: after.revision,
          requestId: randomUUID(),
        }),
      ).toMatchObject({
        refused: expect.stringContaining(reason),
      });
      expect(await agenda("joe", "GET", date)).toEqual(before);
      expect(await eventTypes()).toEqual(events);

      return;
    }

    expect(response.status).toBe(200);
    expect(clockTimes(after)).toEqual({ rest: null, cook: startAt, rice: 50 });
    expect(after.tasks).toEqual(
      before.tasks.map((task) => (task.id === "cook" ? { ...task, startAt } : task)),
    );

    const replanned = await saved(token, "apply_cooking_day", {
      date,
      draft: draftOf(after),
      requestId: randomUUID(),
      expectedRevision: after.revision,
    });

    expect(replanned.tasks).toEqual(after.tasks);
  },
);

it("refuses a schedule that shortens a step, loops, or names a meal that changed", async () => {
  const revision = await planMeal("salmon", sunday, "Dinner", "One-Pot Salmon and Dill Rice With Peas", 1.5);
  const draft = salmonDraft(revision);

  const apply = (tasks: JsonBody, dishes: JsonBody = draft.dishes) =>
    site("joe", "PUT", `/api/cooking-days/${sunday}`, {
      requestId: randomUUID(),
      expectedRevision: null,
      draft: { ...draft, dishes, tasks },
    });

  // Pinning the bake 3 minutes before serving would cut its 8 minutes short.
  const short = await refusal(
    await apply(draft.tasks.map((task) => (task.id === "add" ? { ...task, startAt: 1100 } : task))),
  );

  expect(short.status).toBe(400);
  expect(short.error).toContain("“Add peas and salmon” needs 8 minutes before “Check the fish and rice”");

  const loop = await refusal(
    await apply(draft.tasks.map((task) => (task.id === "boil" ? { ...task, after: ["fluff"] } : task))),
  );

  expect(loop.error).toContain("wait on each other in a loop");

  const unknown = await refusal(
    await apply(draft.tasks.map((task) => (task.id === "check" ? { ...task, after: ["nope"] } : task))),
  );

  expect(unknown.error).toContain("comes after a step this day does not have");

  const stale = await refusal(await apply(draft.tasks, [{ ...draft.dishes[0], revision: "old" }]));
  expect(stale.status).toBe(409);
  expect(stale.error).toContain("changed since it was read");
  expect(decodeState(await (await site("joe", "GET", `/api/cooking-days/${sunday}`)).json()).day).toBeNull();

  // A step with no known duration stays untimed instead of getting an invented time.
  const saved = await apply(
    draft.tasks.map((task) => (task.id === "yogurt" ? { ...task, minutes: null } : task)),
  );

  expect(saved.status, await saved.clone().text()).toBe(200);
  expect(clockTimes(decodeState(await saved.json()).day ?? { tasks: [] }).yogurt).toBeNull();
});

it("flags an edited, moved or removed meal and keeps the rest of the agenda's progress", async () => {
  const day = await setUpSalmon();
  await act("joe", sunday, "boil", { type: "complete" });
  await act("joe", sunday, "cover", { type: "startTimer" });

  // Editing the source recipe never changes dinner: the meal keeps its own snapshot.
  const before = await household();
  const source = before.recipes.find((recipe) => recipe.id === "recipe-salmon");

  if (!source) throw new Error("No source recipe");

  await site("joe", "PUT", "/api/recipes", {
    ...source,
    instructions: ["Something else entirely."],
    expectedRevision: source.revision ?? null,
  });
  expect((await agenda("joe", "GET", sunday)).dishes[0].status).toBe("current");

  // Rescaling the planned meal itself is flagged, and every check and timer stays.
  const meal = before.meals.find((entry) => entry.id === "salmon");

  if (!meal) throw new Error("No meal");

  await site("joe", "PUT", "/api/meals", { ...meal, scale: 2, expectedRevision: meal.revision ?? null });
  const changed = await agenda("joe", "GET", sunday);
  expect(changed.dishes[0].status).toBe("changed");
  expect(changed.tasks.find((task) => task.id === "boil")?.done).toBe(true);
  expect(stepsOf(changed).find((task) => task.id === "cover")?.timer?.status).toBe("running");
  expect(clockTimes(changed)).toEqual(clockTimes(day));

  const rescaled = (await household()).meals.find((entry) => entry.id === "salmon");

  if (!rescaled) throw new Error("No meal");

  await site("joe", "PUT", "/api/meals", {
    ...rescaled,
    date: "2026-12-14",
    expectedRevision: rescaled.revision ?? null,
  });
  expect((await agenda("joe", "GET", sunday)).dishes[0].status).toBe("moved");

  const movedMeal = (await household()).meals.find((entry) => entry.id === "salmon");
  await site("joe", "DELETE", "/api/meals/salmon", { expectedRevision: movedMeal?.revision ?? null });
  const removed = await agenda("joe", "GET", sunday);
  expect(removed.dishes[0].status).toBe("removed");
  expect(removed.tasks).toHaveLength(9);
});

// Hold the first D1 snapshot until another website request commits. Both writes run their real SQL.
async function raceCover(
  action: JsonBody,
  compete: (id: ReturnType<typeof randomUUID>) => Promise<CookingDay>,
) {
  const db = await worker.getD1Database("DB", "site");
  const requestId = randomUUID();
  let winner: CookingDay | undefined;

  const racingDb: D1Database = {
    prepare: db.prepare.bind(db),
    exec: db.exec.bind(db),
    dump: db.dump.bind(db),
    withSession: db.withSession.bind(db),
    async batch<T>(statements: D1PreparedStatement[]) {
      const result = await db.batch<T>(statements);
      winner ??= await compete(requestId);

      return result;
    },
  };

  // SAFETY: This local website route needs only D1; the race runs it against the shared fixture database.
  const env = { DB: racingDb, LOCAL_DEV: "true" } as WebsiteEnv;

  const response = await server.fetch(
    new Request(`http://localhost/api/cooking-days/${sunday}/tasks/cover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, action }),
    }),
    env,
  );

  const body = await response.json();

  if (!winner) throw new Error("The competing write never ran");

  return { db, winner, status: response.status, body, requestId };
}

it.each([{ type: "complete" }, { type: "delay", minutes: 5 }, { type: "startTimer" }])(
  "keeps $type with its dish across replacement before commit or before the first read",
  async (action) => {
    const soup = await planMeal("soup", sunday, "Dinner", "Soup");
    const eggs = await planMeal("eggs", sunday, "Dinner", "Eggs");

    const draft = (mealId: string, revision: string, id: string, title: string) => ({
      timeZone: "America/New_York",
      groups: [{ id: "dinner", label: "Dinner", serveAt: 1110 }],
      dishes: [{ mealId, revision, title: mealId, groupId: "dinner" }],
      tasks: [step(id, title, 5, [], { mealId, startAt: 1080, timerMinutes: 5 })],
    });

    const day = await agenda("joe", "PUT", sunday, {
      requestId: randomUUID(),
      expectedRevision: null,
      draft: draft("soup", soup, "cover", "Stir soup"),
    });

    const delayed = { requestId: randomUUID(), mealId: day.tasks[0].mealId, action };

    const { db, winner, status } = await raceCover(action, async () => {
      const replace = (id: string) => ({
        requestId: randomUUID(),
        expectedRevision: day.revision,
        draft: draft("eggs", eggs, id, "Beat eggs"),
      });

      const response = await site("shannon", "PUT", `/api/cooking-days/${sunday}`, replace("cover"));
      expect.soft(response.status).toBe(400);

      if (response.ok) return agenda("shannon", "GET", sunday);
      expect((await refusal(response)).error).toContain("its own ID");

      // Two consecutive edits can still remove the ID and then introduce it again.
      const removed = await agenda("shannon", "PUT", sunday, replace("beat"));

      return agenda("shannon", "PUT", sunday, { ...replace("cover"), expectedRevision: removed.revision });
    });

    expect.soft(status).toBe(409);
    expect(winner.tasks[0]).toMatchObject({ id: "cover", mealId: "eggs", done: false });
    const path = `${sunday}/tasks/cover`;
    const stale = await site("joe", "POST", `/api/cooking-days/${path}`, delayed);
    expect.soft(stale.status, "soup request arriving after ID reuse").toBe(409);
    await stale.text();
    expect.soft(await eventTypes()).toEqual(["schedule.changed", "schedule.changed", "schedule.changed"]);
    expect
      .soft(await db.prepare("SELECT count(*) AS timers FROM cooking_timers").first())
      .toEqual({ timers: 0 });
    expect(await agenda("joe", "GET", sunday)).toEqual(winner);

    const current = { requestId: randomUUID(), mealId: "eggs", action };
    const saved = await agenda("joe", "POST", path, current);
    expect(saved.sequence).toBe(winner.sequence + 1);
    expect(await agenda("joe", "POST", path, current)).toEqual(saved);
    const reused = await site("joe", "POST", `/api/cooking-days/${path}`, { ...current, mealId: "soup" });
    expect((await refusal(reused)).status).toBe(409);
  },
);

it("rejects a timer start when the step became prep before commit", async () => {
  const day = await setUpSalmon();
  const draft = salmonDraft(day.dishes[0].revision);

  const { db, winner, status, body } = await raceCover({ type: "startTimer" }, () =>
    agenda("shannon", "PUT", sunday, {
      requestId: randomUUID(),
      expectedRevision: day.revision,
      draft: {
        ...draft,
        tasks: draft.tasks.map((task) =>
          task.id === "cover"
            ? { ...draft.tasks[0], id: "cover", neededBy: "add" }
            : task.id === "add"
              ? { ...task, after: ["boil", "season"] }
              : task,
        ),
      },
    }),
  );

  expect.soft(status).toBe(400);
  expect
    .soft(await db.prepare("SELECT count(*) AS timers FROM cooking_timers").first())
    .toEqual({ timers: 0 });
  expect.soft(await eventTypes()).toEqual(["schedule.changed", "schedule.changed"]);
  expect(body).toMatchObject({ error: expect.stringContaining("Prep tasks have no timer") });
  expect(await agenda("joe", "GET", sunday)).toEqual(winner);
});

it("uses the preset at commit when a new agenda changed the timer length", async () => {
  const day = await setUpSalmon();
  const draft = salmonDraft(day.dishes[0].revision);

  const { status, requestId } = await raceCover({ type: "startTimer" }, () =>
    agenda("shannon", "PUT", sunday, {
      requestId: randomUUID(),
      expectedRevision: day.revision,
      draft: {
        ...draft,
        tasks: draft.tasks.map((task) => (task.id === "cover" ? { ...task, timerMinutes: 7 } : task)),
      },
    }),
  );

  expect(status).toBe(200);
  const timer = timerOf(await agenda("joe", "GET", sunday), "cover");
  expect(timer.id).toBe(requestId);
  expect(timer.endsAt - timer.startedAt).toBe(420_000);
});

it.each(["startTimer", "complete", "uncheck"])(
  "refuses %s as a no-op when a different change claimed its ID",
  async (type) => {
    await setUpSalmon();
    await act("joe", sunday, "cover", { type });

    // The competing request can win with either an event or its own no-op receipt.
    if (type === "uncheck") await act("joe", sunday, "season", { type: "complete" });

    const { winner, status, body, requestId } = await raceCover({ type }, (id) =>
      act("shannon", sunday, "season", { type: "complete" }, id),
    );

    expect(status).toBe(409);
    expect(body).toMatchObject({
      error: expect.stringContaining("already used for a different cooking change"),
    });
    expect(await act("shannon", sunday, "season", { type: "complete" }, requestId)).toEqual(winner);
    expect(await agenda("joe", "GET", sunday)).toEqual(winner);
  },
);

it.each(["refused", "late", "lost"] as const)(
  "freezes cooking writes at the D1 boundary: %s",
  async (answer) => {
    await setUpSalmon();
    const db = await worker.getD1Database("DB", "site");
    const requestId = randomUUID();
    const refused = answer === "refused";

    const request = new Request(`http://localhost/api/cooking-days/${sunday}/tasks/cover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestId, mealId: "salmon", action: { type: "complete" } }),
    });

    const snapshot = snapshotTables(
      db,
      "cooking_days",
      "cooking_tasks",
      "cooking_events",
      "cooking_settled_requests",
      "cooking_event_outbox",
      "marcus_actions",
    );

    const first = await writeRace(db, {
      table: "cooking_events",
      request,
      answer,
      snapshot,
      async send(DB, request) {
        // SAFETY: This local route uses the fixture database and local identity only.
        const response = await server.fetch(request, { DB, LOCAL_DEV: "true" } as WebsiteEnv);

        return { status: response.status, body: await response.json() };
      },
      async before() {
        await act("shannon", sunday, "season", { type: "complete" }, refused ? requestId : randomUUID());
        expect((await snapshot())[2]).toHaveLength(2);
      },
      async committed() {
        const [days, tasks, events, ...other] = await snapshot();
        expect(events).toHaveLength(refused ? 2 : 3);
        expect(days[0].seq).toBe(events.length);
        expect(tasks.find((row) => row.id === "season")?.done_at).toEqual(expect.any(Number));
        expect(tasks.find((row) => row.id === "cover")?.done_at).toEqual(refused ? null : expect.any(Number));
        expect(other).toEqual([[], [], []]);
      },
      async later() {
        await act("shannon", sunday, refused ? "season" : "cover", { type: "uncheck" });
      },
      replay: (retry) => expect(retry.status).toBe(refused ? 409 : 200),
    });

    expect(first.status).toBe(refused ? 409 : answer === "lost" ? 500 : 200);

    if (answer === "late")
      expect(decodeState(first.body).day?.tasks.find((t) => t.id === "cover")?.done).toBe(true);
  },
);

it("expires only the timer version observed before a competing extension", async () => {
  await setUpSalmon();
  const db = await worker.getD1Database("DB", "site");
  const timer = timerOf(await act("joe", sunday, "cover", { type: "startTimer" }), "cover");

  const { racingDb, trace } = interceptWrite(db, "cooking_events", {
    async before() {
      const extended = await act("shannon", sunday, "cover", {
        type: "extendTimer",
        minutes: 1,
        ...shown(timer),
      });

      expect(timerOf(extended, "cover").version).toBe(2);
    },
  });

  const expire = (binding: D1Database, now: number) =>
    Effect.runPromise(expireCookingTimers(new Storage(binding), now));

  expect(await expire(racingDb, timer.endsAt)).toBe(0);
  expect(trace).toEqual(["before", "committed", "answered"]);
  expect(await expire(db, timer.endsAt + 60000)).toBe(1);
  expect(await expire(db, timer.endsAt + 60000)).toBe(0);
  expect(await eventTypes()).toEqual(["schedule.changed", "timer.started", "timer.extended", "timer.ended"]);
});

it("starts a new countdown when the previous one stopped before the no-op committed", async () => {
  await setUpSalmon();
  const timer = timerOf(await act("joe", sunday, "cover", { type: "startTimer" }), "cover");

  const { status, requestId } = await raceCover({ type: "startTimer" }, () =>
    act("shannon", sunday, "cover", { type: "stopTimer", ...shown(timer) }),
  );

  expect(status).toBe(200);
  expect(await eventTypes()).toEqual([
    "schedule.changed",
    "timer.started",
    "timer.canceled",
    "timer.started",
  ]);
  expect(timerOf(await agenda("joe", "GET", sunday), "cover").id).toBe(requestId);
});

it("links timers to steps: extension voids the old deadline and a canceled timer never ends", async () => {
  await setUpSalmon();
  const db = await worker.getD1Database("DB", "mcp");

  // One tap starts the preset; starting never checks the step off.
  const started = await act("joe", sunday, "cover", { type: "startTimer" });
  const timer = stepsOf(started).find((task) => task.id === "cover")?.timer;

  if (!timer) throw new Error("No timer");
  expect(timer.endsAt - timer.startedAt).toBe(600_000);
  expect(started.tasks.find((task) => task.id === "cover")?.done).toBe(false);

  // A second start, from another device, joins the running timer.
  const joined = await act("shannon", sunday, "cover", { type: "startTimer" });
  expect(stepsOf(joined).find((task) => task.id === "cover")?.timer?.id).toBe(timer.id);
  expect(joined.sequence).toBe(started.sequence);

  // Two timers run at once, and extending one leaves the schedule alone.
  const second = timerOf(await act("joe", sunday, "add", { type: "startTimer" }), "add");
  const extended = await act("joe", sunday, "cover", { type: "extendTimer", minutes: 1, ...shown(timer) });
  const longer = stepsOf(extended).find((task) => task.id === "cover")?.timer;
  expect(longer).toMatchObject({ id: timer.id, version: 2, endsAt: timer.endsAt + 60_000 });
  expect(clockTimes(extended)).toEqual(clockTimes(started));

  // The old deadline passes: nothing ends, because the timer now carries the later one.
  await db
    .prepare("UPDATE cooking_timers SET ends_at=? WHERE id=?")
    .bind(Date.now() + 60_000, timer.id)
    .run();
  expect(stepsOf(await agenda("joe", "GET", sunday)).find((task) => task.id === "cover")?.timer?.status).toBe(
    "running",
  );

  // The new deadline passes: it ends once, however often the day is read, and stays until acknowledged.
  await db
    .prepare("UPDATE cooking_timers SET ends_at=? WHERE id=?")
    .bind(Date.now() - 1000, timer.id)
    .run();
  await agenda("joe", "GET", sunday);
  const ended = await agenda("shannon", "GET", sunday);
  expect(stepsOf(ended).find((task) => task.id === "cover")?.timer?.status).toBe("ended");

  // Canceling a running timer is not an expiry, and it can never expire afterwards.
  const canceled = await act("joe", sunday, "add", { type: "stopTimer", ...shown(second) });
  expect(stepsOf(canceled).find((task) => task.id === "add")?.timer).toBeNull();
  await db.prepare("UPDATE cooking_timers SET ends_at=0 WHERE task_id='add'").run();
  await agenda("joe", "GET", sunday);

  // Acknowledging the ended timer dismisses it.
  const dismissed = await act("joe", sunday, "cover", {
    type: "stopTimer",
    ...shown(timerOf(ended, "cover")),
  });

  expect(stepsOf(dismissed).find((task) => task.id === "cover")?.timer).toBeNull();

  expect(await eventTypes()).toEqual([
    "schedule.changed",
    "timer.started",
    "timer.started",
    "timer.extended",
    "timer.ended",
    "timer.canceled",
    "timer.dismissed",
  ]);

  const extension = await db
    .prepare(
      "SELECT timer_version, ends_at, previous_ends_at FROM cooking_events WHERE type='timer.extended'",
    )
    .first();

  expect(extension).toEqual({
    timer_version: 2,
    ends_at: timer.endsAt + 60_000,
    previous_ends_at: timer.endsAt,
  });

  // Stopping a timer that is already gone is a conflict, never a silent success.
  const gone = await refusal(
    await site("joe", "POST", `/api/cooking-days/${sunday}/tasks/cover`, {
      requestId: randomUUID(),
      action: { type: "stopTimer", ...shown(timerOf(ended, "cover")) },
    }),
  );

  expect(gone.status).toBe(409);
});

it("on the cooking day, refuses a serving time the unfinished work or a running timer cannot meet", async () => {
  const { timeZone, today, nowMinute } = noonKitchen();

  // Dinner two hours from now, so every step is still ahead.
  const day = await setUpSalmon(today, timeZone, nowMinute + 120);
  expect(day.timeZone).toBe(timeZone);

  const move = (serveAt: number, expectedRevision: string) =>
    site("joe", "POST", `/api/cooking-days/${today}/adjustments`, {
      requestId: randomUUID(),
      expectedRevision,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt }],
    });

  // Ten minutes from now leaves no room for 30 minutes of unfinished work.
  const tooSoon = await refusal(await move(nowMinute + 10, day.revision));
  expect(tooSoon.status).toBe(400);
  expect(tooSoon.error).toContain("unfinished step");

  // A 40-minute target fits the work, but not a rice timer that still has 45 minutes to run.
  await act("joe", today, "boil", { type: "complete" });
  const timed = await act("joe", today, "cover", { type: "startTimer", minutes: 45 });
  const blocked = await refusal(await move(nowMinute + 40, timed.revision));
  expect(blocked.error).toContain("timer runs until");

  const fits = await move(nowMinute + 75, timed.revision);
  expect(fits.status, await fits.clone().text()).toBe(200);
});

/** Runs consent and the token exchange for the test harness's client with the household scope. */
async function login() {
  const verifier = "a".repeat(64);

  const s256 = Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  ).toString("base64url");

  const query = new URLSearchParams({
    client_id: client,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "recipes",
    resource: `${mcpOrigin}/mcp`,
    code_challenge: s256,
    code_challenge_method: "S256",
    state: "s",
  });

  const identity = await assertion(people.joe, "mcp-test");

  const page = await worker.dispatchFetch(`${mcpOrigin}/authorize?${query}`, {
    redirect: "manual",
    headers: { "Cf-Access-Jwt-Assertion": identity },
  });

  expect(page.status).toBe(200);
  const handle = (await page.text()).match(/name="handle" value="([^"]+)"/)?.[1] ?? "";
  const cookie = (page.headers.get("set-cookie") ?? "").split(";")[0];

  const approved = await worker.dispatchFetch(`${mcpOrigin}/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { "Cf-Access-Jwt-Assertion": identity, Cookie: cookie, Origin: mcpOrigin },
    body: new URLSearchParams({ handle, decision: "approve", scope: "recipes" }),
  });

  expect(approved.status, await approved.clone().text()).toBe(302);

  const tokens = await worker.dispatchFetch(`${mcpOrigin}/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client,
      redirect_uri: redirectUri,
      code: new URL(approved.headers.get("location") ?? "").searchParams.get("code") ?? "",
      code_verifier: verifier,
      resource: `${mcpOrigin}/mcp`,
    }),
  });

  expect(tokens.status, await tokens.clone().text()).toBe(200);

  return OAuthTokensSchema.parse(await tokens.json()).access_token;
}

function rpcInit(
  token: string,
  method: string,
  params: { name?: string } & { readonly [key: string]: JsonBody | undefined } = {},
) {
  const name = params.name;

  return {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
      ...(name && { "Mcp-Name": name }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "harness", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  };
}

async function rpc(...args: Parameters<typeof rpcInit>) {
  const response = await worker.dispatchFetch(`${mcpOrigin}/mcp`, rpcInit(...args));
  const text = await response.text();
  expect(response.status, text).toBe(200);

  return JSONRPCResponseSchema.parse(JSON.parse(text));
}

/** Calls a tool and returns its structured result, or the refusal text when the tool reports an error. */
async function tool(token: string, name: string, args: JsonBody) {
  const response = await rpc(token, "tools/call", { name, arguments: args });

  if (!("result" in response)) throw new Error(JSON.stringify(response));
  const result = CallToolResultSchema.parse(response.result);
  const [first] = result.content;

  return result.isError
    ? { refused: first?.type === "text" ? first.text : "" }
    : { data: result.structuredContent ?? {} };
}

const decodeSaved = Schema.decodeUnknownSync(Schema.Struct({ day: CookingDayStateSchema.fields.day }));

/** Calls a cooking tool that must succeed and returns the day it answers with. */
async function saved(token: string, name: string, args: JsonBody) {
  const result = await tool(token, name, args);

  if (!("data" in result)) throw new Error(`${name}: ${result.refused}`);
  const { day } = decodeSaved(result.data);

  if (!day) throw new Error(`${name}: no cooking day`);

  return day;
}

const secret = `whsec_${randomBytes(32).toString("base64")}`;

const subscribe = (token: string, date: string, more: { readonly [key: string]: JsonBody } = {}) =>
  rpc(token, "events/subscribe", {
    name: "cooking_day.changed",
    arguments: { date },
    delivery: { mode: "webhook", url: hookUrl, secret },
    ttlMs: 86_400_000,
    ...more,
  });

const Forecast = Schema.Struct({
  overview: Schema.Struct({ forecast: Schema.Array(Schema.Struct({ lateMinutes: Schema.Number })) }),
});

const Subscribed = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, refreshBefore: Schema.String, cursor: Schema.String }),
);

const Delivered = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      eventId: Schema.String,
      name: Schema.Literal("cooking_day.changed"),
      timestamp: Schema.String,
      cursor: Schema.String,
      data: Schema.Struct({
        type: Schema.String,
        dayId: Schema.String,
        date: Schema.String,
        revision: Schema.String,
        sequence: Schema.Number,
        taskId: Schema.NullOr(Schema.String),
        timerId: Schema.optionalKey(Schema.String),
        timerVersion: Schema.optionalKey(Schema.Number),
        endsAt: Schema.optionalKey(Schema.String),
        previousEndsAt: Schema.optionalKey(Schema.String),
        own: Schema.optionalKey(Schema.Boolean),
      }),
    }),
  ),
);

/** Resolves once the receiver has recorded `count` deliveries; the test timeout bounds a missing one. */
async function waitForDeliveries(count: number) {
  while (deliveries.length < count) await new Promise<void>((resolve) => (delivered = resolve));

  return deliveries.map((delivery) => ({ ...delivery, event: Delivered(delivery.body) }));
}

/** Verifies a delivery the way a Standard Webhooks receiver does, over the raw body. */
function verified(delivery: Delivery) {
  const {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
  } = delivery.headers;

  const expected = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${id}.${timestamp}.${delivery.body}`)
    .digest("base64");

  return signature === `v1,${expected}` && Math.abs(Date.now() / 1000 - Number(timestamp)) < 300;
}

const cron = async () => (await worker.getWorker("mcp")).scheduled({ cron: "* * * * *" });

it("lets an agent read, propose, apply and record through MCP on the day the website shows", async () => {
  const token = await login();
  const listed = await rpc(token, "tools/list");
  const names = "result" in listed ? JSON.stringify(listed.result) : "";

  for (const name of ["get_cooking_day", "propose_cooking_day", "apply_cooking_day", "update_cooking_task"])
    expect(names).toContain(`"name":"${name}"`);

  // One date of list_meals carries what a draft is built from: snapshot, scale, slot, note and revision.
  const revision = await planMeal("salmon", sunday, "Dinner", "One-Pot Salmon and Dill Rice With Peas", 1.5);
  const meals = await tool(token, "list_meals", { start: sunday, end: sunday });
  expect(meals).toMatchObject({
    data: {
      meals: [
        { id: "salmon", revision, scale: 1.5, slot: "Dinner", recipe: { instructions: { length: 3 } } },
      ],
    },
  });
  expect(await tool(token, "get_cooking_day", { date: sunday })).toEqual({
    data: { day: null, overview: null },
  });

  // A proposal computes times and saves nothing.
  const draft = salmonDraft(revision);
  const proposal = await tool(token, "propose_cooking_day", { date: sunday, draft });
  expect(proposal).toMatchObject({
    data: {
      valid: true,
      expectedRevision: null,
      meals: [{ mealId: "salmon", revision }],
      schedule: [{ taskId: "boil", startAt: 1080, startAtLocal: "6:00 PM" }, {}, {}, {}, {}, {}, {}],
    },
  });
  expect(
    decodeState(await (await site("shannon", "GET", `/api/cooking-days/${sunday}`)).json()).day,
  ).toBeNull();

  // Applying it once, however often the request is sent; the website then shows the same day.
  const requestId = randomUUID();
  const apply = { date: sunday, draft, requestId, expectedRevision: null };
  const first = await saved(token, "apply_cooking_day", apply);
  expect((await saved(token, "apply_cooking_day", apply)).sequence).toBe(first.sequence);
  expect((await agenda("shannon", "GET", sunday)).revision).toBe(first.revision);

  // The cook checks a step in Hearth; the agent reads it with what comes next.
  await act("shannon", sunday, "boil", { type: "complete" });
  expect(await tool(token, "get_cooking_day", { date: sunday })).toMatchObject({
    data: {
      day: { tasks: expect.arrayContaining([expect.objectContaining({ id: "boil", done: true })]) },
      overview: {
        progress: { done: 1, total: 9 },
        nextTaskId: "cover",
        checkpoints: expect.arrayContaining([
          expect.objectContaining({ taskId: "cover", latestStartLocal: "6:05 PM" }),
        ]),
      },
    },
  });

  // A suggestion the cook declines is only ever a proposal: the agenda does not move.
  const adjustments = [{ kind: "serve", groupId: "dinner", serveAt: 1125 }];
  const move = await tool(token, "propose_cooking_day", { date: sunday, adjustments });
  const current = await agenda("joe", "GET", sunday);
  expect(move).toMatchObject({ data: { valid: true, expectedRevision: current.revision } });
  expect(move).not.toMatchObject({ data: { changedTaskIds: expect.arrayContaining(["boil"]) } });
  expect(move).toMatchObject({ data: { changedTaskIds: expect.arrayContaining(["cover", "add"]) } });
  expect((await agenda("joe", "GET", sunday)).revision).toBe(current.revision);

  // An approval that arrives after the kitchen moved on is refused and changes nothing.
  const later = await act("shannon", sunday, "measure-rice", { type: "complete" });

  const stale = await tool(token, "apply_cooking_day", {
    date: sunday,
    adjustments,
    requestId: randomUUID(),
    expectedRevision: current.revision,
  });

  expect(stale).toMatchObject({ refused: expect.stringContaining("changed since it was read") });
  expect((await agenda("joe", "GET", sunday)).revision).toBe(later.revision);

  // Read again, approve again: Hearth shows the saved times, and the finished step keeps its place.
  const moved = await saved(token, "apply_cooking_day", {
    date: sunday,
    adjustments,
    requestId: randomUUID(),
    expectedRevision: later.revision,
  });

  expect(clockTimes(moved)).toMatchObject({ boil: 1080, cover: 1100, add: 1110, check: 1118 });
  const shown = await agenda("shannon", "GET", sunday);
  expect(shown.groups).toEqual([{ id: "dinner", label: "Dinner", serveAt: 1125 }]);
  expect(clockTimes(shown)).toEqual(clockTimes(moved));

  // A timer started remotely is the same shared timer; a time that cannot be met names its constraint.
  expect(
    await tool(token, "update_cooking_task", {
      date: sunday,
      taskId: "cover",
      mealId: "soup",
      requestId: randomUUID(),
      action: { type: "startTimer" },
    }),
  ).toMatchObject({ refused: expect.stringContaining("agenda changed") });

  const timed = await saved(token, "update_cooking_task", {
    date: sunday,
    taskId: "cover",
    mealId: "salmon",
    requestId: randomUUID(),
    action: { type: "startTimer" },
  });

  const timer = stepsOf(timed).find((task) => task.id === "cover")?.timer;
  expect(stepsOf(await agenda("joe", "GET", sunday)).find((task) => task.id === "cover")?.timer).toEqual(
    timer,
  );
  expect(
    await tool(token, "propose_cooking_day", {
      date: sunday,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 10 }],
    }),
  ).toMatchObject({
    data: { valid: false, problems: [expect.stringContaining("would have to start the day before")] },
  });

  // A draft made from a meal that was edited since is refused.
  await planMeal("salmon-2", sunday, "Dinner", "Second dinner");

  const edited = await tool(token, "apply_cooking_day", {
    date: sunday,
    draft: { ...draft, dishes: [{ ...draft.dishes[0], revision: "0".repeat(32) }] },
    requestId: randomUUID(),
    expectedRevision: timed.revision,
  });

  expect(edited).toMatchObject({ refused: expect.stringContaining("changed since it was read") });
  expect((await agenda("joe", "GET", sunday)).revision).toBe(timed.revision);
});

it("delivers one day's changes to its subscriber: signed, in order, once, and only that day", async () => {
  const token = await login();
  const db = await worker.getD1Database("DB", "mcp");
  const monday = "2026-12-14";

  // A household grant is offered cooking events and nothing of Marcus's.
  const discover = await rpc(token, "server/discover");
  expect(JSON.stringify(discover)).toContain("io.modelcontextprotocol/events");
  const types = await rpc(token, "events/list");
  expect(JSON.stringify(types)).toContain('"name":"cooking_day.changed"');
  expect(JSON.stringify(types)).not.toContain("support.message");

  const support = await rpc(token, "events/subscribe", {
    name: "support.message",
    arguments: {},
    delivery: { mode: "webhook", url: hookUrl, secret },
  });

  expect("error" in support && support.error.code).toBe(-32024);

  // Only the harness's own webhook route can be named, and only for a real date.
  const elsewhere = await rpc(token, "events/subscribe", {
    name: "cooking_day.changed",
    arguments: { date: sunday },
    delivery: { mode: "webhook", url: "https://elsewhere.example.com/api/plugin-triggers/x", secret },
  });

  expect("error" in elsewhere && elsewhere.error.message).toContain("not an endpoint");
  const undated = await subscribe(token, "2026-02-30");
  expect("error" in undated && undated.error.message).toContain("YYYY-MM-DD");

  // Subscribing comes before reading, so it works before the day has an agenda.
  const subscribed = await subscribe(token, sunday);

  if (!("result" in subscribed)) throw new Error(JSON.stringify(subscribed));
  const subscription = Subscribed(subscribed.result);
  expect(subscription.cursor).toBe("0");

  await setUpSalmon();
  const [setup] = await waitForDeliveries(1);
  expect(verified(setup)).toBe(true);
  expect(setup.headers["x-mcp-subscription-id"]).toBe(subscription.id);
  // Marcus's Access credentials never travel to a harness.
  expect(Object.keys(setup.headers).join()).not.toContain("cf-access");
  // A delivery's cursor is the position safely behind it: everything up to there has been delivered.
  expect(setup.event).toMatchObject({
    cursor: "0",
    data: { type: "schedule.changed", date: sunday, sequence: 1 },
  });

  // Another day's changes go nowhere.
  const other = await planMeal("monday-salmon", monday, "Dinner", "Monday salmon");
  const draft = salmonDraft(other);
  await agenda("joe", "PUT", monday, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      ...draft,
      dishes: [{ ...draft.dishes[0], mealId: "monday-salmon" }],
      tasks: draft.tasks.map((task) => ({ ...task, mealId: "monday-salmon" })),
    },
  });
  await act("joe", monday, "boil", { type: "complete" });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM cooking_events").first("n")).toBe(3);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM cooking_event_outbox").first("n")).toBe(1);

  // A check, its undo, a timer and its extension arrive as what they are.
  await act("joe", sunday, "boil", { type: "complete" });
  await waitForDeliveries(2);
  await act("joe", sunday, "boil", { type: "uncheck" });
  await waitForDeliveries(3);
  const started = await act("joe", sunday, "cover", { type: "startTimer" });
  await waitForDeliveries(4);
  const timer = timerOf(started, "cover");
  const extended = await act("joe", sunday, "cover", { type: "extendTimer", minutes: 1, ...shown(timer) });
  const firstFive = await waitForDeliveries(5);
  expect(firstFive.map(({ event }) => [event.data.sequence, event.data.type, event.data.taskId])).toEqual([
    [1, "schedule.changed", null],
    [2, "task.completed", "boil"],
    [3, "task.unchecked", "boil"],
    [4, "timer.started", "cover"],
    [5, "timer.extended", "cover"],
  ]);
  expect(firstFive[4].event.data).toMatchObject({
    revision: extended.revision,
    timerId: timer.id,
    timerVersion: 2,
    previousEndsAt: new Date(timer.endsAt).toISOString(),
    endsAt: new Date(timer.endsAt + 60_000).toISOString(),
  });
  expect(new Set(firstFive.map(({ event }) => event.eventId)).size).toBe(5);
  expect(firstFive.every(verified)).toBe(true);

  // The server ends timers, with nobody reading the day. The deadline the extension replaced ends nothing.
  await cron();
  expect(await eventTypes()).not.toContain("timer.ended");
  await db
    .prepare("UPDATE cooking_timers SET ends_at=? WHERE id=?")
    .bind(Date.now() - 1000, timer.id)
    .run();
  await cron();
  const [, , , , , ended] = await waitForDeliveries(6);
  expect(ended.event.data).toMatchObject({
    type: "timer.ended",
    taskId: "cover",
    timerId: timer.id,
    timerVersion: 2,
  });
  // It ends once, however often the sweep runs.
  await cron();
  await cron();
  expect((await eventTypes()).filter((type) => type === "timer.ended")).toHaveLength(1);

  // A canceled timer is reported as canceled and can never end afterwards.
  const adding = timerOf(await act("joe", sunday, "add", { type: "startTimer" }), "add");
  await waitForDeliveries(7);
  await act("joe", sunday, "add", { type: "stopTimer", ...shown(adding) });
  const [, , , , , , , canceled] = await waitForDeliveries(8);
  expect(canceled.event.data).toMatchObject({ type: "timer.canceled", taskId: "add" });
  await db.prepare("UPDATE cooking_timers SET ends_at=0 WHERE task_id='add'").run();
  await cron();
  expect((await eventTypes()).filter((type) => type === "timer.ended")).toHaveLength(1);

  // A failed delivery is retried with the same webhook-id and event ID, so the receiver can drop a repeat.
  hookStatus = 503;
  await act("joe", sunday, "season", { type: "complete" });
  const [, , , , , , , , failed] = await waitForDeliveries(9);
  await waitForRetry(db, "cooking_event_outbox", failed.headers["webhook-id"]);
  hookStatus = 200;
  await db.prepare("UPDATE cooking_event_outbox SET next_attempt_at=0 WHERE state='pending'").run();
  await cron();
  const [, , , , , , , , , retried] = await waitForDeliveries(10);
  expect(retried.headers["webhook-id"]).toBe(failed.headers["webhook-id"]);
  expect(retried.event.eventId).toBe(failed.event.eventId);
  expect(verified(retried)).toBe(true);
  await cron();
  expect(deliveries).toHaveLength(10);

  // Renewing a live subscription keeps its ID and reports that deliveries are arriving.
  const renewed = await subscribe(token, sunday, { cursor: "0" });
  expect(renewed).toMatchObject({
    result: { id: subscription.id, cursor: "9", deliveryStatus: { active: true, lastError: null } },
  });
  await cron();
  expect(deliveries).toHaveLength(10);

  // After a lapse the harness resubscribes with its cursor and is sent exactly what it missed.
  await db.prepare("UPDATE event_subscriptions SET expires_at=1").run();
  await act("joe", sunday, "yogurt", { type: "complete" });
  await cron();
  expect(deliveries).toHaveLength(10);
  expect(await subscribe(token, sunday, { cursor: "9" })).toMatchObject({ result: { id: subscription.id } });
  const [, , , , , , , , , , missed] = await waitForDeliveries(11);
  expect(missed.event).toMatchObject({
    cursor: "9",
    data: { type: "task.completed", taskId: "yogurt", sequence: 10 },
  });

  // A harness read writes nothing: a timer past its deadline reads as ended before anything has recorded it.
  const restarted = timerOf(await act("joe", sunday, "add", { type: "startTimer" }), "add");
  await waitForDeliveries(12);
  await db
    .prepare("UPDATE cooking_timers SET ends_at=? WHERE id=?")
    .bind(Date.now() - 1000, restarted.id)
    .run();
  const eventsBefore = await db.prepare("SELECT COUNT(*) AS n FROM cooking_events").first("n");
  expect(await tool(token, "get_cooking_day", { date: sunday })).toMatchObject({
    data: {
      overview: {
        deadlines: expect.arrayContaining([
          expect.objectContaining({ taskId: "add", timerId: restarted.id, status: "ended" }),
        ]),
      },
    },
  });
  expect(await db.prepare("SELECT COUNT(*) AS n FROM cooking_events").first("n")).toBe(eventsBefore);
  expect(
    await db.prepare("SELECT status FROM cooking_timers WHERE id=?").bind(restarted.id).first("status"),
  ).toBe("running");
  // The website's read ends it and tells the subscriber, without waiting for the sweep.
  expect(timerOf(await agenda("joe", "GET", sunday), "add").status).toBe("ended");
  const readEnded = (await waitForDeliveries(13))[12];
  expect(readEnded.event.data).toMatchObject({ type: "timer.ended", taskId: "add", timerId: restarted.id });

  // Stopping ends deliveries; the agenda carries on without a subscriber.
  const stopped = await rpc(token, "events/unsubscribe", {
    name: "cooking_day.changed",
    arguments: { date: sunday },
    delivery: { url: hookUrl },
  });

  expect("result" in stopped).toBe(true);
  const after = await act("shannon", sunday, "check", { type: "complete" });
  expect(after.tasks.find((task) => task.id === "check")?.done).toBe(true);
  await cron();
  expect(deliveries).toHaveLength(13);
  expect(await db.prepare("SELECT COUNT(*) AS n FROM cooking_event_outbox").first("n")).toBe(0);
}, 30000);

it.each(["success", "exhausted failure", "lease takeover"])(
  "ignores a late cooking answer: %s",
  async (scenario) => {
    const token = await login();
    await setUpSalmon();
    await subscribe(token, sunday);
    hookStatus = 503;
    await act("joe", sunday, "boil", { type: "complete" });
    await lateAnswer(worker, "cooking_event_outbox", scenario, {
      hold(answer, gate) {
        hookStatus = answer;
        hookGate = gate;
      },
      receive: async (n) => (await waitForDeliveries(n))[n - 1].headers["webhook-id"],
      async replace() {
        expect(
          await rpc(token, "events/unsubscribe", {
            name: "cooking_day.changed",
            arguments: { date: sunday },
            delivery: { url: hookUrl },
          }),
        ).toMatchObject({ result: {} });
        expect(await subscribe(token, sunday, { cursor: "1" })).toMatchObject({ result: { cursor: "1" } });
      },
    });
  },
);

it("delivers a day's changes oldest first through a failed delivery and overlapping sends", async () => {
  const token = await login();
  await setUpSalmon();
  const db = await worker.getD1Database("DB", "mcp");
  expect("result" in (await subscribe(token, sunday))).toBe(true);

  // The harness is slow and then fails; two more changes land while that first send is still in flight.
  hookStatus = 503;
  const release = holdResponse();
  await act("joe", sunday, "boil", { type: "complete" });
  const [failed] = await waitForDeliveries(1);
  hookStatus = 200;
  await act("joe", sunday, "season", { type: "complete" });
  await act("joe", sunday, "yogurt", { type: "complete" });
  release();
  await waitForRetry(db, "cooking_event_outbox", failed.headers["webhook-id"]);

  // The later changes wait behind the one that failed, however often delivery runs.
  await cron();
  expect(deliveries.map((delivery) => Delivered(delivery.body).data.sequence)).toEqual([2]);

  // Once the retry is due, overlapping runs send each change once, oldest first.
  await db.prepare("UPDATE cooking_event_outbox SET next_attempt_at=0 WHERE state='pending'").run();
  await Promise.all([cron(), cron(), cron()]);
  const all = await waitForDeliveries(4);
  expect(all.map(({ event }) => [event.data.sequence, event.data.taskId])).toEqual([
    [2, "boil"],
    [2, "boil"],
    [3, "season"],
    [4, "yogurt"],
  ]);
  expect(all[1].headers["webhook-id"]).toBe(all[0].headers["webhook-id"]);
  expect(all.every(verified)).toBe(true);
  await cron();
  expect(deliveries).toHaveLength(4);
}, 30000);

it("keeps a running timer binding after its step is checked off", async () => {
  const { timeZone, today, nowMinute, minuteOf } = noonKitchen();
  const token = await login();
  await setUpSalmon(today, timeZone, nowMinute + 120);
  await act("joe", today, "boil", { type: "complete" });
  const timer = timerOf(await act("joe", today, "cover", { type: "startTimer", minutes: 45 }), "cover");

  // The cook checks the step off once the pot is covered; the rice still needs its 45 minutes.
  const checked = await act("joe", today, "cover", { type: "complete" });
  expect(timerOf(checked, "cover")).toEqual(timer);

  // Adding the salmon (8), checking (2) and plating (5) follow the timer, so dinner is 15 minutes after it.
  expect(await tool(token, "get_cooking_day", { date: today })).toMatchObject({
    data: {
      overview: {
        forecast: [{ earliestLocal: clock(Math.ceil(minuteOf(timer.endsAt) + 15)), lateMinutes: 0 }],
      },
    },
  });

  // Forty minutes from now fits the steps that are still open, but not the wait that is still running.
  const blocked = await refusal(
    await site("joe", "POST", `/api/cooking-days/${today}/adjustments`, {
      requestId: randomUUID(),
      expectedRevision: checked.revision,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt: nowMinute + 40 }],
    }),
  );

  expect(blocked.status).toBe(400);
  expect(blocked.error).toContain("timer runs until");
  expect((await agenda("joe", "GET", today)).groups[0].serveAt).toBe(nowMinute + 120);
});

it("lists an untimed step before the timed steps that wait on it", async () => {
  const token = await login();
  const revision = await planMeal("salmon", sunday, "Dinner", "One-Pot Salmon and Dill Rice With Peas");
  const draft = salmonDraft(revision);

  // Nobody said how long the rice takes, so it has no clock time; adding the salmon still waits on it.
  await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      ...draft,
      tasks: draft.tasks.map((task) => (task.id === "cover" ? { ...task, minutes: null } : task)),
    },
  });

  for (const id of ["boil", "season", "yogurt"]) await act("joe", sunday, id, { type: "complete" });

  expect(await tool(token, "get_cooking_day", { date: sunday })).toMatchObject({
    data: { overview: { nextTaskId: "cover" } },
  });

  // Once the rice is done, the step that waited on it is next.
  await act("joe", sunday, "cover", { type: "complete" });
  expect(await tool(token, "get_cooking_day", { date: sunday })).toMatchObject({
    data: { overview: { nextTaskId: "add" } },
  });
});

it("aims a timer's extension or stop at the timer the device was showing", async () => {
  await setUpSalmon();
  const first = timerOf(await act("joe", sunday, "cover", { type: "startTimer" }), "cover");

  // Shannon cancels it and starts the rice again before Joe's screen catches up.
  await act("shannon", sunday, "cover", { type: "stopTimer", ...shown(first) });
  const second = timerOf(await act("shannon", sunday, "cover", { type: "startTimer" }), "cover");
  expect(second.id).not.toBe(first.id);

  const send = (action: JsonBody) =>
    site("joe", "POST", `/api/cooking-days/${sunday}/tasks/cover`, { requestId: randomUUID(), action });

  // Joe's taps were aimed at the first timer, so neither touches its replacement.
  for (const action of [
    { type: "stopTimer", ...shown(first) },
    { type: "extendTimer", minutes: 5, ...shown(first) },
  ]) {
    const stale = await refusal(await send(action));
    expect(stale.status).toBe(409);
    expect(stale.error).toContain("nothing was changed");
  }

  expect(timerOf(await agenda("joe", "GET", sunday), "cover")).toEqual(second);

  // An extension Joe has not seen yet voids a stop aimed at the earlier deadline.
  const extended = timerOf(
    await act("shannon", sunday, "cover", { type: "extendTimer", minutes: 1, ...shown(second) }),
    "cover",
  );

  expect((await refusal(await send({ type: "stopTimer", ...shown(second) }))).status).toBe(409);
  expect(timerOf(await agenda("joe", "GET", sunday), "cover")).toEqual(extended);

  // An extension or stop that names no timer is refused before it can reach one.
  expect((await send({ type: "stopTimer" })).status).toBe(400);
  expect((await send({ type: "extendTimer", minutes: 1 })).status).toBe(400);
  expect(timerOf(await agenda("joe", "GET", sunday), "cover")).toEqual(extended);
});

it("refuses a new draft that would drop a live timer or hand a task's progress to another dish", async () => {
  const token = await login();
  const day = await setUpSalmon();
  const draft = salmonDraft(day.dishes[0].revision);
  const timer = timerOf(await act("joe", sunday, "cover", { type: "startTimer" }), "cover");
  const done = await act("joe", sunday, "boil", { type: "complete" });

  const apply = (body: JsonBody, expectedRevision: string) =>
    site("joe", "PUT", `/api/cooking-days/${sunday}`, {
      requestId: randomUUID(),
      expectedRevision,
      draft: body,
    });

  // Dropping the step would delete its running countdown without anyone canceling it.
  const without = {
    ...draft,
    tasks: draft.tasks
      .filter((task) => task.id !== "cover")
      .map((task) =>
        "after" in task ? { ...task, after: task.after.filter((id) => id !== "cover") } : task,
      ),
  };

  const dropped = await refusal(await apply(without, done.revision));
  expect(dropped.status).toBe(400);
  expect(dropped.error).toContain("“Cover and cook on low” has a timer");
  expect(await tool(token, "propose_cooking_day", { date: sunday, draft: without })).toMatchObject({
    data: { valid: false, problems: [expect.stringContaining("has a timer")] },
  });

  // Reusing a finished task's ID for another dish would mark that dish's step done.
  const soup = await planMeal("soup", sunday, "Dinner", "Tortilla soup");

  const reused = {
    ...draft,
    dishes: [...draft.dishes, { mealId: "soup", revision: soup, title: "Tortilla soup", groupId: "dinner" }],
    tasks: draft.tasks.map((task) =>
      task.id === "boil" ? { ...task, mealId: "soup", title: "Simmer the soup" } : task,
    ),
  };

  const transferred = await refusal(await apply(reused, done.revision));
  expect(transferred.status).toBe(400);
  expect(transferred.error).toContain("its own ID");

  // Nothing changed: the timer runs and the check stays with the salmon.
  const kept = await agenda("joe", "GET", sunday);
  expect(kept.revision).toBe(done.revision);
  expect(timerOf(kept, "cover")).toEqual(timer);
  expect(await eventTypes()).toEqual(["schedule.changed", "timer.started", "task.completed"]);

  // Canceling the timer is the cook's explicit answer; the same draft then applies and keeps the check.
  const stopped = await act("joe", sunday, "cover", { type: "stopTimer", ...shown(timer) });
  const applied = await apply(without, stopped.revision);
  expect(applied.status, await applied.clone().text()).toBe(200);
  const after = await agenda("joe", "GET", sunday);
  expect(after.tasks.some((task) => task.id === "cover")).toBe(false);
  expect(after.tasks.find((task) => task.id === "boil")?.done).toBe(true);
});

it("places clock times on the wall clock on the days the clocks change", async () => {
  const token = await login();

  // 6:25 PM in New York is 22:25 UTC once daylight time has begun and 23:25 UTC once it has ended.
  for (const [date, latestStart] of [
    ["2027-03-14", "2027-03-14T22:25:00.000Z"],
    ["2027-11-07", "2027-11-07T23:25:00.000Z"],
  ]) {
    const mealId = `salmon-${date}`;
    const draft = salmonDraft(await planMeal(mealId, date, "Dinner", "Salmon and dill rice"));

    await agenda("joe", "PUT", date, {
      requestId: randomUUID(),
      expectedRevision: null,
      draft: {
        ...draft,
        dishes: [{ ...draft.dishes[0], mealId }],
        tasks: draft.tasks.map((task) => ({ ...task, mealId })),
      },
    });

    // A countdown started today ends at a New York time of day, whichever offset the cooking date has.
    const timer = timerOf(await act("joe", date, "cover", { type: "startTimer" }), "cover");

    const endsAtLocal = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      hour: "numeric",
      minute: "2-digit",
    })
      .format(timer.endsAt)
      .replace(/\s/gu, " ");

    expect(await tool(token, "get_cooking_day", { date }), date).toMatchObject({
      data: {
        overview: {
          deadlines: [{ taskId: "cover", endsAtLocal }],
          checkpoints: expect.arrayContaining([
            expect.objectContaining({ taskId: "fluff", latestStart, latestStartLocal: "6:25 PM" }),
          ]),
        },
      },
    });
  }
});

it("lists every open step's latest start for a harness, however many are already overdue", async () => {
  const { timeZone, today, nowMinute } = noonKitchen();
  const token = await login();
  const revision = await planMeal("salmon", today, "Dinner", "One-Pot Salmon and Dill Rice With Peas");
  const pinned = (id: string, startAt: number) => step(id, `Step ${id}`, 1, [], { startAt });

  await agenda("joe", "PUT", today, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      timeZone,
      groups: [{ id: "dinner", label: "Dinner", serveAt: nowMinute + 120 }],
      dishes: [{ mealId: "salmon", revision, title: "Salmon", groupId: "dinner" }],
      tasks: [
        ...Array.from({ length: 14 }, (_, index) => pinned(`late-${index}`, nowMinute - 60 + index)),
        ...Array.from({ length: 3 }, (_, index) => pinned(`later-${index}`, nowMinute + 60 + index)),
      ],
    },
  });

  const read = await tool(token, "get_cooking_day", { date: today });

  if (!("data" in read)) throw new Error(read.refused);

  const { overview } = Schema.decodeUnknownSync(
    Schema.Struct({
      overview: Schema.Struct({
        checkpoints: Schema.Array(Schema.Struct({ taskId: Schema.String, overdue: Schema.Boolean })),
      }),
    }),
  )(read.data);

  expect(overview.checkpoints.filter((point) => !point.overdue).map((point) => point.taskId)).toEqual([
    "later-0",
    "later-1",
    "later-2",
  ]);
  expect(overview.checkpoints.filter((point) => point.overdue)).toHaveLength(14);
});

it("applies one replay cutoff to fresh and lapsed cooking subscriptions", async () => {
  const token = await login();
  const db = await worker.getD1Database("DB", "mcp");
  await setUpSalmon();

  for (const task of ["boil", "season", "yogurt"]) await act("joe", sunday, task, { type: "complete" });
  await db.prepare("UPDATE cooking_events SET occurred_at=1577836800000 WHERE seq<=2").run();
  await checkReplay(db, "cooking_event_outbox", (maxAgeMs) =>
    subscribe(token, sunday, { cursor: "0", ...(maxAgeMs !== undefined && { maxAgeMs }) }),
  );
});

it("delivers cooking changes only to a callback on a named host and under its path", async () => {
  const token = await login();
  const db = await worker.getD1Database("DB", "mcp");

  // Each of these begins with a configured prefix as text, and is another host or another route once parsed.
  for (const url of [
    "https://bare.example.com.evil.example/hook",
    "https://bare.example.com@evil.example/hook",
    "https://harness.example.com/api/plugin-triggers/../../other",
    "https://harness.example.com/api/plugin-triggers/%2e%2e/%2e%2e/other",
    "https://user:secret@harness.example.com/api/plugin-triggers/abcd1234/capability",
    // A receiver may read an encoded slash or backslash as a path separator, and a query has no use here.
    "https://harness.example.com/api/plugin-triggers/a%2F..%2F..%2Fadmin",
    "https://harness.example.com/api/plugin-triggers/a%5c..%5cadmin",
    `${hookUrl}?to=elsewhere`,
    // Marcus's endpoint takes support messages; a household grant cannot aim a day's changes at it.
    marcusUrl,
  ]) {
    const refused = await rpc(token, "events/subscribe", {
      name: "cooking_day.changed",
      arguments: { date: sunday },
      delivery: { mode: "webhook", url, secret },
    });

    expect("error" in refused && refused.error.message, url).toContain("not an endpoint");
  }

  const plain = await rpc(token, "events/subscribe", {
    name: "cooking_day.changed",
    arguments: { date: sunday },
    delivery: { mode: "webhook", url: hookUrl.replace("https:", "http:"), secret },
  });

  expect("error" in plain && plain.error.message).toContain("https");
  expect(await db.prepare("SELECT COUNT(*) AS n FROM event_subscriptions").first("n")).toBe(0);

  // The route itself, and a path under the bare host, are accepted.
  const route = await subscribe(token, sunday);

  if (!("result" in route)) throw new Error(JSON.stringify(route));

  const to = (url: string, date = sunday) =>
    rpc(token, "events/subscribe", {
      name: "cooking_day.changed",
      arguments: { date },
      delivery: { mode: "webhook", url, secret },
    });

  expect("result" in (await to("https://bare.example.com/hook"))).toBe(true);

  // A fragment is never sent, so the same address with one is the same subscription.
  const spelled = await to(`${hookUrl}#again`);
  expect("result" in spelled && Subscribed(spelled.result).id).toBe(Subscribed(route.result).id);

  const count = () => db.prepare("SELECT COUNT(*) AS n FROM event_subscriptions").first("n");
  expect(await count()).toBe(2);

  // One grant holds at most five subscriptions to one day; renewing one of them and another day are fine.
  for (const name of ["a", "b"])
    expect("result" in (await to(`https://bare.example.com/${name}`))).toBe(true);

  // Let the other registration take the last slot after any preflight reads, just before the write batch.
  const principal = await db
    .prepare("SELECT principal FROM event_subscriptions LIMIT 1")
    .first<string>("principal");

  if (!principal) throw new Error("Missing subscription principal");

  const { racingDb, trace } = interceptWrite(db, "event_subscriptions", {
    async before() {
      expect("result" in (await to("https://bare.example.com/c"))).toBe(true);
    },
  });

  const mcp = recipeMcp(
    racingDb,
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    {
      household: true,
      cooking: {
        principal,
        env: { COOKING_WEBHOOK_PREFIXES: "https://bare.example.com" },
        delivered: () => {},
      },
    },
  );

  const race = await mcp.fetch(
    new Request(
      `${mcpOrigin}/mcp`,
      rpcInit(token, "events/subscribe", {
        name: "cooking_day.changed",
        arguments: { date: sunday },
        delivery: { mode: "webhook", url: "https://bare.example.com/d", secret },
      }),
    ),
  );

  expect(trace).toEqual(["before", "committed", "answered"]);
  expect.soft(await count()).toBe(5);
  expect(await race.json()).toMatchObject({
    error: { message: expect.stringContaining("already has 5 subscriptions") },
  });
  const sixth = await to("https://bare.example.com/e");
  expect("error" in sixth && sixth.error.message).toContain("already has 5 subscriptions");
  expect("result" in (await to("https://bare.example.com/a"))).toBe(true);
  expect("result" in (await to("https://bare.example.com/d", "2026-12-14"))).toBe(true);
  expect(await count()).toBe(6);
});

it("refuses a request ID that was already used for a different change", async () => {
  const token = await login();
  const day = await setUpSalmon();
  const requestId = randomUUID();

  // The same change sent twice applies once and answers the same way.
  const first = await act("joe", sunday, "boil", { type: "complete" }, requestId);
  expect((await act("joe", sunday, "boil", { type: "complete" }, requestId)).revision).toBe(first.revision);

  // The same ID on another task, another action, another kind of write or another day is not that change.
  const path = `/api/cooking-days/${sunday}`;

  const reused = [
    await site("joe", "POST", `${path}/tasks/season`, { requestId, action: { type: "complete" } }),
    await site("joe", "POST", `${path}/tasks/boil`, { requestId, action: { type: "uncheck" } }),
    await site("joe", "POST", `${path}/adjustments`, {
      requestId,
      expectedRevision: first.revision,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 1125 }],
    }),
    await site("joe", "PUT", "/api/cooking-days/2026-12-14", {
      requestId,
      expectedRevision: null,
      draft: salmonDraft(day.dishes[0].revision),
    }),
  ];

  for (const response of reused) {
    const { status, error } = await refusal(response);
    expect(status).toBe(409);
    expect(error).toContain("already used for a different cooking change");
  }

  expect(
    await tool(token, "update_cooking_task", {
      date: sunday,
      taskId: "yogurt",
      requestId,
      action: { type: "complete" },
    }),
  ).toMatchObject({
    refused: expect.stringContaining("already used for a different cooking change"),
  });

  // Nothing but the first change happened.
  const after = await agenda("joe", "GET", sunday);
  expect(after.revision).toBe(first.revision);
  expect(after.tasks.filter((task) => task.done).map((task) => task.id)).toEqual(["boil"]);
  expect(await eventTypes()).toEqual(["schedule.changed", "task.completed"]);

  // A resend is the same change however it is spelled: with its defaults written out, in another key order.
  const draft = salmonDraft(day.dishes[0].revision);
  const again = { requestId: randomUUID(), expectedRevision: first.revision };
  const replanned = await agenda("joe", "PUT", sunday, { ...again, draft });

  const resent = await agenda("joe", "PUT", sunday, {
    draft: {
      ...draft,
      tasks: draft.tasks.map((task) =>
        task.kind === "step"
          ? { startAt: null, timerMinutes: null, ovenF: null, bufferMinutes: 0, ...task }
          : task,
      ),
    },
    ...again,
  });

  expect(resent.revision).toBe(replanned.revision);

  // Checking a step that is already checked changes nothing, and its ID is spent all the same.
  const noop = randomUUID();
  expect((await act("joe", sunday, "boil", { type: "complete" }, noop)).revision).toBe(replanned.revision);

  const spent = await refusal(
    await site("joe", "POST", `${path}/tasks/season`, { requestId: noop, action: { type: "complete" } }),
  );

  expect(spent.status).toBe(409);
  expect(spent.error).toContain("already used for a different cooking change");
  expect((await act("joe", sunday, "boil", { type: "complete" }, noop)).revision).toBe(replanned.revision);
  expect(await eventTypes()).toEqual(["schedule.changed", "task.completed", "schedule.changed"]);
});

it("counts an ended timer's time as spent when it forecasts the meal", async () => {
  const { timeZone, today, nowMinute } = noonKitchen();
  const token = await login();
  const db = await worker.getD1Database("DB", "mcp");

  // Dinner is due in five minutes, so the forecast is late by whatever work is still ahead.
  await setUpSalmon(today, timeZone, nowMinute + 5);

  for (const id of ["boil", "season", "yogurt"]) await act("joe", today, id, { type: "complete" });
  const timer = timerOf(await act("joe", today, "cover", { type: "startTimer" }), "cover");

  const late = async () => {
    const read = await tool(token, "get_cooking_day", { date: today });
    const overview = "data" in read ? Schema.decodeUnknownSync(Forecast)(read.data).overview : null;

    return overview?.forecast[0]?.lateMinutes ?? Number.NaN;
  };

  // Ten minutes of rice still to run, then adding the salmon (8), checking (2) and plating (5): 25 - 5.
  const running = await late();
  expect(running).toBeGreaterThanOrEqual(19);
  expect(running).toBeLessThanOrEqual(21);

  // The rice timer ends and the cook has not ticked the step yet. Its ten minutes are behind them, not ahead.
  const deadline = Date.now() - 1000;
  await db.prepare("UPDATE cooking_timers SET ends_at=? WHERE id=?").bind(deadline, timer.id).run();
  await cron();
  expect(timerOf(await agenda("joe", "GET", today), "cover").status).toBe("ended");
  const ended = await late();
  expect(ended).toBeGreaterThanOrEqual(9);
  expect(ended).toBeLessThanOrEqual(11);

  // Dismissing the ended timer before ticking the step does not put those ten minutes back.
  const dismissed = await act("joe", today, "cover", { type: "stopTimer", ...shown(timer) });
  expect(stepsOf(dismissed).find((task) => task.id === "cover")).toMatchObject({
    done: false,
    timer: null,
    timedOutAt: deadline,
  });
  const acknowledged = await late();
  expect(acknowledged).toBeGreaterThanOrEqual(9);
  expect(acknowledged).toBeLessThanOrEqual(11);

  // The next timer has just run out and nothing has recorded that yet. A proposal made now can still be
  // applied: saving it does not end the timer first and change the revision the proposal named.
  const next = timerOf(await act("joe", today, "add", { type: "startTimer" }), "add");
  await db
    .prepare("UPDATE cooking_timers SET ends_at=? WHERE id=?")
    .bind(Date.now() - 1000, next.id)
    .run();
  const adjustments = [{ kind: "serve", groupId: "dinner", serveAt: nowMinute + 60 }];
  const proposal = await tool(token, "propose_cooking_day", { date: today, adjustments });

  if (!("data" in proposal)) throw new Error(proposal.refused);

  const { valid, expectedRevision } = Schema.decodeUnknownSync(
    Schema.Struct({ valid: Schema.Boolean, expectedRevision: Schema.String }),
  )(proposal.data);

  expect(valid).toBe(true);

  const moved = await saved(token, "apply_cooking_day", {
    date: today,
    adjustments,
    requestId: randomUUID(),
    expectedRevision,
  });

  expect(moved.groups).toMatchObject([{ id: "dinner", serveAt: nowMinute + 60 }]);
  expect((await eventTypes()).slice(-2)).toEqual(["timer.started", "schedule.changed"]);
});

it("holds a moved step to what it waits on through an untimed step, and counts an untimed step's rest", async () => {
  const revision = await planMeal("salmon", sunday, "Dinner", "One-Pot Salmon and Dill Rice With Peas");
  const draft = salmonDraft(revision);

  // The rice has no duration but rests five minutes before the salmon goes in at 6:15 PM.
  const day = await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      ...draft,
      tasks: draft.tasks.map((task) =>
        task.id === "cover" ? { ...task, minutes: null, bufferMinutes: 5 } : task,
      ),
    },
  });

  // Boiling takes 5 minutes and the rest another 5, so it starts at 6:05 PM, not 6:10.
  expect(clockTimes(day)).toMatchObject({ boil: 1085, cover: null, add: 1095 });

  // 6:08 PM leaves the boil its five minutes before the salmon, but not the rice's rest after it.
  for (const [startAt, problem] of [
    [1088, "and the untimed steps after it need 10 minutes before “Add peas and salmon”"],
    [1100, "before “Add peas and salmon”"],
  ] as const) {
    const moved = await refusal(
      await site("joe", "POST", `/api/cooking-days/${sunday}/adjustments`, {
        requestId: randomUUID(),
        expectedRevision: day.revision,
        adjustments: [{ kind: "step", taskId: "boil", startAt }],
      }),
    );

    expect(moved.status).toBe(400);
    expect(moved.error).toContain(problem);
  }

  // Earlier is fine, and what is saved is a schedule the planner itself accepts.
  const earlier = await agenda("joe", "POST", `${sunday}/adjustments`, {
    requestId: randomUUID(),
    expectedRevision: day.revision,
    adjustments: [{ kind: "step", taskId: "boil", startAt: 1080 }],
  });

  expect(clockTimes(earlier)).toMatchObject({ boil: 1080, add: 1095 });
});

async function privateSoup(id: string, count: number, instructions: string[]) {
  const recipe = {
    id,
    title: "Private soup",
    description: "",
    minutes: 10,
    servings: 2,
    category: "",
    photo: "",
    source: "",
    ingredients: Array.from({ length: count }, (_, i) => ({
      name: `herb ${i + 1}`,
      quantity: 1.5,
      unit: "tsp",
    })),
    instructions,
  };

  const response = await site("joe", "PUT", "/api/meals", {
    id,
    recipeId: null,
    recipe,
    date: sunday,
    slot: "Dinner",
    scale: 2,
    note: "",
    expectedRevision: null,
  });

  expect(response.status).toBe(200);
}

it.each(["setup", "reconciliation"])("keeps private meal steps complete at %s", async (stage) => {
  const existing = stage === "reconciliation" ? await setUpSalmon() : null;
  const day = existing && (await act("joe", sunday, "boil", { type: "complete" }));

  const sizes = [
    [40, 4000],
    [41, 4001],
    [100, 10000],
  ];

  for (const [count, length] of sizes)
    await privateSoup(`soup-${count}`, count, [
      "Stir. ".padEnd(length - 11, "x") + "until done.",
      "Serve hot.",
    ]);

  const meals = (await household()).meals;
  const draft = day ? reconcileDraft(day, meals) : basicDraft("UTC", meals);

  if (!draft || "error" in draft) throw new Error(draft?.error ?? "Missing draft");
  await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: day?.revision ?? null,
    draft,
  });
  const saved = await agenda("shannon", "GET", sunday);

  for (const [count, length] of sizes) {
    const [first, last] = stepsOf(saved).filter((task) => task.mealId === `soup-${count}`);
    expect(first.id).toBe(`soup-${count}:1`);
    expect(last.after).toEqual([first.id]);
    expect.soft(first.quantities).toHaveLength(count);
    expect.soft(first.quantities.at(-1)).toBe(`3 tsp herb ${count}`);
    expect.soft(first.detail.length).toBe(length);
    expect.soft(first.detail.endsWith("until done.")).toBe(true);
  }

  if (day) expect(saved.tasks.filter((task) => task.done)).toEqual(day.tasks.filter((task) => task.done));
});

it.each(["setup", "reconciliation"])("keeps long meal IDs distinct and linked at %s", async (stage) => {
  const day = stage === "reconciliation" ? await setUpSalmon() : null;
  const ids = ["a", "b"].map((suffix) => "x".repeat(99) + suffix);

  for (const id of ids) await privateSoup(id, 1, ["Cook.", "Rest."]);
  const meals = (await household()).meals;
  const build = () => (day ? reconcileDraft(day, meals) : basicDraft("UTC", meals));
  const draft = build();

  if (!draft || "error" in draft) throw new Error(draft?.error ?? "Missing draft");
  expect(build()).toEqual(draft);
  expect.soft(Math.max(...draft.tasks.map((task) => task.id.length))).toBeLessThanOrEqual(100);

  const saved = await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: day?.revision ?? null,
    draft,
  });

  const [first, next] = stepsOf(saved).filter((task) => task.mealId === ids[0]);
  expect(next.after).toEqual([first.id]);
  const checked = await act("joe", sunday, first.id, { type: "complete" });
  expect(checked.tasks.filter((task) => task.done).map((task) => task.mealId)).toEqual([ids[0]]);
  expect(reconcileDraft(checked, meals)).toEqual(draftOf(checked));
});

it("reports a checklist too large for the day before setup or reconciliation", async () => {
  for (const id of ["one", "two", "three"])
    await privateSoup(
      id,
      1,
      Array.from({ length: 100 }, () => "Stir."),
    );
  const full = basicDraft("UTC", (await household()).meals);

  if ("error" in full) throw new Error(full.error);

  const saved = await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: full,
  });

  expect(saved.tasks).toHaveLength(300);
  await privateSoup("extra", 1, ["Serve."]);
  const meals = (await household()).meals;

  for (const draft of [basicDraft("UTC", meals), reconcileDraft(saved, meals)])
    expect.soft(draft && "error" in draft ? draft.error : "no problem").toContain("300 steps");
  expect((await agenda("joe", "GET", sunday)).revision).toBe(saved.revision);
});

it("reserves scheduled task IDs when a new dish would reuse one", async () => {
  const day = await setUpSalmon();
  const draft = draftOf(day);
  await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: day.revision,
    draft: {
      ...draft,
      tasks: draft.tasks.map((task) => (task.id === "measure-rice" ? { ...task, id: "soup:1" } : task)),
    },
  });
  const checked = await act("joe", sunday, "soup:1", { type: "complete" });
  await privateSoup("soup", 1, ["Simmer.", "Serve."]);
  const update = reconcileDraft(checked, (await household()).meals);

  if (!update || "error" in update) throw new Error(update?.error ?? "Missing draft");

  const saved = await agenda("shannon", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: checked.revision,
    draft: update,
  });

  const [simmer, serve] = stepsOf(saved).filter((step) => step.mealId === "soup");
  expect(serve.after).toEqual([simmer.id]);
  expect(saved.tasks.filter((task) => task.done)).toEqual(checked.tasks.filter((task) => task.done));
});

it("counts the combined bytes of individually valid private recipes before building an agenda", async () => {
  const steps = Array.from({ length: 100 }, () => "é".repeat(5400));
  await privateSoup("one", 1, steps);
  await privateSoup("two", 1, steps);
  const draft = basicDraft("UTC", (await household()).meals);
  expect("error" in draft ? draft.error : "no problem").toContain("too large to save together");
  expect(await eventTypes()).toEqual([]);
});

it("updates the agenda from the meal plan after dinner moved earlier under a step that holds a timer", async () => {
  const day = await setUpSalmon();
  const started = await act("joe", sunday, "boil", { type: "startTimer", minutes: 5 });
  const timer = timerOf(started, "boil");

  // The boil keeps its 6:00 PM place under its timer while the steps after it move 15 minutes earlier.
  const moved = await agenda("joe", "POST", `${sunday}/adjustments`, {
    requestId: randomUUID(),
    expectedRevision: started.revision,
    adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 1095 }],
  });

  expect(clockTimes(moved)).toMatchObject({ boil: clockTimes(day).boil, cover: 1070 });

  // "Update agenda" sends what the website builds from the saved day and the meal plan.
  const draft = reconcileDraft(
    moved,
    (await household()).meals.filter((meal) => meal.date === sunday),
  );

  if (!draft) throw new Error("Nothing to reconcile");

  const updated = await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: moved.revision,
    draft,
  });

  // The step floats to where it fits and keeps its countdown.
  expect(clockTimes(updated)).toMatchObject({ boil: 1065, cover: 1070 });
  expect(timerOf(updated, "boil")).toEqual(timer);
});

it("keeps a schedule movable after the timer that held a step in place is stopped", async () => {
  await setUpSalmon();
  const path = `/api/cooking-days/${sunday}`;

  /** Dinner moves earlier under a boil its timer holds in place, then the cook cancels that timer. */
  const strand = async (serveAt: number) => {
    const started = await act("joe", sunday, "boil", { type: "startTimer", minutes: 5 });

    // While it has a timer the step cannot be moved by hand either, however far.
    for (const response of [
      await site("joe", "POST", `${path}/tasks/boil`, {
        requestId: randomUUID(),
        action: { type: "delay", minutes: 240 },
      }),
      await site("joe", "POST", `${path}/adjustments`, {
        requestId: randomUUID(),
        expectedRevision: started.revision,
        adjustments: [{ kind: "step", taskId: "boil", startAt: 1300 }],
      }),
    ]) {
      const { status, error } = await refusal(response);
      expect(status).toBe(400);
      expect(error).toContain("has a timer, so its time stays");
    }

    const moved = await agenda("joe", "POST", `${sunday}/adjustments`, {
      requestId: randomUUID(),
      expectedRevision: started.revision,
      adjustments: [{ kind: "serve", groupId: "dinner", serveAt }],
    });

    return act("joe", sunday, "boil", { type: "stopTimer", ...shown(timerOf(moved, "boil")) });
  };

  // The boil is unchecked, has no timer, and still sits at 6:00 PM, after the 5:50 PM step that waits on it.
  const stranded = await strand(1095);
  expect(clockTimes(stranded)).toMatchObject({ boil: 1080, cover: 1070 });

  // "Update agenda" places it afresh.
  const draft = reconcileDraft(
    stranded,
    (await household()).meals.filter((meal) => meal.date === sunday),
  );

  if (!draft) throw new Error("Nothing to reconcile");

  const updated = await agenda("joe", "PUT", sunday, {
    requestId: randomUUID(),
    expectedRevision: stranded.revision,
    draft,
  });

  expect(clockTimes(updated)).toMatchObject({ boil: 1065, cover: 1070 });

  // Stranded once more, a serving move carries it to where it fits: the planner's own schedule for 6:45 PM.
  const again = await strand(1080);
  expect(clockTimes(again)).toMatchObject({ boil: 1065, cover: 1055 });

  const moved = await agenda("joe", "POST", `${sunday}/adjustments`, {
    requestId: randomUUID(),
    expectedRevision: again.revision,
    adjustments: [{ kind: "serve", groupId: "dinner", serveAt: 1125 }],
  });

  expect(clockTimes(moved)).toEqual({
    boil: 1095,
    cover: 1100,
    season: 1101,
    add: 1110,
    yogurt: 1111,
    check: 1118,
    fluff: 1120,
  });
});

it("reads a clock time the spring change skips as the moment the clocks jump", async () => {
  const token = await login();
  const date = "2027-03-28";
  const revision = await planMeal("toast", date, "Breakfast", "Toast");

  // London's clocks go from 1:00 AM straight to 2:00 AM, so 1:30 AM never shows.
  await agenda("joe", "PUT", date, {
    requestId: randomUUID(),
    expectedRevision: null,
    draft: {
      timeZone: "Europe/London",
      groups: [{ id: "breakfast", label: "Breakfast", serveAt: 150 }],
      dishes: [{ mealId: "toast", revision, title: "Toast", groupId: "breakfast" }],
      tasks: [
        { ...step("slice", "Slice the bread", 30, []), mealId: "toast" },
        { ...step("toast", "Toast it", 30, ["slice"]), mealId: "toast" },
      ],
    },
  });

  // 1:30 AM is the jump itself, never later than the 2:00 AM step after it.
  expect(await tool(token, "get_cooking_day", { date })).toMatchObject({
    data: {
      overview: {
        checkpoints: [
          { taskId: "slice", latestStartLocal: "1:30 AM", latestStart: "2027-03-28T01:00:00.000Z" },
          { taskId: "toast", latestStartLocal: "2:00 AM", latestStart: "2027-03-28T01:00:00.000Z" },
        ],
      },
    },
  });
});

it("tells a subscriber which changes were its own, and gives up a change it can never send", async () => {
  const token = await login();
  const db = await worker.getD1Database("DB", "mcp");
  await setUpSalmon();
  const subscribed = await subscribe(token, sunday);

  if (!("result" in subscribed)) throw new Error(JSON.stringify(subscribed));
  const { id } = Subscribed(subscribed.result);

  // The agent's own write comes back marked; the cook's does not.
  await saved(token, "update_cooking_task", {
    date: sunday,
    taskId: "boil",
    requestId: randomUUID(),
    action: { type: "complete" },
  });
  await act("joe", sunday, "season", { type: "complete" });
  const [mine, cooks] = await waitForDeliveries(2);
  expect(mine.event.data).toMatchObject({ taskId: "boil", own: true });
  expect(cooks.event.data).toMatchObject({ taskId: "season" });
  expect(cooks.event.data).not.toHaveProperty("own");

  // A change whose record no longer reads as one waits for a retry, with a later change behind it.
  hookStatus = 503;
  await act("joe", sunday, "yogurt", { type: "complete" });
  const [, , failed] = await waitForDeliveries(3);
  await waitForRetry(db, "cooking_event_outbox", failed.headers["webhook-id"]);
  hookStatus = 200;

  const state = () =>
    db
      .prepare("SELECT state FROM cooking_event_outbox WHERE subscription_id=? AND seq=4")
      .bind(id)
      .first("state");

  await db.prepare("UPDATE cooking_events SET type='unknown.kind' WHERE seq=4").run();
  await db.prepare("UPDATE cooking_event_outbox SET next_attempt_at=0 WHERE state='pending'").run();
  await act("joe", sunday, "cover", { type: "complete" });

  // It is given up, so the changes after it go out and the cursor moves past it.
  const fourth = (await waitForDeliveries(4))[3];
  expect(fourth.event.data).toMatchObject({ taskId: "cover", sequence: 5 });
  expect(await state()).toBe("abandoned");
  await act("joe", sunday, "add", { type: "complete" });
  expect((await waitForDeliveries(5))[4].event).toMatchObject({ cursor: "5", data: { sequence: 6 } });

  // A subscription that lapsed within the week is kept for replay; an older one goes, with its rows.
  const count = (table: string) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first("n");
  await db
    .prepare("UPDATE event_subscriptions SET expires_at=?")
    .bind(Date.now() - 6 * 86_400_000)
    .run();
  await cron();
  expect(await count("event_subscriptions")).toBe(1);
  await db
    .prepare("UPDATE event_subscriptions SET expires_at=?")
    .bind(Date.now() - 8 * 86_400_000)
    .run();
  await cron();
  expect(await count("event_subscriptions")).toBe(0);
  expect(await count("cooking_event_outbox")).toBe(0);
  expect(await count("cooking_events")).toBe(6);
}, 30000);

it("sends a change made during an earlier send as soon as that send finishes, with no sweep", async () => {
  const token = await login();
  await setUpSalmon();
  expect("result" in (await subscribe(token, sunday))).toBe(true);

  // The harness takes a while to answer; the cook ticks a second step meanwhile.
  const release = holdResponse();
  await act("joe", sunday, "boil", { type: "complete" });
  await waitForDeliveries(1);
  await act("joe", sunday, "season", { type: "complete" });
  release();

  // Its own delivery run found the first still being sent and left it; nothing here runs the minute sweep.
  const both = await waitForDeliveries(2);
  expect(both.map(({ event }) => [event.data.sequence, event.data.taskId])).toEqual([
    [2, "boil"],
    [3, "season"],
  ]);
}, 10000);

it("saves a cook's edits with room made for them and progress untouched", async () => {
  await setUpSalmon();
  await act("joe", sunday, "boil", { type: "complete" });
  const day = await act("joe", sunday, "cover", { type: "startTimer", minutes: 600 });
  const adding = draftOf(day).tasks.find((task) => task.id === "add");

  if (adding?.kind !== "step") throw new Error("Missing step");

  const save = async (from: CookingDay, edit: ReturnType<typeof removeTask>) => {
    if (!edit.ok) throw new Error(edit.problems.join(" "));

    return agenda("joe", "PUT", sunday, {
      requestId: randomUUID(),
      expectedRevision: from.revision,
      draft: edit.draft,
    });
  };

  // Four more minutes before the 6:23 PM check start the salmon, and the open steps before it, four sooner.
  const longer = await save(day, putTask(day, { ...adding, minutes: 12 }));
  expect(clockTimes(longer)).toEqual({
    boil: 1080,
    cover: 1081,
    season: 1082,
    add: 1091,
    yogurt: 1096,
    check: 1103,
    fluff: 1105,
  });
  expect(longer.tasks.filter((task) => task.done)).toEqual(day.tasks.filter((task) => task.done));
  expect(timerOf(longer, "cover")).toEqual(timerOf(day, "cover"));

  const removed = removeTask(longer, "cover");
  expect(removed.ok ? "removed" : removed.problems.join(" ")).toContain("has a timer running");

  // Dropped above the coriander's step, the yogurt takes the time that keeps it there.
  const moved = await save(longer, moveStep(longer, { source: "step:yogurt", target: "step:season" }));
  expect(clockTimes(moved)).toMatchObject({ yogurt: 1082, season: 1082 });
  const order = stepsOf(moved).map((task) => task.id);
  expect(order.indexOf("yogurt")).toBeLessThan(order.indexOf("season"));

  // With the check gone, plating waits on the salmon itself and the prep stays with its own step.
  const shorter = await save(moved, removeTask(moved, "check"));
  expect(stepsOf(shorter).find((task) => task.id === "fluff")?.after).toContain("add");
  expect(shorter.tasks.find((task) => task.id === "measure-coriander")).toMatchObject({
    neededBy: "season",
  });
});
