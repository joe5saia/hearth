-- A reply's text stays in marcus_messages. Keep the requested status even for updates
-- without a reply and for stale updates that did not change the ticket's current status.
CREATE TABLE marcus_updates (
  update_id TEXT PRIMARY KEY NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES marcus_tickets(id) ON DELETE CASCADE,
  status_seq INTEGER NOT NULL,
  status TEXT NOT NULL,
  status_line TEXT NOT NULL
);
