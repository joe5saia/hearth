/** Commit a competing deletion after any preflight reads, immediately before the real D1 batch. */
export async function shoppingRace(db: D1Database) {
  await db.batch([
    db.prepare("INSERT INTO shopping_lists(id,date,label) VALUES('trip','2026-11-01','')"),
    db.prepare(`INSERT INTO groceries(id,name,url,aisle,quantity,unit,aliases) VALUES
      ('rice','Rice','','',1,'each','[]'), ('beans','Beans','','',1,'each','[]')`),
  ]);

  const racingDb: D1Database = {
    prepare: db.prepare.bind(db),
    exec: db.exec.bind(db),
    dump: db.dump.bind(db),
    withSession: db.withSession.bind(db),
    async batch<T>(statements: D1PreparedStatement[]) {
      await db.prepare("DELETE FROM groceries WHERE id='beans'").run();

      return db.batch<T>(statements);
    },
  };

  return {
    racingDb,
    input: { listId: "trip", items: [{ groceryId: "rice" }, { groceryId: "beans" }] },
    snapshot: async () => ({
      catalog: (await db.prepare("SELECT id FROM groceries WHERE id IN ('rice','beans')").all()).results,
      items: (await db.prepare("SELECT grocery_id FROM shopping_list_items WHERE list_id='trip'").all())
        .results,
    }),
  };
}
