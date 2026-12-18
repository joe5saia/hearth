-- One shared cooking agenda per calendar date. revision changes with every write to the day, and seq is the
-- position of its newest change event.
CREATE TABLE cooking_days (
  id TEXT PRIMARY KEY NOT NULL,
  date TEXT NOT NULL UNIQUE,
  time_zone TEXT NOT NULL,
  groups TEXT NOT NULL CHECK (json_valid(groups)),
  dishes TEXT NOT NULL CHECK (json_valid(dishes)),
  revision TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0
);

-- plan holds the scheduled task; progress lives in its own column so a re-plan keeps every check.
CREATE TABLE cooking_tasks (
  day_id TEXT NOT NULL REFERENCES cooking_days(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  position INTEGER NOT NULL,
  plan TEXT NOT NULL CHECK (json_valid(plan)),
  done_at INTEGER,
  PRIMARY KEY (day_id, id)
);

-- Countdowns linked to a step. version rises with each extension, so an earlier deadline can never end it.
-- A task's timers go with it; a re-plan is refused while it would drop a task whose timer is running or ended.
CREATE TABLE cooking_timers (
  id TEXT PRIMARY KEY NOT NULL,
  day_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  started_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'ended', 'canceled', 'dismissed')),
  FOREIGN KEY (day_id, task_id) REFERENCES cooking_tasks(day_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX cooking_timers_active ON cooking_timers(day_id, task_id)
  WHERE status IN ('running', 'ended');
CREATE INDEX cooking_timers_due ON cooking_timers(status, ends_at);

-- Every change to a day, written in the same batch as the change. request_id makes a repeated write apply once,
-- and request_key is a digest of what that write asked for, so the same ID on a different change is refused.
-- actor is the grant that made the change through MCP, null for the website and for timers that ran out; a
-- subscriber is told which changes were its own.
CREATE TABLE cooking_events (
  day_id TEXT NOT NULL REFERENCES cooking_days(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  request_id TEXT UNIQUE,
  request_key TEXT,
  actor TEXT,
  type TEXT NOT NULL,
  task_id TEXT,
  timer_id TEXT,
  timer_version INTEGER,
  ends_at INTEGER,
  previous_ends_at INTEGER,
  revision TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  PRIMARY KEY (day_id, seq)
);

-- A write that found its goal already true changed nothing and has no event. Its request ID is kept here so
-- that it is spent like any other: a resend is answered again and another change under it is refused.
CREATE TABLE cooking_settled_requests (
  request_id TEXT PRIMARY KEY NOT NULL,
  request_key TEXT NOT NULL,
  day_id TEXT NOT NULL REFERENCES cooking_days(id) ON DELETE CASCADE,
  settled_at INTEGER NOT NULL
);

-- One row per cooking event per cooking_day.changed subscription. Kept apart from event_outbox, whose rows
-- an overlapping older Worker reads as support messages.
CREATE TABLE cooking_event_outbox (
  subscription_id TEXT NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
  day_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  webhook_id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'delivered', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  leased_until INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, seq)
);
CREATE INDEX cooking_event_outbox_due ON cooking_event_outbox(state, next_attempt_at);
