PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE managed_sessions(id TEXT PRIMARY KEY, record TEXT NOT NULL);
CREATE TABLE managed_commands(request_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, fingerprint TEXT NOT NULL, phase TEXT NOT NULL, result TEXT, evidence TEXT, device_id TEXT NOT NULL DEFAULT '', claim_version INTEGER NOT NULL DEFAULT 0, prune_after INTEGER);
INSERT INTO managed_commands VALUES('e430e767-a57a-44b4-967e-4172dbf6b192','indexed-session','74c385dfa41042eacfb54cac003fe941de661f212305e89eae345c9b822922d6','resolved','{"accepted":true,"completed":false,"controlOutcome":"accepted","requestId":"e430e767-a57a-44b4-967e-4172dbf6b192","sessionId":"indexed-session","runtimeBootId":"boot","queuedSubmission":{"id":"bbdaac99-5615-4f20-ba4d-72c3ae08d713","requestId":"ab37e907-012a-4069-8dfd-70e9131c9596","clientUserMessageId":"e430e767-a57a-44b4-967e-4172dbf6b192","status":"pending"}}','{"operation":"queue-add","workspaceId":"workspace","executionMode":"antigravity-acp-managed","runtimeBootId":"boot"}','device-a',1,1798679648248);
INSERT INTO managed_commands VALUES('e58821a9-5afc-4c54-b6cc-ee5c1a1fcc35','indexed-session','5cc29ec17f098642602d1ce021715fa670fe35c6e47ea362b6fd06a4d640d8ce','resolved','{"accepted":true,"completed":false,"controlOutcome":"accepted","status":"queued","sessionId":"indexed-session","requestId":"e58821a9-5afc-4c54-b6cc-ee5c1a1fcc35","runtimeBootId":"boot","queuedSubmission":{"id":"e58821a9-5afc-4c54-b6cc-ee5c1a1fcc35","requestId":"046ef633-a4ab-470f-af52-f07861b31ede","clientUserMessageId":"e58821a9-5afc-4c54-b6cc-ee5c1a1fcc35","status":"pending"}}','{"executionMode":"antigravity-acp-managed","workspaceId":"workspace","expectedRevision":4,"runtimeBootId":"boot","operation":"send"}','device-a',1,1798679648252);
CREATE TABLE managed_events(sequence INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, event_id TEXT NOT NULL, event TEXT NOT NULL, UNIQUE(session_id,event_id));
CREATE TABLE provider_activation_work (kind TEXT, owner TEXT, item TEXT, PRIMARY KEY(kind,owner,item)) WITHOUT ROWID;
INSERT INTO provider_activation_work VALUES('queue','serial-session-queue:indexed-session:19cccf7c120acef0f322edba16e898b20014cac7554042e4b365cd8a3cf4353b','["bbdaac99-5615-4f20-ba4d-72c3ae08d713","e430e767-a57a-44b4-967e-4172dbf6b192"]');
INSERT INTO provider_activation_work VALUES('queue','serial-session-queue:indexed-session:19cccf7c120acef0f322edba16e898b20014cac7554042e4b365cd8a3cf4353b','["e58821a9-5afc-4c54-b6cc-ee5c1a1fcc35","e58821a9-5afc-4c54-b6cc-ee5c1a1fcc35"]');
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
INSERT INTO claude_host_states VALUES('serial-session-queue:indexed-session:19cccf7c120acef0f322edba16e898b20014cac7554042e4b365cd8a3cf4353b','{"version":1,"bootId":"boot","revision":2,"title":null,"settings":{},"paused":false,"reason":null,"goal":null,"work":[{"id":"bbdaac99-5615-4f20-ba4d-72c3ae08d713","requestId":"ab37e907-012a-4069-8dfd-70e9131c9596","originRequestId":"e430e767-a57a-44b4-967e-4172dbf6b192","deviceId":"device-a","originDeviceId":"device-a","kind":"queue","status":"pending","input":"Original legacy input","createdAt":"2026-12-24T01:14:08.247Z","requiresAttachments":false,"report":null,"usage":null},{"input":"Independent released personal message","requiresAttachments":false,"id":"e58821a9-5afc-4c54-b6cc-ee5c1a1fcc35","originRequestId":"e58821a9-5afc-4c54-b6cc-ee5c1a1fcc35","deviceId":"device-a","requestId":"046ef633-a4ab-470f-af52-f07861b31ede","originDeviceId":"device-a","kind":"queue","status":"pending","createdAt":"2026-12-24T01:14:08.251Z","report":null,"usage":null}],"settledRequests":[]}');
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
