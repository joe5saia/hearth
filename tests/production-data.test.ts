import { beforeAll, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { convertV4MiniflareOptions } from "miniflare";
import { TestWorker as Miniflare } from "./fixtures/test-worker";
import { rolldown } from "rolldown";
import { Effect, Schema } from "effect";
import { z } from "zod";
import { HouseholdSchema } from "../src/domain";
import { recipeMcp } from "../src/mcp";
import { writeTicketMessage } from "../src/tickets";
import { Storage } from "../src/storage";
import { seedSql } from "../tools/production-data";

let deliveryScript: string;

beforeAll(async () => {
  const build = await rolldown({
    input: "src/mcp-worker.ts",
    platform: "browser",
    external: ["cloudflare:workers", "node:async_hooks"],
    resolve: { conditionNames: ["workerd", "browser", "import", "default"] },
  });

  const output = await build.generate({ format: "esm" });
  await build.close();
  const entry = output.output.find((item) => item.type === "chunk" && item.isEntry);

  if (!entry || entry.type !== "chunk") throw new Error("Missing Worker bundle.");
  deliveryScript = entry.code;
}, 30_000);

it.each(["new seed", "existing copy", "withdrawn destinations"])(
  "%s: delivers only new messages and timer changes to this household's subscribers",
  async (scenario) => {
    const migrations = (await readdir("migrations")).filter((name) => name.endsWith(".sql")).sort();

    const scripts = await Promise.all(migrations.map((name) => readFile(`migrations/${name}`, "utf8")));

    const history = `CREATE TABLE __alchemy_migrations(name TEXT PRIMARY KEY);${migrations.map((name) => `INSERT INTO __alchemy_migrations VALUES ('${name}');`).join("\n")}`;
    const secret = `whsec_${randomBytes(32).toString("base64")}`;
    const ticket = randomUUID();
    const message = randomUUID();
    const support = "https://hooks.example.com/support";
    const cooking = "https://hooks.example.com/cooking";

    const fixture = `
      INSERT INTO marcus_tickets(id,title,opened_by,opened_by_name) VALUES('${ticket}','Dinner','a','Alex');
      INSERT INTO marcus_messages(id,ticket_id,seq,author_id,author_name,text) VALUES('${message}','${ticket}',1,'a','Alex','Dinner');
      INSERT INTO cooking_days VALUES('day','2026-12-21','UTC','[]','[]','r1',1);
      INSERT INTO cooking_tasks(day_id,id,position,plan) VALUES('day','task',1,'{}');
      INSERT INTO cooking_timers VALUES('timer','day','task',1,1,2,'running');
      INSERT INTO cooking_events(day_id,seq,id,type,revision,occurred_at) VALUES('day',1,'first','timer.started','r1',1);
      INSERT INTO event_subscriptions(id,principal,name,arguments,url,secret,expires_at) VALUES
        ('old-ticket','a','support.message','{}','${support}/old','${secret}',${Date.now() + 60000}),
        ('old-day','a','cooking_day.changed','{"date":"2026-12-21"}','${cooking}/old','${secret}',${Date.now() + 60000});
      INSERT INTO event_outbox(subscription_id,seq,webhook_id) VALUES('old-ticket',1,'msg_old');
      INSERT INTO cooking_event_outbox(subscription_id,day_id,seq,webhook_id) VALUES('old-day','day',1,'msg_day');`;

    // Even a callback still allowed in the copy cannot inherit a production subscription.
    const env = {
      EVENTS_WEBHOOK_URLS: scenario === "withdrawn destinations" ? support : `${support},${support}/old`,
      COOKING_WEBHOOK_PREFIXES: scenario === "withdrawn destinations" ? `${cooking}/new` : cooking,
    };

    const posts: string[] = [];

    const worker = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: "delivery",
            modules: true,
            script: deliveryScript,
            compatibilityDate: "2026-09-08",
            compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
            d1Databases: ["DB"],
            kvNamespaces: ["OAUTH_KV"],
            bindings: env,
            async outboundService(request) {
              const { data } = z
                .object({ data: z.object({ seq: z.number().optional(), sequence: z.number().optional() }) })
                .parse(await request.json());

              posts.push(`${new URL(request.url).pathname}:${data.seq ?? data.sequence}`);

              return new Response(null, { status: 204 });
            },
          },
        ],
      }),
    );

    try {
      const db = await worker.getD1Database("DB");

      const apply = async (sql: string) => {
        const statements = sql
          .replace(/^\s*--.*$/gm, "")
          .split(/;\s*\n(?=CREATE|INSERT|DROP|ALTER|UPDATE|DELETE)|;\s*$/)
          .filter((s) => s.trim());

        if (statements.length) await db.batch(statements.map((s) => db.prepare(s)));
      };

      for (const script of scripts) await apply(script);

      if (scenario === "new seed") {
        const { batches, counts } = await seedSql([...scripts, history, fixture].join("\n"));

        for (const batch of batches) await apply(batch);
        expect
          .soft(counts)
          .toMatchObject({ event_subscriptions: 0, event_outbox: 0, cooking_event_outbox: 0 });
        expect.soft(batches.join("").includes(Buffer.from(secret).toString("hex"))).toBe(false);
      } else await apply(fixture);
      const upgrade = await readFile("tools/isolate-deliveries.sql", "utf8");

      if (scenario === "existing copy") await apply(upgrade);

      if (scenario !== "withdrawn destinations") {
        for (const table of ["event_subscriptions", "event_outbox", "cooking_event_outbox"])
          expect.soft(await db.prepare(`SELECT count(*) FROM ${table}`).first("count(*)"), table).toBe(0);
      }

      const grant = { principal: "local", env, delivered: () => {} };

      const mcp = recipeMcp(
        db,
        undefined,
        undefined,
        undefined,
        undefined,
        {},
        { household: true, support: grant, cooking: grant },
      );

      for (const [name, url, args] of [
        ["support.message", support, {}],
        ["cooking_day.changed", `${cooking}/new`, { date: "2026-12-21" }],
      ] as const) {
        const response = await mcp.fetch(
          new Request("https://mcp.example.com/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              "MCP-Protocol-Version": "2026-07-28",
              "Mcp-Method": "events/subscribe",
              "Mcp-Name": name,
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "events/subscribe",
              params: {
                name,
                arguments: args,
                delivery: { mode: "webhook", url, secret },
                _meta: {
                  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                  "io.modelcontextprotocol/clientInfo": { name: "local", version: "1" },
                  "io.modelcontextprotocol/clientCapabilities": {},
                },
              },
            }),
          }),
        );

        expect(await response.json()).toMatchObject({ result: { cursor: "1" } });
      }

      if (scenario === "existing copy") await apply(upgrade);

      const { ticket: detail } = await Effect.runPromise(
        writeTicketMessage(
          new Storage(db),
          { id: "a", name: "Alex" },
          {
            kind: "reply",
            ticketId: ticket,
            messageId: randomUUID(),
            text: "Follow-up",
          },
        ),
      );

      expect(detail.messages.map((m) => m.text)).toEqual(["Dinner", "Follow-up"]);
      const receiver = await worker.getWorker("delivery");
      await receiver.scheduled({ cron: "* * * * *" });
      await receiver.scheduled({ cron: "* * * * *" });
      expect((await db.prepare("SELECT type FROM cooking_events ORDER BY seq").all()).results).toEqual([
        { type: "timer.started" },
        { type: "timer.ended" },
      ]);
      expect(posts.sort()).toEqual(["/cooking/new:2", "/support:2"]);
    } finally {
      await worker.dispose();
    }
  },
  30_000,
);

