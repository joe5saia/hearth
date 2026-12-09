-- Results of Marcus's household tool calls, kept 7 days so a replayed call returns its first result.
CREATE TABLE mcp_idempotency (
  principal TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result TEXT CHECK (result IS NULL OR json_valid(result)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (principal, key)
);
CREATE INDEX mcp_idempotency_created ON mcp_idempotency(created_at);

-- Every household change Marcus made, and the household member whose message it acted on.
CREATE TABLE marcus_actions (
  id INTEGER PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES marcus_tickets(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  tool TEXT NOT NULL,
  arguments TEXT NOT NULL CHECK (json_valid(arguments)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX marcus_actions_ticket ON marcus_actions(ticket_id, created_at);
