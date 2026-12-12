CREATE TABLE projects(id TEXT PRIMARY KEY, root TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL, created_at TEXT NOT NULL, last_seen TEXT NOT NULL);
CREATE TABLE sessions(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  host TEXT NOT NULL CHECK(host IN ('claude','codex','manual')), native_id TEXT NOT NULL,
  head TEXT, started_at TEXT NOT NULL, ended_at TEXT,
  UNIQUE(project_id,host,native_id), UNIQUE(project_id,id));
CREATE TABLE events(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL,
  event_key TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  FOREIGN KEY(project_id,session_id) REFERENCES sessions(project_id,id) ON DELETE CASCADE,
  UNIQUE(session_id,event_key));
CREATE TABLE memories(rowid INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT, kind TEXT NOT NULL CHECK(kind IN ('decision','convention','lesson','task','observation')),
  topic TEXT NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(refs_json)), head TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','superseded','stale')),
  importance INTEGER NOT NULL DEFAULT 3 CHECK(importance BETWEEN 1 AND 5),
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  FOREIGN KEY(project_id,session_id) REFERENCES sessions(project_id,id) ON DELETE CASCADE);
CREATE UNIQUE INDEX mem_dedup ON memories(project_id,kind,content_hash) WHERE status='active';
CREATE INDEX mem_scope ON memories(project_id,status,updated_at);
CREATE VIRTUAL TABLE memory_fts USING fts5(topic,content,content='memories',content_rowid='rowid',tokenize='unicode61');
CREATE TRIGGER mem_ai AFTER INSERT ON memories BEGIN
 INSERT INTO memory_fts(rowid,topic,content) VALUES(new.rowid,new.topic,new.content); END;
CREATE TRIGGER mem_ad AFTER DELETE ON memories BEGIN
 INSERT INTO memory_fts(memory_fts,rowid,topic,content) VALUES('delete',old.rowid,old.topic,old.content); END;
CREATE TRIGGER mem_au AFTER UPDATE ON memories BEGIN
 INSERT INTO memory_fts(memory_fts,rowid,topic,content) VALUES('delete',old.rowid,old.topic,old.content);
 INSERT INTO memory_fts(rowid,topic,content) VALUES(new.rowid,new.topic,new.content); END;
CREATE TABLE checkpoints(id TEXT PRIMARY KEY, project_id TEXT NOT NULL, session_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('explicit','mechanical')), body_json TEXT NOT NULL CHECK(json_valid(body_json)),
  head TEXT, created_at TEXT NOT NULL,
  FOREIGN KEY(project_id,session_id) REFERENCES sessions(project_id,id) ON DELETE CASCADE);
CREATE INDEX checkpoint_scope ON checkpoints(project_id,created_at DESC);
CREATE TABLE artifacts(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT, stdout TEXT NOT NULL, stderr TEXT NOT NULL, sha256 TEXT NOT NULL,
  output_bytes INTEGER NOT NULL CHECK(output_bytes>=0), truncated INTEGER NOT NULL CHECK(truncated IN (0,1)),
  exit_code INTEGER, signal TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  FOREIGN KEY(project_id,session_id) REFERENCES sessions(project_id,id) ON DELETE CASCADE);
CREATE VIRTUAL TABLE artifact_fts USING fts5(artifact_id UNINDEXED,body);
CREATE TABLE metrics(id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT, kind TEXT NOT NULL CHECK(kind IN ('filter','recall','hook')),
  input_bytes INTEGER NOT NULL, output_bytes INTEGER NOT NULL, estimated_input_tokens INTEGER,
  estimated_output_tokens INTEGER, estimator TEXT, duration_ms INTEGER NOT NULL, at TEXT NOT NULL,
  FOREIGN KEY(project_id,session_id) REFERENCES sessions(project_id,id) ON DELETE CASCADE);
CREATE INDEX metrics_scope ON metrics(project_id,at);
PRAGMA user_version=1;
