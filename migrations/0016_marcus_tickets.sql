-- Household conversations with Marcus. Each ticket is one Marcus conversation; both people see all tickets.
CREATE TABLE marcus_tickets (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  opened_by TEXT NOT NULL,
  opened_by_name TEXT NOT NULL,
  resource TEXT CHECK (resource IS NULL OR json_valid(resource)),
  status TEXT NOT NULL DEFAULT 'sent'
    CHECK (status IN ('sent', 'working', 'waiting_on_you', 'done', 'failed')),
  status_line TEXT NOT NULL DEFAULT '',
  status_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX marcus_tickets_updated ON marcus_tickets(updated_at);

-- Human messages carry a household-wide seq and an author; Marcus's replies have neither and carry update_id.
CREATE TABLE marcus_messages (
  id TEXT PRIMARY KEY NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES marcus_tickets(id) ON DELETE CASCADE,
  seq INTEGER UNIQUE,
  author_id TEXT,
  author_name TEXT,
  update_id TEXT UNIQUE,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((seq IS NULL) = (author_id IS NULL) AND (author_id IS NULL) = (update_id IS NOT NULL))
);
CREATE INDEX marcus_messages_ticket ON marcus_messages(ticket_id, created_at);

-- MCP Events webhook subscriptions, keyed by (principal, url, name, arguments) through their derived id.
CREATE TABLE event_subscriptions (
  id TEXT PRIMARY KEY NOT NULL,
  principal TEXT NOT NULL,
  name TEXT NOT NULL,
  arguments TEXT NOT NULL,
  url TEXT NOT NULL,
  secret TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  last_delivery_at INTEGER,
  last_error TEXT,
  failed_since INTEGER
);

-- One row per human message per subscription, written in the same batch as the message.
CREATE TABLE event_outbox (
  subscription_id TEXT NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  webhook_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  leased_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, seq)
);
CREATE INDEX event_outbox_due ON event_outbox(state, next_attempt_at);
