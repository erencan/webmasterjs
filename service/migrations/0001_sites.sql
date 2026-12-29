CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  public_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  blocked INTEGER NOT NULL DEFAULT 0,
  -- Usage, checked on every upload.
  bytes INTEGER NOT NULL DEFAULT 0,
  day INTEGER NOT NULL DEFAULT 0,
  writes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX sites_created_at ON sites (created_at);
CREATE INDEX sites_origin ON sites (origin);
