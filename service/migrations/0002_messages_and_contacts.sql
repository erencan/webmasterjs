-- Shown in the panel and the CLI of every site on the free CDN.
CREATE TABLE messages (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  url TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  expires_at INTEGER
);
-- Optional. Only what the person typed in, kept until they remove it.
CREATE TABLE contacts (
  site_id TEXT PRIMARY KEY REFERENCES sites (id),
  email TEXT NOT NULL,
  -- When they agreed to product news. NULL means quota and security notices only.
  news_at INTEGER,
  updated_at INTEGER NOT NULL
);
