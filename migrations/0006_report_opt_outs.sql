-- Keep only the run id long enough to reject a write already in flight at opt-out.
CREATE TABLE IF NOT EXISTS report_opt_outs (
  run_id TEXT PRIMARY KEY,
  expires_at TEXT NOT NULL
) WITHOUT ROWID;
