-- The notes a Worker keeps in D1.
CREATE TABLE notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  author TEXT NOT NULL,
  text TEXT NOT NULL,
  attachment BLOB
);
CREATE INDEX notes_author ON notes (author);
