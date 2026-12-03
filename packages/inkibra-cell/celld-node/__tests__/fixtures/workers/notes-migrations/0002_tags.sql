CREATE TABLE tags (note INTEGER NOT NULL REFERENCES notes (id), tag TEXT NOT NULL, PRIMARY KEY (note, tag));
-- A trigger's body has statements of its own; the file is still two statements.
CREATE TRIGGER notes_untag AFTER DELETE ON notes BEGIN
  DELETE FROM tags WHERE note = old.id;
END;
