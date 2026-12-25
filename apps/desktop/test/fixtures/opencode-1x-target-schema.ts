// Table definitions observed on the pinned 1.18.32 release using an isolated synthetic import.
export const pinnedOpenCodeStorageTables = `
CREATE TABLE "session" (
  "id" text PRIMARY KEY,
  "project_id" text NOT NULL,
  "workspace_id" text,
  "parent_id" text,
  "slug" text NOT NULL,
  "directory" text NOT NULL,
  "path" text,
  "title" text NOT NULL,
  "version" text NOT NULL,
  "share_url" text,
  "summary_additions" integer,
  "summary_deletions" integer,
  "summary_files" integer,
  "summary_diffs" text,
  "metadata" text,
  "cost" real DEFAULT 0 NOT NULL,
  "tokens_input" integer DEFAULT 0 NOT NULL,
  "tokens_output" integer DEFAULT 0 NOT NULL,
  "tokens_reasoning" integer DEFAULT 0 NOT NULL,
  "tokens_cache_read" integer DEFAULT 0 NOT NULL,
  "tokens_cache_write" integer DEFAULT 0 NOT NULL,
  "revert" text,
  "permission" text,
  "agent" text,
  "model" text,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "time_compacting" integer,
  "time_archived" integer,
  CONSTRAINT "fk_session_project_id_project_id_fk" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE
);

CREATE TABLE "message" (
  "id" text PRIMARY KEY,
  "session_id" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "data" text NOT NULL,
  CONSTRAINT "fk_message_session_id_session_id_fk" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE CASCADE
);

CREATE TABLE "part" (
  "id" text PRIMARY KEY,
  "message_id" text NOT NULL,
  "session_id" text NOT NULL,
  "time_created" integer NOT NULL,
  "time_updated" integer NOT NULL,
  "data" text NOT NULL,
  CONSTRAINT "fk_part_message_id_message_id_fk" FOREIGN KEY ("message_id") REFERENCES "message"("id") ON DELETE CASCADE
);
`;