it.each(["legacy inline uploads", "current shared assets"])(
  "imports %s into real D1, preserves the full private copy and reinstates write constraints",
  async (generation) => {
    const source = new DatabaseSync(":memory:");
    const migrations = (await readdir("migrations")).filter((name) => name.endsWith(".sql")).sort();
    const historicalMigrations = migrations.filter((name) => name < "0011_meal_recipes.sql");

    for (const name of historicalMigrations) source.exec(await readFile(`migrations/${name}`, "utf8"));

    const schemaQuery = source.prepare(
      "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END",
    );

    const schema = z
      .array(z.object({ sql: z.string() }))
      .parse(schemaQuery.all())
      .map((row) => row.sql);

    const text = (value: string) => `CAST(X'${Buffer.from(value).toString("hex")}' AS TEXT)`;
    const photo = `data:image/png;base64,${"a".repeat(1_200_000)}`;

    const instructions = JSON.stringify([
      "Cook 🥘\0 carefully. " + "stir ".repeat(1500),
      "Serve. " + "mix ".repeat(2000),
    ]);

    const description = "Unicode 🧅\0 preserved";

    const ingredients = JSON.stringify([
      { name: "Olive oil", quantity: 0.12345678901234568, unit: "tbsp", groceryItemId: "oil" },
    ]);

    const fixture = `
    DELETE FROM collections;
    INSERT INTO collections VALUES ('family', 'Family’s favorites');
    INSERT INTO groceries VALUES ('oil','Olive oil','https://example.com/oil','12',0.75,'l','["oil"]');
    UPDATE grocery_revision SET version=73;
    INSERT INTO recipes VALUES ('dinner','Chef''s dinner',${text(description)},3.5,27,'Family’s favorites',${text(photo)},'https://example.com/recipe',${text(ingredients)},${text(instructions)},'up');
    INSERT INTO meals VALUES ('planned','dinner','2026-10-16','Dinner',1.3333333333333333,'Leftovers');
    INSERT INTO meals VALUES ('note',NULL,'2026-10-17','Lunch',1,'Picnic');
    INSERT INTO checks(key,checked,packages) VALUES ('["shopping-list","oil"]',0,3);
    INSERT INTO extras VALUES ('extra','Soap',1);
    INSERT INTO shopping_order VALUES (1,'["12"]','["grocery","oil"]');
    INSERT INTO ingredient_match_cache VALUES ('cache','{"model":"fixture"}',123456);
  `;

    source.exec(fixture);
    const history = `CREATE TABLE __alchemy_migrations (name TEXT PRIMARY KEY);${historicalMigrations.map((name) => `INSERT INTO __alchemy_migrations VALUES ('${name}');`).join("\n")}`;

    let dump =
      schema.join(";\n") + ";\n" + "INSERT INTO grocery_revision VALUES (1,0);\n" + fixture + history;

    for (const name of migrations.filter((name) => !historicalMigrations.includes(name)))
      source.exec(await readFile(`migrations/${name}`, "utf8"));

    const customPhoto = "data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
    const orphanPath = `/photos/upload-${"e".repeat(64)}.jpg`;
    const orphanPhoto = "data:image/jpeg;base64,/9j/2Q==";

    if (generation === "current shared assets") {
      source
        .prepare("UPDATE meals SET recipe=json_set(recipe,'$.photo',?) WHERE id='planned'")
        .run(customPhoto);
      source.prepare("INSERT INTO photos(path,data) VALUES(?,?)").run(orphanPath, orphanPhoto);

      // Model a full current export: load rows before restoring triggers, preserving exact IDs and bytes.
      const definitions = z
        .array(z.object({ type: z.string(), sql: z.string() }))
        .parse(
          source
            .prepare(
              "SELECT type,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END,name",
            )
            .all(),
        );

      const tables = z
        .array(z.object({ name: z.string() }))
        .parse(
          source
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
            )
            .all(),
        );

      const rows = tables.flatMap(({ name }) =>
        source
          .prepare(`SELECT * FROM "${name}"`)
          .all()
          .map(
            (row) =>
              `INSERT INTO "${name}" VALUES (${Object.values(row)
                .map((value) =>
                  value === null
                    ? "NULL"
                    : // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Serialize the SQLite driver's native SQL value union at the export boundary.
                      typeof value === "string"
                      ? text(value)
                      : value instanceof Uint8Array
                        ? `X'${Buffer.from(value).toString("hex")}'`
                        : String(value),
                )
                .join(",")});`,
          ),
      );

      dump = [
        "PRAGMA foreign_keys=OFF;",
        ...definitions.filter((entry) => entry.type !== "trigger").map((entry) => `${entry.sql};`),
        ...rows,
        ...definitions.filter((entry) => entry.type === "trigger").map((entry) => `${entry.sql};`),
        "CREATE TABLE __alchemy_migrations (name TEXT PRIMARY KEY);",
        ...migrations.map((name) => `INSERT INTO __alchemy_migrations VALUES ('${name}');`),
        "PRAGMA foreign_keys=ON;",
      ].join("\n");
    }

    const { batches, counts } = await seedSql(dump);
    expect(counts.photos).toBe(generation === "current shared assets" ? 3 : 1);
    expect(batches.length).toBeGreaterThan(10);
    expect(batches.every((batch) => Buffer.byteLength(batch) < 81_000)).toBe(true);
    const bundle = await rolldown({ input: "src/server.ts", platform: "browser" });
    const output = await bundle.generate({ format: "esm" });
    await bundle.close();
    const entry = output.output.find((item) => item.type === "chunk" && item.isEntry);

    if (!entry || entry.type !== "chunk") throw new Error("Missing Worker bundle.");

    const worker = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: "seed-smoke",
            modules: true,
            script: entry.code,
            compatibilityDate: "2026-09-08",
            d1Databases: ["DB"],
            bindings: { LOCAL_DEV: "true" },
          },
        ],
      }),
    );

    try {
      const db = await worker.getD1Database("DB");

      for (const { sql } of z.array(z.object({ sql: z.string() })).parse(schemaQuery.all()))
        await db.prepare(sql).run();
      await db.prepare("INSERT INTO extras(id,name,checked) VALUES ('stale','Prior fixture',0)").run();

      for (const batch of batches) {
        // The actual gateway runs multi-statement SQL; D1's JS binding batches individual
        // statements. Keep complete trigger bodies intact rather than splitting on every ';'.
        const statements = batch.split(/;\n(?=DROP|CREATE|INSERT|DELETE)|;\s*$/).filter((sql) => sql.trim());
        await db.batch(statements.map((sql) => db.prepare(sql)));
      }

      const tables = z
        .array(z.object({ name: z.string() }))
        .parse(
          source
            .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .all(),
        )
        .map((row) => row.name);

      const assetSchema = z.array(z.object({ path: z.string(), data: z.string() }));

      const originalAssets = assetSchema.parse(
        source.prepare("SELECT path,data FROM photos ORDER BY data").all(),
      );

      const copiedAssets = assetSchema.parse(
        (await db.prepare("SELECT path,data FROM photos ORDER BY data").all()).results,
      );

      expect(copiedAssets.map((asset) => asset.data)).toEqual(originalAssets.map((asset) => asset.data));
      expect(copiedAssets.every((asset) => /^\/photos\/upload-[a-p]{64}\.jpg$/.test(asset.path))).toBe(true);

      if (generation === "current shared assets") expect(copiedAssets).toEqual(originalAssets);

      // Independent legacy upgrades generate random IDs. Compare their resolved content, not randomness.
      const importedPaths = new Map(
        originalAssets.map((asset, index) => [asset.path, copiedAssets[index].path]),
      );

      for (const table of tables) {
        // Legacy upgrades generate fresh tokens; current exports must preserve them exactly.
        const expected = source
          .prepare(`SELECT * FROM "${table}" ORDER BY 1`)
          .all()
          .map((row) => {
            if (table === "photos") {
              const { path } = z.object({ path: z.string() }).parse(row);

              return { ...row, path: importedPaths.get(path) };
            }

            if (table === "recipes") {
              const { photo } = z.object({ photo: z.string() }).parse(row);

              return { ...row, photo: importedPaths.get(photo) ?? photo };
            }

            if (table === "meals") {
              const { recipe } = z.object({ recipe: z.string().nullable() }).parse(row);

              if (recipe === null) return row;
              const { photo } = z.object({ photo: z.string() }).parse(JSON.parse(recipe));

              return {
                ...row,
                recipe: z
                  .object({ recipe: z.string() })
                  .parse(
                    source
                      .prepare("SELECT json_set(?, '$.photo', ?) AS recipe")
                      .get(recipe, importedPaths.get(photo) ?? photo),
                  ).recipe,
              };
            }

            return row;
          })
          .map((row) =>
            generation === "legacy inline uploads" && "revision" in row
              ? { ...row, revision: expect.stringMatching(/^[a-f0-9]{32}$/) }
              : row,
          );

        expect((await db.prepare(`SELECT * FROM "${table}" ORDER BY 1`).all()).results, table).toEqual(
          expected,
        );
      }

      const response = await worker.dispatchFetch("http://localhost/api/household");
      expect(response.status).toBe(200);

      const household = Schema.decodeUnknownSync(HouseholdSchema)(await response.json());

      expect(household.recipes[0].photo).toBe(copiedAssets.find((asset) => asset.data === photo)?.path);
      expect(household.recipes[0].instructions).toEqual(JSON.parse(instructions));
      expect(household.meals).toHaveLength(2);
      const { revision: _revision, ...capturedRecipe } = household.recipes[0];
      expect(household.meals.find((meal) => meal.id === "planned")?.recipe).toEqual({
        ...capturedRecipe,
        photo:
          generation === "current shared assets"
            ? copiedAssets.find((asset) => asset.data === customPhoto)?.path
            : capturedRecipe.photo,
      });
      expect(household.meals.find((meal) => meal.id === "note")?.recipe).toBeNull();

      for (const asset of copiedAssets) {
        const response = await worker.dispatchFetch(`http://localhost${asset.path}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toContain("private");
        expect(Buffer.from(await response.arrayBuffer())).toEqual(
          Buffer.from(asset.data.split(",")[1], "base64"),
        );
      }

      if (generation === "current shared assets")
        expect(copiedAssets).toContainEqual({ path: orphanPath, data: orphanPhoto });
      await db.prepare("DELETE FROM groceries WHERE id='oil'").run();

      const recipe = z
        .object({ ingredients: z.string() })
        .parse(await db.prepare("SELECT ingredients FROM recipes WHERE id='dinner'").first());

      const updatedIngredients = z
        .array(z.object({ groceryItemId: z.string().nullable() }))
        .parse(JSON.parse(recipe.ingredients));

      expect(updatedIngredients[0].groceryItemId).toBeNull();

      const revision = z
        .object({ version: z.number() })
        .parse(await db.prepare("SELECT version FROM grocery_revision").first());

      expect(revision.version).toBe(74);
      await db.prepare("DELETE FROM recipes WHERE id='dinner'").run();

      const detached = Schema.decodeUnknownSync(HouseholdSchema)(
        await (await worker.dispatchFetch("http://localhost/api/household")).json(),
      );

      expect(detached.recipes).toEqual([]);
      expect(detached.meals).toEqual(
        household.meals.map((meal) =>
          meal.recipe ? { ...meal, recipeId: null, revision: expect.any(String) } : meal,
        ),
      );
      expect((await db.prepare("PRAGMA foreign_key_check").all()).results).toEqual([]);
    } finally {
      source.close();
      await worker.dispose();
    }
  },
  60_000,
);
