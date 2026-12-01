CREATE TABLE pending_sent_copies (
    id INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    mime BLOB NOT NULL,
    UNIQUE (account_id, message_id)
);

PRAGMA user_version = 16;
