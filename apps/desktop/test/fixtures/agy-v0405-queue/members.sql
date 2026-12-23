PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE managed_sessions(id TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE managed_commands(request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, fingerprint TEXT NOT NULL, phase TEXT NOT NULL, result TEXT, evidence TEXT, device_id TEXT NOT NULL DEFAULT '', claim_version INTEGER NOT NULL DEFAULT 0, prune_after INTEGER);
INSERT INTO managed_commands VALUES('723462b5-bc62-423b-861a-2bc2911d276c','indexed-session','21d7796b5ee9f1ab62bbf4840ed9800232df3bb8d7933071ed026e5fc666b82e','resolved','{"accepted":true,"completed":false,"controlOutcome":"accepted","requestId":"723462b5-bc62-423b-861a-2bc2911d276c","sessionId":"indexed-session","runtimeBootId":"boot","queuedSubmission":{"id":"3b2c7586-d286-4434-9d48-23b44d32ec3f","requestId":"c26dfd4f-0f40-499b-85e1-2b6e6b504a59","clientUserMessageId":"723462b5-bc62-423b-861a-2bc2911d276c","status":"pending"}}','{"operation":"queue-add","workspaceId":"workspace","executionMode":"antigravity-acp-managed","runtimeBootId":"boot","projectAgentLeadCreatedAt":"2026-12-07T00:00:00.000Z"}','device-a',1,1798664891722);
CREATE TABLE managed_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, event_id TEXT NOT NULL, event TEXT NOT NULL, UNIQUE(session_id,event_id));
CREATE TABLE provider_activation_work (kind TEXT, owner TEXT, item TEXT, PRIMARY KEY(kind,owner,item)) WITHOUT ROWID;
INSERT INTO provider_activation_work VALUES('queue','serial-session-queue:indexed-session:19cccf7c120acef0f322edba16e898b20014cac7554042e4b365cd8a3cf4353b','["3b2c7586-d286-4434-9d48-23b44d32ec3f","723462b5-bc62-423b-861a-2bc2911d276c"]');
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
CREATE TABLE worker_report_deliveries (
    session_id TEXT NOT NULL, report_id TEXT NOT NULL, view TEXT NOT NULL,
    PRIMARY KEY(session_id, report_id)
  );
INSERT INTO worker_report_deliveries VALUES('indexed-session','2fd92ab1-0082-491d-9ad2-476511fb0612','{"reportId":"2fd92ab1-0082-491d-9ad2-476511fb0612","parts":[],"omittedDetails":true}');
INSERT INTO worker_report_deliveries VALUES('indexed-session','8f64718b-03d0-4bff-b5a4-1b65a7ae665e','{"reportId":"8f64718b-03d0-4bff-b5a4-1b65a7ae665e","parts":[],"omittedDetails":true}');
CREATE TABLE worker_report_messages (
    session_id TEXT NOT NULL, proof_type TEXT NOT NULL, proof_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL, report_ids TEXT NOT NULL,
    PRIMARY KEY(session_id, proof_type, proof_id, fingerprint)
  );
INSERT INTO worker_report_messages VALUES('indexed-session','request','723462b5-bc62-423b-861a-2bc2911d276c','4014b8870c71b18f689a806d24f81f289dd005f1b10205208990071bc423eb98','["2fd92ab1-0082-491d-9ad2-476511fb0612","8f64718b-03d0-4bff-b5a4-1b65a7ae665e"]');
CREATE TABLE claude_host_states(session_id TEXT PRIMARY KEY, record TEXT NOT NULL);
INSERT INTO claude_host_states VALUES('serial-session-queue:indexed-session:19cccf7c120acef0f322edba16e898b20014cac7554042e4b365cd8a3cf4353b','{"version":1,"bootId":"boot","revision":1,"title":null,"settings":{},"paused":false,"reason":null,"goal":null,"work":[{"id":"3b2c7586-d286-4434-9d48-23b44d32ec3f","requestId":"c26dfd4f-0f40-499b-85e1-2b6e6b504a59","originRequestId":"723462b5-bc62-423b-861a-2bc2911d276c","deviceId":"device-a","originDeviceId":"device-a","kind":"queue","status":"pending","input":"Carried","createdAt":"2026-12-23T21:08:11.721Z","requiresAttachments":false,"report":null,"usage":null}],"settledRequests":[]}');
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
