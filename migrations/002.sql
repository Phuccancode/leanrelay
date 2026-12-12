-- 002: accent-insensitive search (Vietnamese and other multi-diacritic text),
-- per-stream artifact index, artifact command metadata, labelled metrics.
DROP TRIGGER mem_ai;
DROP TRIGGER mem_ad;
DROP TRIGGER mem_au;
DROP TABLE memory_fts;
-- search_terms holds identifier sub-tokens (camelCase parts) and folded
-- spellings (đ -> d) that unicode61 cannot derive; computed by the writer.
ALTER TABLE memories ADD COLUMN search_terms TEXT NOT NULL DEFAULT '';
CREATE VIRTUAL TABLE memory_fts USING fts5(topic,content,search_terms,content='memories',content_rowid='rowid',tokenize='unicode61 remove_diacritics 2');
CREATE TRIGGER mem_ai AFTER INSERT ON memories BEGIN
 INSERT INTO memory_fts(rowid,topic,content,search_terms) VALUES(new.rowid,new.topic,new.content,new.search_terms); END;
CREATE TRIGGER mem_ad AFTER DELETE ON memories BEGIN
 INSERT INTO memory_fts(memory_fts,rowid,topic,content,search_terms) VALUES('delete',old.rowid,old.topic,old.content,old.search_terms); END;
CREATE TRIGGER mem_au AFTER UPDATE OF topic,content,search_terms ON memories BEGIN
 INSERT INTO memory_fts(memory_fts,rowid,topic,content,search_terms) VALUES('delete',old.rowid,old.topic,old.content,old.search_terms);
 INSERT INTO memory_fts(rowid,topic,content,search_terms) VALUES(new.rowid,new.topic,new.content,new.search_terms); END;
INSERT INTO memory_fts(memory_fts) VALUES('rebuild');
ALTER TABLE artifacts ADD COLUMN command TEXT NOT NULL DEFAULT '';
ALTER TABLE artifacts ADD COLUMN filter TEXT NOT NULL DEFAULT '';
DROP TABLE artifact_fts;
CREATE VIRTUAL TABLE artifact_fts USING fts5(artifact_id UNINDEXED,stream UNINDEXED,body,tokenize='unicode61 remove_diacritics 2');
INSERT INTO artifact_fts(artifact_id,stream,body) SELECT id,'stdout',stdout FROM artifacts WHERE stdout<>'';
INSERT INTO artifact_fts(artifact_id,stream,body) SELECT id,'stderr',stderr FROM artifacts WHERE stderr<>'';
ALTER TABLE metrics ADD COLUMN label TEXT;
CREATE INDEX artifact_scope ON artifacts(project_id,expires_at);
PRAGMA user_version=2;
