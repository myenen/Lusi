CREATE TABLE folder_snapshots (
    account_id INTEGER NOT NULL REFERENCES account(id) ON DELETE CASCADE,
    folder TEXT NOT NULL,
    headers BLOB NOT NULL,
    PRIMARY KEY (account_id, folder)
);

CREATE TABLE folder_directories (
    account_id INTEGER PRIMARY KEY REFERENCES account(id) ON DELETE CASCADE,
    folders BLOB NOT NULL
);

PRAGMA user_version = 17;
