-- Atomic single-use markers for OAuth consent form CSRF tokens.
-- Replaces non-atomic Workers KV get/put with a PRIMARY KEY claim in D1.

CREATE TABLE oauth_consent_nonces (
  nonce_key TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_oauth_consent_nonces_expires_at
  ON oauth_consent_nonces (expires_at);
