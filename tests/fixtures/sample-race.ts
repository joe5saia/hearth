import { expect } from "vitest";

/** Insert the first personal recipe between sample matching and the real D1 commit. */
export function sampleRace(db: D1Database, id: string) {
  const personal = () => db.prepare("SELECT * FROM recipes WHERE id=?").bind(id).first();
  let saved: Awaited<ReturnType<typeof personal>>;
  let seeding = false;

  const racingDb: D1Database = {
    prepare(sql) {
      if (/INSERT INTO recipes\b/i.test(sql)) seeding = true;

      return db.prepare(sql);
    },
    exec: db.exec.bind(db),
    dump: db.dump.bind(db),
    withSession: db.withSession.bind(db),
    async batch<T>(statements: D1PreparedStatement[]) {
      // Ticket calls also run an idempotency lookup before entering the household operation.
      if (!seeding || saved) return db.batch<T>(statements);

      await db
        .prepare(`INSERT INTO recipes(id,title,description,servings,minutes,category,photo,source,ingredients,instructions)
          VALUES(?,'Personal soup','',2,30,'','','','[{"name":"Stock","quantity":1,"unit":"cup"}]','["Simmer."]')`)
        .bind(id)
        .run();
      saved = await personal();

      return db.batch<T>(statements);
    },
  };

  return {
    racingDb,
    async checkHousehold() {
      expect(saved).toMatchObject({ id, title: "Personal soup", revision: expect.any(String) });
      expect(await personal()).toEqual(saved);
      expect(
        await db
          .prepare(`SELECT
        (SELECT count(*) FROM recipes) recipes,
        (SELECT count(*) FROM groceries) groceries,
        (SELECT count(*) FROM meals) meals,
        (SELECT count(*) FROM meals WHERE json_extract(recipe,'$.title')='Personal soup') personalDinners,
        (SELECT count(*) FROM shopping_lists) lists,
        (SELECT count(*) FROM shopping_list_items) items`)
          .first(),
      ).toEqual({
        recipes: 1,
        groceries: 0,
        meals: 0,
        personalDinners: 0,
        lists: 0,
        items: 0,
      });
    },
  };
}
