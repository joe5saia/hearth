-- Only for isolated copies, never a production migration. Legacy registrations have
-- no provenance. Reset once, cascading to both outboxes, and keep later subscriptions
-- across updates of either Worker sharing the database.
CREATE TABLE IF NOT EXISTS __hearth_delivery_isolation (id INTEGER PRIMARY KEY);
DELETE FROM event_subscriptions WHERE NOT EXISTS (SELECT 1 FROM __hearth_delivery_isolation WHERE id=1);
INSERT OR IGNORE INTO __hearth_delivery_isolation VALUES(1);
