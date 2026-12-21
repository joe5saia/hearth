-- Old actions and old-style MCP results remain readable. A receipt identifies a single
-- commit even when the same principal reuses an expired key.
ALTER TABLE marcus_actions ADD COLUMN receipt TEXT;
CREATE UNIQUE INDEX marcus_actions_receipt ON marcus_actions(receipt);

-- A batch can exceed D1's per-row limit. Keep each final recipe separately, in caller order.
CREATE TABLE marcus_action_recipes (
  receipt TEXT NOT NULL REFERENCES marcus_actions(receipt) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  recipe TEXT NOT NULL CHECK (json_valid(recipe)),
  PRIMARY KEY (receipt, position)
);

-- Only oversized requests use this overflow table. Concatenating the parts in order
-- recovers the complete arguments, including any original photo uploads.
CREATE TABLE marcus_action_arguments (
  receipt TEXT NOT NULL REFERENCES marcus_actions(receipt) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  part TEXT NOT NULL,
  PRIMARY KEY (receipt, position)
);
