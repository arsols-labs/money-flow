ALTER TABLE planned_items ADD COLUMN active INTEGER NOT NULL DEFAULT 1
  CONSTRAINT planned_items_active_flag CHECK (active IN (0, 1))
  CONSTRAINT planned_items_done_must_be_active CHECK (done = 0 OR active = 1);

CREATE INDEX idx_planned_items_active_date
  ON planned_items (date)
  WHERE done = 0 AND active = 1;
