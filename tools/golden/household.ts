import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Schema } from "effect";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { rolldown } from "rolldown";
import { HouseholdSchema } from "../../src/domain.ts";

/** Sunday has a scaled pasta dinner, a second dish and a note-only lunch. */
export const today = "2026-09-27";

async function bundleWorker() {
  const bundle = await rolldown({ input: "src/server.ts", platform: "browser" });
  try {
    const { output } = await bundle.generate({ format: "esm" });
    const entry = output.find((item) => item.type === "chunk" && item.isEntry);
    assert(entry?.type === "chunk");
    return entry.code;
  } finally {
    await bundle.close();
  }
}

let script: string | undefined;

/** Each browser journey gets a new local Worker, real migrations and a private in-memory database. */
export async function withHousehold(empty: boolean, run: (origin: string) => Promise<void>) {
  script ??= await bundleWorker();
  const worker = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "hearth-golden",
          modules: true,
          script,
          compatibilityDate: "2026-09-08",
          assets: {
            directory: resolve(".amp/in/golden/dist"),
            binding: "ASSETS",
            routerConfig: { has_user_worker: true },
          },
          d1Databases: ["DB"],
          bindings: { LOCAL_DEV: "true" },
          // The import parser and all app endpoints run normally. Only the publisher and DNS are offline.
          outboundService: async (request) => {
            const url = new URL(request.url);
            if (url.hostname === "cloudflare-dns.com") {
              const ipv6 = url.searchParams.get("type") === "AAAA";
              return Response.json({
                Status: 0,
                Answer: [{ type: ipv6 ? 28 : 1, data: ipv6 ? "2606:4700:4700::1111" : "1.1.1.1" }],
              });
            }
            if (url.href === "https://www.ambitiouskitchen.com/sheet-pan-sesame-chicken/")
              return new Response(
                await readFile("tests/fixtures/ambitious-kitchen-sesame-chicken.html", "utf8"),
              );
            return new Response("Unavailable", { status: 403 });
          },
        },
      ],
    }),
  );
  try {
    const { origin } = await worker.ready;
    const db = await worker.getD1Database("DB");
    for (const file of (await readdir("migrations")).filter((file) => file.endsWith(".sql")).sort()) {
      const sql = await readFile(`migrations/${file}`, "utf8");
      const statements = sql
        .replace(/^--.*$/gm, "")
        .split(/;\n+(?=CREATE|INSERT|DROP|ALTER|UPDATE|DELETE)|;\s*$/);
      await db.batch(
        statements.filter((statement) => statement.trim()).map((statement) => db.prepare(statement)),
      );
    }
    if (!empty) {
      await write(origin, `demo?today=${today}`, "POST", {});
      await write(origin, "recipes", "PUT", {
        id: "side",
        expectedRevision: null,
        title: "Tomato & white bean salad with torn herbs",
        servings: 2,
        minutes: 10,
        category: "",
        description: "A quick no-cook side.",
        photo: "",
        source: "",
        ingredients: [
          {
            section: "Salad",
            name: "Cherry tomatoes",
            quantity: 250,
            unit: "g",
            groceryItemId: "sample-tomatoes",
          },
          { section: "Salad", name: "White beans", quantity: 1, unit: "can", groceryItemId: null },
          { section: "Dressing", name: "Olive oil", quantity: 0.5, unit: "tbsp" },
        ],
        instructions: ["Halve the tomatoes. Rinse and drain the beans.", "Dress just before serving."],
      });
      await write(origin, "meals", "PUT", {
        id: "side-dish",
        expectedRevision: null,
        recipeId: "side",
        date: today,
        slot: "Dinner",
        scale: 2,
        note: "Prep the beans early.\nKeep the dressing separate until dinner.",
      });
      await write(origin, "meals", "PUT", {
        id: "lunch",
        expectedRevision: null,
        recipeId: null,
        date: today,
        slot: "Lunch",
        scale: 1,
        note: "Leftovers with Sam",
      });
      await write(origin, "shopping-lists/sample-list/items/sample-beans", "PATCH", { checked: 1 });
      // Pin the visible history, including a reply that would otherwise require a live Marcus agent.
      const ticketId = "00000000-0000-4000-8000-000000000001";
      await write(origin, "marcus/tickets", "POST", {
        ticketId,
        messageId: "00000000-0000-4000-8000-000000000002",
        text: "Can we make the pasta ahead?",
      });
      await db.batch([
        db
          .prepare("UPDATE marcus_tickets SET created_at=?1,updated_at=?2,status='waiting_on_you'")
          .bind(`${today}T09:00:00.000Z`, `${today}T09:01:00.000Z`),
        db.prepare("UPDATE marcus_messages SET created_at=?").bind(`${today}T09:00:00.000Z`),
        db
          .prepare(`INSERT INTO marcus_messages(id,ticket_id,update_id,text,created_at)
          VALUES('reply',?,'reply','Roast the tomatoes first. Should I add a prep note?',?)`)
          .bind(ticketId, `${today}T09:01:00.000Z`),
      ]);
    }
    await run(origin);
  } finally {
    await worker.dispose();
  }
}

/** Setup and competing writes use the same HTTP contract as the site, outside the browser trace. */
export async function write(origin: string, path: string, method: string, body: unknown) {
  const result = await fetch(`${origin}/api/${path}`, {
    method,
    headers: { "Content-Type": "application/json", "X-Hearth-Ingredient-Sections": "1" },
    body: JSON.stringify(body),
  });
  const text = await result.text();
  assert(result.ok, `${method} ${path}: ${result.status} ${text}`);
}

/** Independent read after UI actions, including writes that render optimistically. */
export async function household(origin: string) {
  const response = await fetch(`${origin}/api/household`);
  assert(response.ok);
  return Schema.decodeUnknownSync(HouseholdSchema)(await response.json());
}
