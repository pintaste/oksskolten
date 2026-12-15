-- Performance indexes and precomputed text length columns for active articles.
-- Eliminates low-cardinality idx_articles_purged_at full scans and 20MB+ full_text
-- overflow page reads on list, inbox, feed-counts, Fever, and stale-refresh queries.

DROP INDEX IF EXISTS idx_articles_purged_at;

ALTER TABLE articles ADD COLUMN full_text_len INTEGER NOT NULL DEFAULT 0;
ALTER TABLE articles ADD COLUMN full_text_trimmed_len INTEGER NOT NULL DEFAULT 0;

UPDATE articles
SET full_text_len = COALESCE(LENGTH(full_text), 0),
    full_text_trimmed_len = LENGTH(COALESCE(TRIM(full_text), ''))
WHERE full_text IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS trg_articles_ft_len_ai
AFTER INSERT ON articles
WHEN NEW.full_text IS NOT NULL
BEGIN
  UPDATE articles
  SET full_text_len = LENGTH(NEW.full_text),
      full_text_trimmed_len = LENGTH(TRIM(NEW.full_text))
  WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_articles_ft_len_au
AFTER UPDATE OF full_text ON articles
BEGIN
  UPDATE articles
  SET full_text_len = COALESCE(LENGTH(NEW.full_text), 0),
      full_text_trimmed_len = LENGTH(COALESCE(TRIM(NEW.full_text), ''))
  WHERE id = NEW.id;
END;

-- Recreate active_articles view so it exposes full_text_len and full_text_trimmed_len
DROP VIEW IF EXISTS active_articles;
CREATE VIEW active_articles AS SELECT * FROM articles WHERE purged_at IS NULL;

-- Partial composite and covering indexes for active articles.
-- Trailing purged_at enables SQLite's planner to treat them as covering indexes
-- when querying through active_articles (WHERE purged_at IS NULL).
CREATE INDEX IF NOT EXISTS idx_articles_active_pub
  ON articles(published_at DESC, purged_at) WHERE purged_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_active_seen_pub
  ON articles(seen_at, published_at DESC, purged_at) WHERE purged_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_active_feed_pub
  ON articles(feed_id, published_at DESC, purged_at) WHERE purged_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_active_feed_seen_pub
  ON articles(feed_id, seen_at, published_at DESC, purged_at) WHERE purged_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_active_cat_seen_pub
  ON articles(category_id, seen_at, published_at DESC, purged_at) WHERE purged_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_active_fetched
  ON articles(fetched_at DESC, purged_at) WHERE purged_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_active_feed_stats
  ON articles(feed_id, seen_at, published_at, fetched_at, purged_at) WHERE purged_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_articles_active_stale
  ON articles(feed_id, full_text_trimmed_len, last_refresh_attempt_at, purged_at) WHERE purged_at IS NULL;
