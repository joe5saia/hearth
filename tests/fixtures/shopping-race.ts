import { expect } from "vitest";
import { interceptWrite } from "./write-race";

/** Commit a competing deletion after any preflight reads, immediately before the real D1 batch. */
export async function shoppingRace(db: D1Database) {
  await db.batch([
    db.prepare("INSERT INTO shopping_lists(id,date,label) VALUES('trip','2026-11-01','')"),
    db.prepare(`INSERT INTO groceries(id,name,url,aisle,quantity,unit,aliases) VALUES
      ('rice','Rice','','',1,'each','[]'), ('beans','Beans','','',1,'each','[]')`),
  ]);

  const { racingDb, trace } = interceptWrite(db, "shopping_list_items", {
    async before() {
      const removed = await db.prepare("DELETE FROM groceries WHERE id='beans' RETURNING id").all();
      expect(removed.results).toEqual([{ id: "beans" }]);
    },
  });

  return {
    racingDb,
    input: { listId: "trip", items: [{ groceryId: "rice" }, { groceryId: "beans" }] },
    async snapshot() {
      expect(trace).toEqual(["before", "committed", "answered"]);

      return {
        catalog: (await db.prepare("SELECT id FROM groceries WHERE id IN ('rice','beans')").all()).results,
        items: (await db.prepare("SELECT grocery_id FROM shopping_list_items WHERE list_id='trip'").all())
          .results,
      };
    },
  };
}
