PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE managed_sessions(id TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE managed_commands(request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, fingerprint TEXT NOT NULL, phase TEXT NOT NULL, result TEXT, evidence TEXT, device_id TEXT NOT NULL DEFAULT '', claim_version INTEGER NOT NULL DEFAULT 0, prune_after INTEGER);
INSERT INTO managed_commands VALUES('0f8875a0-6985-4af2-b727-760678ec4073','indexed-session','dd6feabdd83abaf59231878ad18f31c3b7cbb6a17777141f487f21e22ed34a32','resolved','{"accepted":true,"completed":false,"controlOutcome":"accepted","requestId":"0f8875a0-6985-4af2-b727-760678ec4073","sessionId":"indexed-session","runtimeBootId":"boot","queuedSubmission":{"id":"d8a864c5-2490-421e-86b3-de8f761cb1ce","requestId":"16a41e21-e3b2-48c0-acef-cbb835268690","clientUserMessageId":"0f8875a0-6985-4af2-b727-760678ec4073","status":"pending"}}','{"operation":"queue-add","workspaceId":"workspace","executionMode":"antigravity-acp-managed","runtimeBootId":"boot"}','device-a',1,1798664891740);
CREATE TABLE managed_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, event_id TEXT NOT NULL, event TEXT NOT NULL, UNIQUE(session_id,event_id));
CREATE TABLE provider_activation_work (kind TEXT, owner TEXT, item TEXT, PRIMARY KEY(kind,owner,item)) WITHOUT ROWID;
INSERT INTO provider_activation_work VALUES('queue','serial-session-queue:indexed-session:19cccf7c120acef0f322edba16e898b20014cac7554042e4b365cd8a3cf4353b','["d8a864c5-2490-421e-86b3-de8f761cb1ce","0f8875a0-6985-4af2-b727-760678ec4073"]');
CREATE TABLE orchestration_leads(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
INSERT INTO orchestration_leads VALUES('indexed-session','{"sessionId":"indexed-session","deviceId":"device-a","createdAt":"2026-12-07T00:00:00.000Z","paused":false,"reason":null,"scope":{"workspaceIds":["workspace"],"policies":[],"maxLanes":32,"maxAutoTurns":25,"stallMinutes":10,"approvals":[],"answers":false},"version":1,"bootId":"boot","revision":1,"autoTurns":0,"lanes":[],"records":[],"reportKeysImported":true,"pendingReports":[]}');
CREATE TABLE orchestration_report_keys (
    lead_id TEXT NOT NULL REFERENCES orchestration_leads(session_id) ON DELETE CASCADE,
    lane_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    PRIMARY KEY (lead_id, lane_id, event_key)
  ) WITHOUT ROWID;
CREATE TABLE orchestration_worker_tasks (
    lead_id TEXT NOT NULL REFERENCES orchestration_leads(session_id) ON DELETE CASCADE,
    lane_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    source TEXT NOT NULL,
    turn_id TEXT,
    UNIQUE (lead_id, lane_id, request_id)
  );
CREATE TABLE orchestration_worker_turn_aliases (
    lead_id TEXT NOT NULL REFERENCES orchestration_leads(session_id) ON DELETE CASCADE,
    lane_id TEXT NOT NULL,
    alias TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    PRIMARY KEY (lead_id, lane_id, alias)
  ) WITHOUT ROWID;
CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
INSERT INTO claude_host_states VALUES('serial-session-queue:indexed-session:19cccf7c120acef0f322edba16e898b20014cac7554042e4b365cd8a3cf4353b','{"version":1,"bootId":"boot","revision":1,"title":null,"settings":{},"paused":false,"reason":null,"goal":null,"work":[{"id":"d8a864c5-2490-421e-86b3-de8f761cb1ce","requestId":"16a41e21-e3b2-48c0-acef-cbb835268690","originRequestId":"0f8875a0-6985-4af2-b727-760678ec4073","deviceId":"device-a","originDeviceId":"device-a","kind":"queue","status":"pending","input":"Ordinary","createdAt":"2026-12-23T21:08:11.740Z","requiresAttachments":false,"report":null,"usage":null}],"settledRequests":[]}');
CREATE TRIGGER managed_commands_prune_insert AFTER INSERT ON managed_commands
      WHEN CASE WHEN NEW.phase='resolved' AND json_valid(NEW.result)
  THEN json_extract(NEW.result,'$.reason') IS NOT 'control-outcome-unconfirmed' AND
    (COALESCE(json_extract(NEW.result,'$.controlOutcome'), '') IN ('accepted','not-dispatched') OR
     (json_extract(NEW.result,'$.controlOutcome') IS NULL AND (
       json_type(NEW.result,'$.accepted') IN ('true','false') OR
       json_type(NEW.result,'$.reconciled')='true'
     )))
  ELSE 0 END
      BEGIN UPDATE managed_commands SET prune_after=CAST(unixepoch('subsec') * 1000 AS INTEGER) + 604800000 WHERE request_id=NEW.request_id; END;
CREATE TRIGGER managed_commands_prune_update AFTER UPDATE OF phase,result ON managed_commands
      WHEN NEW.prune_after IS OLD.prune_after AND (NEW.phase IS NOT OLD.phase OR NEW.result IS NOT OLD.result)
      BEGIN UPDATE managed_commands SET prune_after=CASE WHEN CASE WHEN NEW.phase='resolved' AND json_valid(NEW.result)
  THEN json_extract(NEW.result,'$.reason') IS NOT 'control-outcome-unconfirmed' AND
    (COALESCE(json_extract(NEW.result,'$.controlOutcome'), '') IN ('accepted','not-dispatched') OR
     (json_extract(NEW.result,'$.controlOutcome') IS NULL AND (
       json_type(NEW.result,'$.accepted') IN ('true','false') OR
       json_type(NEW.result,'$.reconciled')='true'
     )))
  ELSE 0 END THEN CAST(unixepoch('subsec') * 1000 AS INTEGER) + 604800000 END
        WHERE request_id=NEW.request_id; END;
CREATE INDEX managed_commands_prune_pending ON managed_commands(prune_after)
      WHERE prune_after IS NULL AND (CASE WHEN phase='resolved' AND json_valid(result)
  THEN json_extract(result,'$.reason') IS NOT 'control-outcome-unconfirmed' AND
    (COALESCE(json_extract(result,'$.controlOutcome'), '') IN ('accepted','not-dispatched') OR
     (json_extract(result,'$.controlOutcome') IS NULL AND (
       json_type(result,'$.accepted') IN ('true','false') OR
       json_type(result,'$.reconciled')='true'
     )))
  ELSE 0 END);
CREATE INDEX managed_commands_prune_due ON managed_commands(prune_after) WHERE prune_after>0;
CREATE INDEX orchestration_worker_tasks_turn
    ON orchestration_worker_tasks(lead_id, lane_id, turn_id);
CREATE INDEX orchestration_worker_turn_aliases_turn
    ON orchestration_worker_turn_aliases(lead_id, lane_id, turn_id);
COMMIT;
