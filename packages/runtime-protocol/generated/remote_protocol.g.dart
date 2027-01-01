// Generated from packages/runtime-protocol/remote-contract.json (contract v1). Do not edit.

abstract final class AgentKibRemoteContract {
  static const remoteContractVersion = 1;

  static const protocolVersion = 17;

  static const conversationProtocolVersion = 2;

  static const remoteVersions = {
    "runtime": {
      "major": 17,
      "minimum": 17,
    },
    "conversation": {
      "major": 2,
      "minimum": 2,
    },
    "remoteApi": {
      "major": 1,
      "minimum": 1,
    },
    "hostDiscovery": {
      "advertised": 1,
      "accepted": [
        1,
        2,
      ],
    },
    "features": {
      "readStateVersion": 1,
      "readStateMarkVersion": 1,
      "sessionStateVersion": 1,
      "projectAgentAssignmentVersion": 1,
      "projectAgentResumeGuardVersion": 1,
      "projectAgentTeamTemplateVersion": 1,
      "taskSummaryVersion": 1,
      "sendAdmissionVersion": 1,
      "sendQueueVersion": 1,
      "sendScopeVersion": 1,
      "approvalRulesVersion": 1,
      "approvalAuditVersion": 1,
      "pushPolicyVersion": 2,
      "pushActivityVersion": 1,
      "pendingInteractions": 1,
      "answerNotesVersion": 1,
      "push": 1,
      "approvalActionsVersion": 1,
      "activityEnvelopeVersion": 2,
      "accountLoginProofVersion": 1,
      "directConnection": 1,
    },
  };

  static const remoteFeatureVersions = {
    "readStateVersion": 1,
    "readStateMarkVersion": 1,
    "sessionStateVersion": 1,
    "projectAgentAssignmentVersion": 1,
    "projectAgentResumeGuardVersion": 1,
    "projectAgentTeamTemplateVersion": 1,
    "taskSummaryVersion": 1,
    "sendAdmissionVersion": 1,
    "sendQueueVersion": 1,
    "sendScopeVersion": 1,
    "approvalRulesVersion": 1,
    "approvalAuditVersion": 1,
    "pushPolicyVersion": 2,
    "pushActivityVersion": 1,
    "pendingInteractions": 1,
    "answerNotesVersion": 1,
    "push": 1,
    "approvalActionsVersion": 1,
    "activityEnvelopeVersion": 2,
    "accountLoginProofVersion": 1,
    "directConnection": 1,
  };

  static const remoteCapabilities = {
    "info": {
      "read": "read",
      "send": "send",
      "approve": "approve",
    },
    "access": {
      "messageTextLimitBytes": "messageTextLimitBytes",
      "readStateVersion": "readStateVersion",
      "readStateMarkVersion": "readStateMarkVersion",
      "sessionStateVersion": "sessionStateVersion",
      "sessionStateProviders": "sessionStateProviders",
      "projectAgentAssignmentVersion": "projectAgentAssignmentVersion",
      "projectAgentResumeGuardVersion": "projectAgentResumeGuardVersion",
      "projectAgentTeamTemplateVersion": "projectAgentTeamTemplateVersion",
      "taskSummaryVersion": "taskSummaryVersion",
      "sendAdmissionVersion": "sendAdmissionVersion",
      "sendQueueVersion": "sendQueueVersion",
      "sendScopeVersion": "sendScopeVersion",
      "approvalRulesVersion": "approvalRulesVersion",
      "approvalAuditVersion": "approvalAuditVersion",
      "pushPolicyVersion": "pushPolicyVersion",
      "pushActivityVersion": "pushActivityVersion",
      "pendingInteractions": "pendingInteractions",
      "answerNotesVersion": "answerNotesVersion",
      "push": "push",
      "historySearch": "historySearch",
      "sessionHistoryOutline": "sessionHistoryOutline",
      "sessionSummary": "sessionSummary",
      "accountLogin": "accountLogin",
      "disabledSessionProviders": "disabledSessionProviders",
      "directConnection": "directConnection",
    },
    "live": {
      "blockIdentityProjection": "blockIdentityProjection",
      "sendScope": "sendScope",
    },
    "session": {
      "stopPausesQueue": "stop-pauses-queue",
    },
    "device": {
      "send": "send",
      "approve": "approve",
      "manage": "manage",
      "files": "files",
      "attachments": "attachments",
      "advancedControl": "advancedControl",
      "organize": "organize",
      "settings": "settings",
      "extendedApproval": "extendedApproval",
    },
    "runtime": [
      "shared-schema-15",
      "preferences",
      "quit-work",
      "cached-workspace-reads",
      "workspace-writes",
      "discovery-persistence",
      "native-assets",
      "manifest-import",
      "context-preview",
      "context-doctor",
      "changesets",
      "catalog",
      "catalog-display-cache",
      "catalog-scope-proof",
      "catalog-read-caller",
      "session-scope-proof",
      "session-scope-http-refusals",
      "claude-send-admission-v1",
      "claude-send-admission-phases",
      "project-agent-resume-guard-v1",
      "memory",
      "native-memory",
      "git",
      "insight-reads",
      "session-cache",
      "session-events",
      "session-index",
      "skills",
      "agent-tools",
      "obsidian",
      "mcp",
      "remote-gateways",
      "workspace-storage",
      "quota-collection",
    ],
  };

  static const sessionMessageLimits = {
    "legacyCharacters": 16000,
    "legacyBytes": 16384,
    "bytes": 655360,
    "requestBodyBytes": 4194304,
  };

  static const remoteConversationEvents = {
    "userMessage": {
      "kind": "user-message",
    },
    "agentMessage": {
      "kind": "agent-message",
    },
    "toolSummary": {
      "kind": "tool-summary",
    },
    "compactionBoundary": {
      "kind": "compaction-boundary",
      "timestampField": "timestamp",
      "triggerField": "compaction_trigger",
      "triggers": [
        "auto",
        "manual",
        "unknown",
      ],
    },
  };

  static const remoteConversationInputCorrelation = {
    "eventField": "clientUserMessageId",
    "receiptField": "nativeMessageId",
    "optional": true,
    "receiptNull": "stop-waiting-for-native-row",
  };

  static const remoteConversationClaudeUpdates = {
    "eventField": "claude_update_summary",
    "query": "claudeUpdates",
    "queryValue": "1",
    "desktopSubscriptionArgument": true,
    "peerEventCapability": "claude-update-summary",
  };

  static const remoteConversationBlockIdentityContract = {
    "field": "block_identity",
    "optional": true,
    "locations": [
      "history.events",
      "snapshot.items",
      "item-upsert",
      "text-delta",
    ],
    "nullMeaning": "Unverified preview. Identity-aware readers withdraw the matching preview.",
    "absentMeaning": "Use legacy reconciliation for this item or delta.",
    "sourceScope": {
      "field": "block_source_scope",
      "snapshotField": "blockSourceScope",
      "optional": true,
      "location": "history",
      "description": "Verified primary transcript generation, even when no history event has a block identity. A snapshot's proof also scopes its native deletion marks.",
    },
    "projection": {
      "value": true,
      "executionMode": "claude-managed",
      "description": "Render the individual blocks. Older readers can still display streamText.",
    },
    "schema": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "scope",
        "message",
        "index",
        "kind",
      ],
      "properties": {
        "scope": {
          "type": "string",
          "pattern": "^[A-Za-z0-9_-]{22}\$",
          "description": "Opaque transcript generation within this runtime.",
        },
        "message": {
          "type": "string",
          "pattern": "^[A-Za-z0-9_-]{22}\$",
          "description": "Opaque API message identity scoped to the transcript generation.",
        },
        "index": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991,
          "description": "Zero-based position in the API message's content.",
        },
        "kind": {
          "type": "string",
          "enum": [
            "text",
            "tool-use",
          ],
        },
      },
    },
  };

  static const remoteHeaders = {
    "protocol": "X-AgentKib-Protocol",
  };

  static const remoteControlOutcomes = {
    "notDispatched": "not-dispatched",
    "unknown": "unknown",
  };

  static const remoteSendQueueContract = {
    "operations": [
      "send",
      "queue-add",
    ],
    "requestFields": {
      "type": "object",
      "additionalProperties": false,
      "required": [],
      "properties": {
        "allowQueue": {
          "const": true,
          "description": "Opt in only when access advertises sendQueueVersion 1. Omission keeps the existing send behavior.",
        },
      },
    },
    "queuedAck": {
      "type": "object",
      "required": [
        "requestId",
        "accepted",
        "completed",
        "status",
        "queuedSubmission",
      ],
      "properties": {
        "requestId": {
          "type": "string",
          "description": "Original client request ID, also used to reconcile or replay this acknowledgement.",
        },
        "accepted": {
          "const": true,
        },
        "completed": {
          "const": false,
        },
        "status": {
          "const": "queued",
          "description": "The host durably owns the input. No native dispatch has been confirmed.",
        },
        "queuedSubmission": {
          "type": "object",
          "required": [
            "id",
            "clientUserMessageId",
            "status",
          ],
          "properties": {
            "id": {
              "type": "string",
              "minLength": 1,
            },
            "clientUserMessageId": {
              "type": "string",
              "description": "Matches the original client request ID, not the future dispatch attempt.",
            },
            "requestId": {
              "type": "string",
            },
            "status": {
              "const": "pending",
            },
          },
        },
      },
    },
  };

  static const remoteSendScopeContract = {
    "accessField": "sendScopeVersion",
    "liveField": "sendScope",
    "operations": [
      "send",
      "queue-add",
    ],
    "requestFields": {
      "type": "object",
      "additionalProperties": false,
      "required": [],
      "properties": {
        "expectedSendScope": {
          "\$ref": "#/\$defs/SendScope",
          "description": "The send scope captured when the user chose to send or queue the message.",
        },
      },
      "\$defs": {
        "SendScope": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "workspaceId",
            "runtimeBootId",
            "bindingId",
          ],
          "properties": {
            "workspaceId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 256,
            },
            "runtimeBootId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 256,
            },
            "bindingId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 256,
            },
          },
        },
      },
    },
    "schema": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "workspaceId",
        "runtimeBootId",
        "bindingId",
      ],
      "properties": {
        "workspaceId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256,
        },
        "runtimeBootId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256,
        },
        "bindingId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256,
        },
      },
    },
  };

  static const remoteNotificationPolicyContract = {
    "legacyVersion": 1,
    "requestVersionQuery": "pushPolicyVersion",
    "workerResults": {
      "field": "workerResults",
      "default": false,
    },
  };

  static const remoteWorkerDispatchContract = {
    "field": "worker_dispatch",
    "eventKind": [
      "tool-summary",
      "user-message",
    ],
    "optional": true,
    "schema": {
      "oneOf": [
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "dispatchId",
            "direction",
            "source",
            "peer",
          ],
          "properties": {
            "dispatchId": {
              "type": "string",
              "minLength": 1,
            },
            "direction": {
              "const": "sent",
            },
            "source": {
              "const": "worker-send",
            },
            "peer": {
              "\$ref": "#/\$defs/WorkerDispatchPeer",
            },
            "operation": {
              "type": "string",
              "enum": [
                "send",
                "steer",
                "queue-add",
              ],
            },
            "title": {
              "type": "string",
            },
            "status": {
              "\$ref": "#/\$defs/WorkerDispatchStatus",
            },
            "reason": {
              "type": "string",
              "minLength": 1,
            },
            "preservationReason": {
              "type": "string",
              "minLength": 1,
            },
            "capabilityReason": {
              "type": "string",
              "minLength": 1,
            },
            "preservationSource": {
              "type": "string",
              "minLength": 1,
            },
            "observationWindow": {
              "type": "string",
              "minLength": 1,
            },
            "requestId": {
              "type": "string",
              "minLength": 1,
            },
            "preservationState": {
              "\$ref": "#/\$defs/WorkerUnknownPreservationState",
            },
            "version": {
              "type": "string",
              "minLength": 1,
            },
            "evidenceVersion": {
              "type": "string",
              "minLength": 1,
            },
            "unknownSince": {
              "type": "number",
              "minimum": 0,
            },
            "observationSequence": {
              "type": "number",
              "minimum": 0,
            },
            "integrity": {
              "type": "string",
              "minLength": 1,
            },
            "readCompleteness": {
              "type": "string",
              "minLength": 1,
            },
            "draftProjection": {
              "\$ref": "#/\$defs/WorkerUnknownPreservationDraft",
            },
            "relatedContentProjection": {
              "type": "array",
              "items": {
                "\$ref": "#/\$defs/WorkerUnknownPreservationRelatedContent",
              },
            },
            "recheckAvailable": {
              "type": "boolean",
            },
            "explicitNewIntentAvailable": {
              "type": "boolean",
            },
          },
        },
        {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "dispatchId",
            "direction",
            "source",
            "peer",
          ],
          "properties": {
            "dispatchId": {
              "type": "string",
              "minLength": 1,
            },
            "direction": {
              "const": "received",
            },
            "source": {
              "type": "string",
              "enum": [
                "worker-send",
                "host-forwarded",
              ],
            },
            "peer": {
              "\$ref": "#/\$defs/WorkerDispatchPeer",
            },
            "title": {
              "type": "string",
            },
            "bodyStart": {
              "type": "integer",
              "minimum": 0,
              "description": "UTF-16 offset into the original message content.",
            },
          },
        },
      ],
      "\$defs": {
        "WorkerDispatchPeer": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "label",
          ],
          "dependentRequired": {
            "messageId": [
              "sessionId",
            ],
          },
          "properties": {
            "label": {
              "type": "string",
              "minLength": 1,
            },
            "role": {
              "type": "string",
            },
            "sessionId": {
              "type": "string",
              "minLength": 1,
              "description": "Only present when the reader may access the peer session.",
            },
            "messageId": {
              "type": "string",
              "minLength": 1,
            },
          },
        },
        "WorkerDispatchStatus": {
          "type": "string",
          "enum": [
            "sent",
            "queued",
            "not-dispatched",
            "unknown",
          ],
        },
        "WorkerUnknownPreservationState": {
          "type": "string",
          "enum": [
            "unknown-unproven",
            "unknown-fenced",
            "observed-but-unsettled",
            "awaiting-explicit-action",
            "manual-hold",
          ],
        },
        "WorkerUnknownPreservationDraftItem": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "id",
            "label",
            "kind",
          ],
          "properties": {
            "id": {
              "type": "string",
              "minLength": 1,
            },
            "label": {
              "type": "string",
              "minLength": 1,
            },
            "kind": {
              "type": "string",
              "enum": [
                "attachment",
                "reference",
                "item",
              ],
            },
            "mime": {
              "type": "string",
            },
            "size": {
              "type": "number",
              "minimum": 0,
            },
            "hash": {
              "type": "string",
            },
            "version": {
              "type": "string",
            },
          },
        },
        "WorkerUnknownPreservationDraft": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "text",
            "items",
          ],
          "properties": {
            "text": {
              "type": "string",
            },
            "items": {
              "type": "array",
              "items": {
                "\$ref": "#/\$defs/WorkerUnknownPreservationDraftItem",
              },
            },
          },
        },
        "WorkerUnknownPreservationRelatedContent": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "id",
            "label",
            "kind",
            "observed",
          ],
          "properties": {
            "id": {
              "type": "string",
              "minLength": 1,
            },
            "label": {
              "type": "string",
              "minLength": 1,
            },
            "kind": {
              "type": "string",
              "enum": [
                "attachment",
                "reference",
                "item",
              ],
            },
            "mime": {
              "type": "string",
            },
            "size": {
              "type": "number",
              "minimum": 0,
            },
            "hash": {
              "type": "string",
            },
            "version": {
              "type": "string",
            },
            "observed": {
              "type": "boolean",
            },
          },
        },
      },
    },
  };

  static const remoteWorkerReportContract = {
    "field": "worker_reports",
    "eventKind": "user-message",
    "optional": true,
    "schema": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "reportId",
        "parts",
      ],
      "properties": {
        "reportId": {
          "type": "string",
          "description": "Identity of the recorded delivery.",
        },
        "omittedDetails": {
          "type": "boolean",
          "description": "Some details exceeded the delivery size budget.",
        },
        "parts": {
          "type": "array",
          "items": {
            "\$ref": "#/\$defs/WorkerReportPart",
          },
          "minItems": 1,
        },
      },
      "\$defs": {
        "WorkerReportKind": {
          "type": "string",
          "enum": [
            "turn-ended",
            "waiting-approval",
            "waiting-question",
            "stalled",
            "long-command",
            "restart-user-only",
            "restart-rate-limit",
            "restart-result",
            "offline",
            "recovered",
            "usage-limit",
            "interrupted-by-quit",
            "deferred-send",
            "user-intervention",
          ],
        },
        "WorkerReportWaitingItem": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "summary",
          ],
          "properties": {
            "kind": {
              "type": "string",
              "enum": [
                "command",
                "file-change",
                "question",
                "other",
              ],
            },
            "summary": {
              "type": "string",
            },
            "detail": {
              "type": "string",
            },
          },
        },
        "WorkerReportPart": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "kind",
            "workerSessionId",
            "workerName",
            "agent",
            "occurredAt",
            "requiresUser",
          ],
          "properties": {
            "kind": {
              "\$ref": "#/\$defs/WorkerReportKind",
            },
            "workerSessionId": {
              "type": "string",
            },
            "workerName": {
              "type": "string",
            },
            "agent": {
              "type": "string",
            },
            "workerRoleLabel": {
              "type": "string",
              "description": "Worker role label captured when this report was recorded.",
            },
            "occurredAt": {
              "type": "string",
              "description": "ISO 8601 event time, independent of delivery time.",
            },
            "eventId": {
              "type": "string",
              "description": "Stable identity of a single report event, independent of the delivery batch.",
            },
            "workerTurnId": {
              "type": "string",
              "description": "Verified Worker turn for this report, when known.",
            },
            "taskRequestIds": {
              "type": "array",
              "items": {
                "type": "string",
              },
              "minItems": 1,
              "description": "Dispatch requests verified to have started or joined this Worker turn.",
            },
            "requiresUser": {
              "type": "boolean",
            },
            "outcome": {
              "type": "string",
            },
            "durationMs": {
              "type": "integer",
              "minimum": 0,
            },
            "reply": {
              "type": "string",
              "description": "Worker reply Markdown captured for this report.",
            },
            "replyTruncated": {
              "type": "boolean",
            },
            "delegable": {
              "type": "boolean",
            },
            "waitingItems": {
              "type": "array",
              "items": {
                "\$ref": "#/\$defs/WorkerReportWaitingItem",
              },
            },
            "reasonCode": {
              "type": "string",
            },
            "resetAt": {
              "type": "string",
              "description": "ISO 8601 time.",
            },
            "autoContinueAt": {
              "type": "string",
              "description": "ISO 8601 time.",
            },
            "meta": {
              "type": "object",
              "additionalProperties": {
                "type": [
                  "string",
                  "number",
                  "boolean",
                ],
              },
            },
          },
        },
      },
    },
  };

  static const remoteWorkerRoleContract = {
    "operation": "worker-role",
    "controlOperation": "lead-worker-role",
    "input": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "label",
        "description",
      ],
      "properties": {
        "label": {
          "type": "string",
          "minLength": 1,
          "maxLength": 48,
        },
        "description": {
          "type": "string",
          "minLength": 1,
          "maxLength": 1200,
        },
      },
    },
    "view": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "label",
        "description",
        "updatedBy",
        "updatedAt",
      ],
      "properties": {
        "label": {
          "type": "string",
        },
        "description": {
          "type": "string",
        },
        "updatedBy": {
          "type": "string",
          "enum": [
            "user",
            "project-agent",
          ],
        },
        "updatedAt": {
          "type": "string",
          "description": "ISO 8601 edit time.",
        },
      },
    },
    "change": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "workerSessionId",
        "roleLabel",
        "updatedBy",
        "updatedAt",
      ],
      "properties": {
        "workerSessionId": {
          "type": "string",
        },
        "roleLabel": {
          "type": [
            "string",
            "null",
          ],
          "description": "The saved label, or null when the role was cleared.",
        },
        "updatedBy": {
          "type": "string",
          "enum": [
            "user",
            "project-agent",
          ],
        },
        "updatedAt": {
          "type": "string",
          "description": "ISO 8601 edit time.",
        },
      },
    },
  };

  static const remoteProjectAgentAssignmentContract = {
    "optionsOperation": "lead-assignment-options",
    "assignOperation": "lead-assign-workers",
    "assignSuccessOutcome": "accepted",
  };

  static const remoteProjectAgentResumeGuardContract = {
    "runtimeCapability": "project-agent-resume-guard-v1",
    "statusField": "resumeGuardVersion",
    "guardField": "resumeGuard",
    "resumeOperation": "resume-if-paused",
    "resumeControlOperation": "lead-resume-if-paused",
    "reauthorizeOperation": "reauthorize-if-paused",
    "reauthorizeControlOperation": "lead-reauthorize-if-paused",
    "staleRefusal": "stale_state",
    "proof": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "version",
        "pauseId",
        "context",
      ],
      "properties": {
        "version": {
          "const": 1,
        },
        "pauseId": {
          "type": "string",
          "pattern": "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\$",
        },
        "context": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}\$",
        },
      },
    },
    "input": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "operation",
        "sessionId",
        "expectedPauseId",
        "expectedContext",
      ],
      "properties": {
        "operation": {
          "enum": [
            "resume-if-paused",
            "reauthorize-if-paused",
          ],
        },
        "sessionId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256,
        },
        "expectedPauseId": {
          "type": "string",
          "pattern": "^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\$",
        },
        "expectedContext": {
          "type": "string",
          "pattern": "^[a-f0-9]{64}\$",
        },
      },
    },
  };

  static const remoteProjectAgentTeamTemplateContract = {
    "overviewField": "team",
    "optional": true,
    "readOperation": "lead-team-template",
    "saveOperation": "lead-team-template-save",
    "coverOperation": "lead-team-template-cover",
    "readQueryOperation": "lead-team-template",
    "saveWireOperation": "team-template-save",
    "coverWireOperation": "team-template-cover",
    "assignmentField": "teamPosition",
    "roleIdField": "roleId",
    "positionIdField": "positionId",
    "limits": {
      "maxToolBytes": 4000,
      "maxTemplateBytes": 16384,
    },
    "\$defs": {
      "ProjectAgentTeamJudgment": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "id",
          "label",
        ],
        "properties": {
          "id": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "label": {
            "type": "string",
            "minLength": 1,
            "maxLength": 80,
          },
        },
      },
      "ProjectAgentTeamRole": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "roleId",
          "label",
          "description",
          "judgments",
        ],
        "properties": {
          "roleId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "label": {
            "type": "string",
            "minLength": 1,
            "maxLength": 48,
          },
          "description": {
            "type": "string",
            "minLength": 1,
            "maxLength": 280,
          },
          "judgments": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamJudgment",
            },
            "maxItems": 8,
          },
        },
      },
      "ProjectAgentTeamSuggestion": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "agent",
        ],
        "properties": {
          "agent": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "model": {
            "type": "string",
            "minLength": 1,
            "maxLength": 128,
            "description": "Omitted means native default.",
          },
          "effort": {
            "type": "string",
            "minLength": 1,
            "maxLength": 32,
          },
        },
      },
      "ProjectAgentTeamPosition": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "positionId",
          "roleId",
          "suggestion",
        ],
        "properties": {
          "positionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "roleId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "suggestion": {
            "\$ref": "#/\$defs/ProjectAgentTeamSuggestion",
          },
          "openingMessage": {
            "type": "string",
            "minLength": 1,
            "maxLength": 300,
          },
        },
      },
      "ProjectAgentTeamTier": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "workers",
          "positions",
        ],
        "properties": {
          "workers": {
            "type": "integer",
            "minimum": 2,
            "maximum": 8,
          },
          "positions": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64,
              "pattern": "^[a-z][a-z0-9-]*\$",
            },
            "maxItems": 8,
          },
        },
      },
      "ProjectAgentTeamStage": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "roles",
        ],
        "properties": {
          "roles": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64,
              "pattern": "^[a-z][a-z0-9-]*\$",
            },
            "maxItems": 8,
          },
          "userApproval": {
            "const": true,
          },
        },
      },
      "ProjectAgentTeamRule": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "ruleId",
          "label",
          "stages",
        ],
        "properties": {
          "ruleId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "label": {
            "type": "string",
            "minLength": 1,
            "maxLength": 80,
          },
          "stages": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamStage",
            },
            "maxItems": 10,
          },
        },
      },
      "ProjectAgentTeamTemplate": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "templateId",
          "label",
          "roles",
          "positions",
          "tiers",
          "rules",
        ],
        "properties": {
          "templateId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "label": {
            "type": "string",
            "minLength": 1,
            "maxLength": 80,
          },
          "builtin": {
            "const": true,
          },
          "leadSuggestion": {
            "\$ref": "#/\$defs/ProjectAgentTeamSuggestion",
          },
          "roles": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamRole",
            },
            "maxItems": 12,
          },
          "positions": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamPosition",
            },
            "maxItems": 8,
          },
          "tiers": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamTier",
            },
            "maxItems": 7,
          },
          "rules": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamRule",
            },
            "maxItems": 16,
          },
        },
      },
      "ProjectAgentTeamBinding": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "positionId",
          "sessionId",
        ],
        "properties": {
          "positionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "sessionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256,
          },
        },
      },
      "ProjectAgentTeamRosterEntry": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "positionId",
          "roleId",
          "status",
        ],
        "properties": {
          "positionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "roleId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "status": {
            "type": "string",
            "enum": [
              "vacant",
              "assigned",
              "quota",
              "offline",
              "paused",
            ],
          },
          "sessionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256,
            "description": "Omitted when there is no visible assignment.",
          },
          "worker": {
            "type": "string",
            "minLength": 1,
            "maxLength": 128,
          },
          "resetsAt": {
            "type": "integer",
            "minimum": 0,
          },
          "temporaryCover": {
            "const": true,
          },
        },
      },
      "ProjectAgentTeamResponsibility": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "roleId",
          "judgmentIds",
        ],
        "properties": {
          "roleId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "judgmentIds": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64,
              "pattern": "^[a-z][a-z0-9-]*\$",
            },
            "maxItems": 8,
          },
          "workers": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 128,
            },
            "maxItems": 8,
          },
        },
      },
      "ProjectAgentTeamBoundary": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "delegate",
          "cover",
          "userReserved",
        ],
        "properties": {
          "delegate": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamResponsibility",
            },
            "maxItems": 12,
          },
          "cover": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamResponsibility",
            },
            "maxItems": 12,
          },
          "userReserved": {
            "type": "array",
            "items": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64,
              "pattern": "^[a-z][a-z0-9-]*\$",
            },
            "maxItems": 8,
          },
        },
      },
      "ProjectAgentTeamOverview": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "revision",
          "teamRevision",
          "templateId",
          "positions",
        ],
        "properties": {
          "revision": {
            "type": "integer",
            "minimum": 0,
            "description": "Shared workspace template revision.",
          },
          "teamRevision": {
            "type": "integer",
            "minimum": 0,
            "description": "This lead's tier, positions and temporary cover revision.",
          },
          "templateId": {
            "oneOf": [
              {
                "type": "string",
                "minLength": 1,
                "maxLength": 64,
                "pattern": "^[a-z][a-z0-9-]*\$",
              },
              {
                "const": null,
              },
            ],
          },
          "tier": {
            "type": "integer",
            "minimum": 2,
            "maximum": 8,
          },
          "positions": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamRosterEntry",
            },
            "maxItems": 8,
          },
          "boundary": {
            "\$ref": "#/\$defs/ProjectAgentTeamBoundary",
          },
        },
      },
      "ProjectAgentTeamSuggestionView": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "templateId",
          "positionId",
          "status",
        ],
        "properties": {
          "templateId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "positionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "status": {
            "type": "string",
            "enum": [
              "available",
              "agent-unregistered",
              "agent-unavailable",
              "model-unavailable",
            ],
          },
        },
      },
      "ProjectAgentTeamSettings": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "workspaceId",
          "team",
          "templates",
          "suggestions",
        ],
        "properties": {
          "workspaceId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256,
          },
          "team": {
            "\$ref": "#/\$defs/ProjectAgentTeamOverview",
          },
          "templates": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamTemplate",
            },
            "maxItems": 16,
          },
          "suggestions": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamSuggestionView",
            },
            "maxItems": 128,
          },
        },
      },
      "ProjectAgentTeamSaveInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "operation",
          "sessionId",
          "expectedRevision",
          "expectedTeamRevision",
          "templateId",
        ],
        "properties": {
          "operation": {
            "const": "lead-team-template-save",
          },
          "sessionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256,
          },
          "expectedRevision": {
            "type": "integer",
            "minimum": 0,
          },
          "expectedTeamRevision": {
            "type": "integer",
            "minimum": 0,
          },
          "templateId": {
            "oneOf": [
              {
                "type": "string",
                "minLength": 1,
                "maxLength": 64,
                "pattern": "^[a-z][a-z0-9-]*\$",
              },
              {
                "const": null,
              },
            ],
          },
          "tier": {
            "type": "integer",
            "minimum": 2,
            "maximum": 8,
          },
          "template": {
            "\$ref": "#/\$defs/ProjectAgentTeamTemplate",
          },
          "confirmedRemovals": {
            "type": "array",
            "items": {
              "\$ref": "#/\$defs/ProjectAgentTeamBinding",
            },
            "maxItems": 8,
          },
        },
      },
      "ProjectAgentTeamCoverInput": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "operation",
          "sessionId",
          "expectedRevision",
          "expectedTeamRevision",
          "positionId",
          "workerSessionId",
          "enabled",
        ],
        "properties": {
          "operation": {
            "const": "lead-team-template-cover",
          },
          "sessionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256,
          },
          "expectedRevision": {
            "type": "integer",
            "minimum": 0,
          },
          "expectedTeamRevision": {
            "type": "integer",
            "minimum": 0,
          },
          "positionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "workerSessionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256,
          },
          "enabled": {
            "type": "boolean",
          },
        },
      },
      "ProjectAgentTeamPositionAssignment": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "positionId",
          "expectedRevision",
          "expectedTeamRevision",
        ],
        "properties": {
          "positionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 64,
            "pattern": "^[a-z][a-z0-9-]*\$",
          },
          "expectedRevision": {
            "type": "integer",
            "minimum": 0,
          },
          "expectedTeamRevision": {
            "type": "integer",
            "minimum": 0,
          },
          "replaceSessionId": {
            "type": "string",
            "minLength": 1,
            "maxLength": 256,
            "description": "Present only when replacing a confirmed occupant. workers must contain exactly one session.",
          },
        },
      },
    },
  };

  static const remoteProjectAgentOverviewContract = {
    "leadField": "lead",
    "terminalReportPause": {
      "field": "terminalReportPause",
      "requestField": "terminalReportPauseVersion",
      "version": 1,
      "optional": true,
      "value": {
        "type": "string",
        "enum": [
          "checking",
          "confirmed",
        ],
      },
    },
    "continuation": {
      "operation": "continue-worker",
      "controlOperation": "lead-worker-continue",
      "workerField": "continuation",
      "optional": true,
      "requestFields": [
        "sessionId",
        "worker",
        "requestId",
        "turnId",
        "runtimeBootId",
        "locale",
      ],
      "value": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "turnId",
          "runtimeBootId",
        ],
        "properties": {
          "turnId": {
            "type": "string",
          },
          "runtimeBootId": {
            "type": "string",
          },
        },
      },
    },
    "autoTurnWarning": {
      "field": "autoTurnWarning",
      "reason": "auto-turn-milestone",
      "runawayPauseReason": "auto-turn-runaway",
      "optional": true,
      "value": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "reason",
          "turns",
          "id",
        ],
        "properties": {
          "reason": {
            "type": "string",
            "enum": [
              "auto-turn-milestone",
            ],
          },
          "turns": {
            "type": "integer",
          },
          "id": {
            "type": "string",
          },
        },
      },
    },
    "admissionRetryAt": {
      "workerField": "admissionRetryAt",
      "optional": true,
      "value": {
        "type": "integer",
        "minimum": 0,
        "description": "Earliest automatic Worker verification in Unix epoch milliseconds.",
      },
    },
    "reportWait": {
      "field": "reportWait",
      "optional": true,
      "value": {
        "type": "object",
        "additionalProperties": false,
        "required": [
          "count",
          "since",
        ],
        "properties": {
          "count": {
            "type": "integer",
            "minimum": 1,
          },
          "since": {
            "type": "integer",
            "minimum": 0,
            "description": "Earliest report eligibility in Unix epoch milliseconds.",
          },
        },
      },
    },
    "noticeField": "notice",
    "noticeOptional": true,
    "notice": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "text",
        "expiresAt",
      ],
      "properties": {
        "text": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300,
        },
        "expiresAt": {
          "type": "integer",
          "minimum": 0,
          "description": "Expiry as Unix epoch milliseconds.",
        },
      },
    },
  };

  static const remoteProjectAgentTransferContract = {
    "operation": "lead-transfer",
    "feature": "lead-transfer",
    "revisionField": "transferRevision",
    "route": "managedProjectAgent",
    "input": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "operation",
        "sessionId",
        "targetSessionId",
        "requestId",
        "expectedRevision",
        "expectedLeadCreatedAt",
      ],
      "properties": {
        "operation": {
          "const": "lead-transfer",
        },
        "sessionId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256,
        },
        "targetSessionId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256,
        },
        "requestId": {
          "type": "string",
          "format": "uuid",
        },
        "expectedRevision": {
          "type": "integer",
          "minimum": 1,
        },
        "expectedLeadCreatedAt": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64,
        },
      },
    },
    "result": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "accepted",
        "completed",
        "controlOutcome",
        "requestId",
        "sessionId",
        "targetSessionId",
        "revision",
        "createdAt",
      ],
      "properties": {
        "accepted": {
          "const": true,
        },
        "completed": {
          "const": true,
        },
        "controlOutcome": {
          "const": "accepted",
        },
        "requestId": {
          "type": "string",
          "format": "uuid",
        },
        "sessionId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256,
        },
        "targetSessionId": {
          "type": "string",
          "minLength": 1,
          "maxLength": 256,
        },
        "revision": {
          "type": "integer",
          "minimum": 1,
        },
        "createdAt": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64,
        },
      },
    },
    "revision": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "revision",
        "createdAt",
      ],
      "properties": {
        "revision": {
          "type": "integer",
          "minimum": 1,
        },
        "createdAt": {
          "type": "string",
          "minLength": 1,
          "maxLength": 64,
        },
      },
    },
  };

  static const remoteProjectAgentReviewsContract = {
    "container": "lead",
    "field": "reviews",
    "optional": true,
    "schema": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "exchange",
        "subject",
        "author",
        "reviewer",
        "round",
        "maxRounds",
        "waitingFor",
        "status",
        "createdAt",
      ],
      "properties": {
        "exchange": {
          "type": "string",
        },
        "subject": {
          "type": "string",
        },
        "author": {
          "type": "string",
        },
        "reviewer": {
          "type": "string",
        },
        "authorSessionId": {
          "type": "string",
          "description": "Author's session ID for navigation. Only included when both participants are visible to the caller.",
        },
        "reviewerSessionId": {
          "type": "string",
          "description": "Reviewer's session ID for navigation. Only included when both participants are visible to the caller.",
        },
        "round": {
          "type": "integer",
          "description": "Review round. Zero before the initial submission.",
        },
        "maxRounds": {
          "type": "integer",
          "enum": [
            2,
            3,
          ],
        },
        "waitingFor": {
          "type": "string",
        },
        "status": {
          "type": "string",
          "enum": [
            "reviewing",
            "fixing",
            "waiting-limit",
            "paused",
          ],
        },
        "deliveryRefusalReason": {
          "type": "string",
          "description": "Registered refusal code for the current pending delivery. May be awaiting automatic retry.",
        },
        "createdAt": {
          "type": "string",
          "description": "ISO 8601 creation time.",
        },
      },
    },
  };

  static const remoteUserTodoContract = {
    "container": "taskSummary",
    "field": "userTodos",
    "optional": true,
    "operation": "user-todo",
    "tool": "worker_usertodo",
    "path": "/user-todo",
    "readMethod": "GET",
    "writeMethod": "POST",
    "schema": {
      "\$defs": {
        "UserTodoKind": {
          "type": "string",
          "enum": [
            "decision",
            "authorize",
            "action",
            "forward",
          ],
        },
        "UserTodoOption": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "id",
            "label",
          ],
          "properties": {
            "id": {
              "type": "string",
              "minLength": 1,
              "maxLength": 64,
            },
            "label": {
              "type": "string",
              "minLength": 1,
              "maxLength": 160,
            },
            "detail": {
              "type": "string",
              "minLength": 1,
              "maxLength": 800,
            },
          },
        },
        "UserTodoSource": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "state",
          ],
          "properties": {
            "state": {
              "type": "string",
              "enum": [
                "active",
                "released",
                "deleted",
              ],
            },
            "sessionId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 256,
              "description": "Present only when the source session is readable by the caller.",
            },
            "turnId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 256,
              "description": "Present only with the session ID.",
            },
            "onBehalfOf": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "label",
              ],
              "properties": {
                "label": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 160,
                },
                "sessionId": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 256,
                  "description": "Present only when the participant session is readable by the caller.",
                },
              },
            },
          },
        },
        "UserTodoChoice": {
          "oneOf": [
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "optionId",
              ],
              "properties": {
                "optionId": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 64,
                },
              },
            },
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "text",
              ],
              "properties": {
                "text": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 4000,
                },
              },
            },
          ],
        },
        "UserTodoDelivery": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "state",
          ],
          "properties": {
            "state": {
              "type": "string",
              "enum": [
                "pending",
                "accepted",
                "not-dispatched",
                "unknown",
                "skipped",
              ],
            },
            "reason": {
              "type": "string",
            },
            "queued": {
              "type": "boolean",
              "description": "The reply was durably queued by the normal send path.",
            },
          },
        },
        "UserTodoEntry": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "id",
            "workspaceId",
            "number",
            "revision",
            "kind",
            "title",
            "body",
            "urgency",
            "source",
            "state",
            "deferred",
            "createdAt",
            "updatedAt",
          ],
          "properties": {
            "id": {
              "type": "string",
              "format": "uuid",
            },
            "workspaceId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 256,
            },
            "number": {
              "type": "integer",
              "minimum": 1,
            },
            "revision": {
              "type": "integer",
              "minimum": 1,
            },
            "kind": {
              "\$ref": "#/\$defs/UserTodoKind",
            },
            "title": {
              "type": "string",
              "minLength": 1,
              "maxLength": 160,
            },
            "body": {
              "type": "string",
              "minLength": 1,
              "maxLength": 4000,
            },
            "leadNote": {
              "type": "string",
              "minLength": 1,
              "maxLength": 4000,
            },
            "urgency": {
              "type": "string",
              "enum": [
                "normal",
                "blocking",
              ],
            },
            "blocks": {
              "type": "string",
              "minLength": 1,
              "maxLength": 400,
            },
            "options": {
              "type": "array",
              "items": {
                "\$ref": "#/\$defs/UserTodoOption",
              },
              "minItems": 2,
              "maxItems": 6,
            },
            "recommended": {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "optionId",
                "reason",
              ],
              "properties": {
                "optionId": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 64,
                },
                "reason": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 800,
                },
              },
            },
            "source": {
              "\$ref": "#/\$defs/UserTodoSource",
            },
            "state": {
              "type": "string",
              "enum": [
                "open",
                "chosen",
                "done",
                "withdrawn",
                "stale",
              ],
            },
            "deferred": {
              "type": "boolean",
              "description": "An open item kept for later. Excluded from the active count.",
            },
            "choice": {
              "\$ref": "#/\$defs/UserTodoChoice",
            },
            "delivery": {
              "\$ref": "#/\$defs/UserTodoDelivery",
            },
            "closedBy": {
              "type": "string",
              "enum": [
                "user",
                "lead",
              ],
            },
            "createdAt": {
              "type": "string",
              "format": "date-time",
            },
            "updatedAt": {
              "type": "string",
              "format": "date-time",
            },
            "closedAt": {
              "type": "string",
              "format": "date-time",
            },
          },
        },
        "UserTodoSummary": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "count",
            "entries",
          ],
          "properties": {
            "count": {
              "type": "integer",
              "minimum": 0,
              "description": "Open, non-deferred items in the caller's authorized workspaces.",
            },
            "entries": {
              "type": "array",
              "items": {
                "\$ref": "#/\$defs/UserTodoEntry",
              },
              "description": "Open items (including deferred) and chosen items. History is paginated separately.",
            },
          },
        },
        "UserTodoChooseRequest": {
          "oneOf": [
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "action",
                "id",
                "revision",
                "requestId",
                "optionId",
              ],
              "properties": {
                "action": {
                  "const": "choose",
                },
                "id": {
                  "type": "string",
                  "format": "uuid",
                },
                "revision": {
                  "type": "integer",
                  "minimum": 1,
                },
                "requestId": {
                  "type": "string",
                  "format": "uuid",
                },
                "optionId": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 64,
                },
              },
            },
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "action",
                "id",
                "revision",
                "requestId",
                "text",
              ],
              "properties": {
                "action": {
                  "const": "choose",
                },
                "id": {
                  "type": "string",
                  "format": "uuid",
                },
                "revision": {
                  "type": "integer",
                  "minimum": 1,
                },
                "requestId": {
                  "type": "string",
                  "format": "uuid",
                },
                "text": {
                  "type": "string",
                  "minLength": 1,
                  "maxLength": 4000,
                },
              },
            },
          ],
        },
        "UserTodoMutationRequest": {
          "oneOf": [
            {
              "\$ref": "#/\$defs/UserTodoChooseRequest",
            },
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "action",
                "id",
                "revision",
                "requestId",
              ],
              "properties": {
                "action": {
                  "type": "string",
                  "enum": [
                    "close",
                    "reopen",
                  ],
                },
                "id": {
                  "type": "string",
                  "format": "uuid",
                },
                "revision": {
                  "type": "integer",
                  "minimum": 1,
                },
                "requestId": {
                  "type": "string",
                  "format": "uuid",
                },
              },
            },
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "action",
                "id",
                "revision",
                "requestId",
                "on",
              ],
              "properties": {
                "action": {
                  "const": "defer",
                },
                "id": {
                  "type": "string",
                  "format": "uuid",
                },
                "revision": {
                  "type": "integer",
                  "minimum": 1,
                },
                "requestId": {
                  "type": "string",
                  "format": "uuid",
                },
                "on": {
                  "type": "boolean",
                },
              },
            },
          ],
        },
        "UserTodoMutationResult": {
          "description": "A successful mutation omits reason and error. A refused mutation includes reason. HTTP 409 also requires error with the same value.",
          "oneOf": [
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "accepted",
              ],
              "properties": {
                "accepted": {
                  "const": true,
                },
                "todo": {
                  "\$ref": "#/\$defs/UserTodoEntry",
                },
              },
            },
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "accepted",
                "reason",
              ],
              "properties": {
                "accepted": {
                  "const": false,
                },
                "todo": {
                  "\$ref": "#/\$defs/UserTodoEntry",
                },
                "reason": {
                  "const": "todo-changed",
                },
                "error": {
                  "const": "todo-changed",
                  "description": "Required in HTTP 409 responses. Omitted in IPC results.",
                },
              },
            },
            {
              "type": "object",
              "additionalProperties": false,
              "required": [
                "accepted",
                "reason",
              ],
              "properties": {
                "accepted": {
                  "const": false,
                },
                "todo": {
                  "\$ref": "#/\$defs/UserTodoEntry",
                },
                "reason": {
                  "const": "todo-already-resolved",
                },
                "error": {
                  "const": "todo-already-resolved",
                  "description": "Required in HTTP 409 responses. Omitted in IPC results.",
                },
              },
            },
          ],
        },
        "UserTodoHistoryQuery": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "workspaceId",
          ],
          "properties": {
            "workspaceId": {
              "type": "string",
              "minLength": 1,
              "maxLength": 256,
            },
            "kind": {
              "\$ref": "#/\$defs/UserTodoKind",
            },
            "number": {
              "type": "integer",
              "minimum": 1,
            },
            "cursor": {
              "type": "string",
              "minLength": 1,
              "maxLength": 1024,
            },
            "limit": {
              "type": "integer",
              "minimum": 1,
              "maximum": 50,
            },
          },
        },
        "UserTodoHistoryPage": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "entries",
          ],
          "properties": {
            "entries": {
              "type": "array",
              "items": {
                "\$ref": "#/\$defs/UserTodoEntry",
              },
            },
            "nextCursor": {
              "type": "string",
              "minLength": 1,
              "maxLength": 1024,
            },
          },
        },
      },
    },
  };

  static const remoteSentAttachmentContract = {
    "field": "attachments",
    "eventKind": "user-message",
    "optional": true,
    "schema": {
      "type": "array",
      "minItems": 1,
      "items": {
        "\$ref": "#/\$defs/ConversationSentAttachment",
      },
      "\$defs": {
        "ConversationSentAttachment": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "name",
            "kind",
            "mimeType",
            "size",
            "available",
          ],
          "properties": {
            "name": {
              "type": "string",
              "description": "Display name from the host's attachment record.",
            },
            "kind": {
              "type": "string",
              "enum": [
                "image",
                "file",
              ],
            },
            "mimeType": {
              "type": "string",
              "description": "Media type stored by the host.",
            },
            "size": {
              "type": "integer",
              "minimum": 0,
              "description": "Recorded size in bytes.",
            },
            "available": {
              "type": "boolean",
              "description": "Whether the host can still read the attachment.",
            },
            "imageId": {
              "type": "string",
              "description": "Opaque session-images reference for a readable raster image.",
            },
            "mediaId": {
              "type": "string",
              "description": "Opaque session-media reference for a readable video attachment.",
            },
          },
        },
      },
    },
  };

  static const remoteSessionQuestionContract = {
    "option": {
      "type": "object",
      "required": [
        "label",
      ],
      "properties": {
        "label": {
          "type": "string",
        },
        "description": {
          "type": "string",
        },
        "preview": {
          "type": "string",
          "description": "Optional display content for this label, shared by live and historical questions.",
        },
      },
    },
    "reply": {
      "type": "object",
      "required": [
        "answers",
      ],
      "properties": {
        "answers": {
          "type": "object",
          "additionalProperties": {
            "type": "array",
            "items": {
              "type": "string",
            },
          },
        },
        "answerNotes": {
          "type": "object",
          "description": "Optional notes keyed by question ID. The host obtains selected preview content from its pending question.",
          "additionalProperties": {
            "type": "string",
          },
        },
      },
    },
  };

  static const remoteReadStateUpdateContract = {
    "type": "object",
    "additionalProperties": false,
    "required": [
      "sessionId",
      "expectedVersion",
      "seenResultId",
    ],
    "properties": {
      "sessionId": {
        "type": "string",
      },
      "expectedVersion": {
        "type": "string",
        "description": "Opaque version from the current reader's state.",
      },
      "seenResultId": {
        "type": [
          "string",
          "null",
        ],
        "description": "Latest result in that version, or null if there is no result.",
      },
      "mark": {
        "type": "string",
        "enum": [
          "read",
          "unread",
        ],
        "description": "Explicit mark when the host advertises readStateMarkVersion 1. Omit for automatic acknowledgement.",
      },
    },
  };

  static const remoteSessionActivitiesContract = {
    "container": "live",
    "field": "activities",
    "legacyField": "subagents",
    "optional": true,
    "kinds": [
      "background-task",
      "subagent",
      "terminal",
    ],
    "activeStatuses": [
      "starting",
      "running",
      "waiting-input",
      "waiting-approval",
    ],
    "finishedStatuses": [
      "completed",
      "failed",
      "stopped",
    ],
    "unprovenStatus": "unknown",
    "unnamedTitle": "",
  };

  static const remoteModelAvailabilityContract = {
    "fields": {
      "option": "availability",
      "blockedSelections": "blockedSelections",
      "nextTurn": "nextTurnModelAvailability",
      "default": "modelAvailability",
    },
    "optional": true,
    "description": "Compatibility: Older model settings can omit availability evidence. Omission does not verify a selection.",
    "verification": [
      "prechecked",
      "on-use",
    ],
    "reasons": [
      "managed-mode-unsupported",
      "account-restricted",
      "model-not-offered",
      "model-ambiguous",
      "combination-unsupported",
      "native-rejected",
      "model-unverified",
    ],
  };

  static const remoteSessionStateContract = {
    "container": "live",
    "field": "state",
    "optional": true,
    "capability": "sessionStateVersion",
    "description": "Session state v1 is authoritative only for providers listed in /access.sessionStateProviders. Legacy live fields remain available.",
    "schema": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "version",
        "revision",
        "execution",
        "turn",
        "unknownCommands",
        "controls",
        "role",
        "read",
        "lease",
        "queue",
        "modelEntry",
        "projectAgentToolsReady",
      ],
      "properties": {
        "version": {
          "const": 1,
        },
        "revision": {
          "type": "integer",
          "minimum": 0,
          "maximum": 9007199254740991,
        },
        "execution": {
          "\$ref": "#/\$defs/SessionStateExecution",
        },
        "turn": {
          "\$ref": "#/\$defs/SessionStateTurn",
        },
        "reconciliation": {
          "oneOf": [
            {
              "\$ref": "#/\$defs/SessionReconciliation",
            },
            {
              "const": null,
            },
          ],
          "description": "Automatic receipt reconciliation. Null clears the earlier observation.",
        },
        "unknownCommands": {
          "\$ref": "#/\$defs/SessionStateUnknownCommands",
        },
        "controls": {
          "\$ref": "#/\$defs/SessionStateControls",
        },
        "role": {
          "\$ref": "#/\$defs/SessionStateRole",
        },
        "read": {
          "\$ref": "#/\$defs/SessionStateRead",
        },
        "lease": {
          "\$ref": "#/\$defs/SessionStateLease",
        },
        "queue": {
          "\$ref": "#/\$defs/SessionStateQueue",
        },
        "modelEntry": {
          "\$ref": "#/\$defs/SessionStateModelEntry",
        },
        "projectAgentToolsReady": {
          "type": [
            "boolean",
            "null",
          ],
        },
      },
      "\$defs": {
        "SessionExecutionOwner": {
          "type": "string",
          "enum": [
            "agentkib",
            "terminal",
            "external",
            "none",
            "unknown",
          ],
        },
        "SessionExecutionEvidence": {
          "type": "string",
          "enum": [
            "live",
            "inferred",
            "unknown",
          ],
        },
        "SessionStateExecution": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "owner",
            "evidence",
          ],
          "properties": {
            "owner": {
              "\$ref": "#/\$defs/SessionExecutionOwner",
            },
            "evidence": {
              "\$ref": "#/\$defs/SessionExecutionEvidence",
            },
          },
        },
        "SessionTurnPhase": {
          "type": "string",
          "enum": [
            "unknown",
            "idle",
            "starting",
            "running",
            "awaiting-approval",
            "awaiting-answer",
            "outcome-unknown",
          ],
        },
        "SessionStateTurn": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "phase",
            "turnId",
            "cause",
          ],
          "properties": {
            "phase": {
              "\$ref": "#/\$defs/SessionTurnPhase",
            },
            "turnId": {
              "type": [
                "string",
                "null",
              ],
            },
            "cause": {
              "type": [
                "string",
                "null",
              ],
              "enum": [
                null,
                "runner-lost",
                "protocol-stop",
                "writer-unconfirmed",
                "input-unconfirmed",
                "terminal-unconfirmed",
                "takeover-unconfirmed",
              ],
            },
          },
        },
        "SessionReconciliation": {
          "oneOf": [
            {
              "title": "SessionReconciliationInProgress",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "phase",
              ],
              "properties": {
                "phase": {
                  "const": "reconciling",
                },
              },
            },
            {
              "title": "SessionReconciliationUnconfirmed",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "phase",
              ],
              "properties": {
                "phase": {
                  "const": "unconfirmed",
                },
              },
            },
          ],
        },
        "SessionUnknownCommandKind": {
          "type": "string",
          "enum": [
            "send",
            "steer",
            "stop",
            "settings",
            "report",
            "lease",
            "interaction",
            "other",
            "unclassified",
          ],
        },
        "SessionStateUnknownCommands": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "knowledge",
            "kinds",
          ],
          "properties": {
            "knowledge": {
              "type": "string",
              "enum": [
                "known",
                "unknown",
              ],
            },
            "kinds": {
              "type": "array",
              "items": {
                "\$ref": "#/\$defs/SessionUnknownCommandKind",
              },
              "uniqueItems": true,
            },
          },
        },
        "SessionControlReason": {
          "type": "string",
          "enum": [
            "unsupported",
            "permission-denied",
            "session-unavailable",
            "state-unknown",
            "connection-lost",
            "awaiting-send-ack",
            "awaiting-stop-ack",
            "send-path-unavailable",
            "stop-path-unavailable",
            "activation-required",
            "compacting",
            "external-owner",
            "owned-by-agentkib",
            "turn-active",
            "no-active-turn",
            "awaiting-approval",
            "awaiting-answer",
            "outcome-unknown",
            "command-outcome-unknown",
            "worker-ineligible",
            "handover-unavailable",
            "not-applicable",
            "lease-pending",
            "lease-contested",
            "writer-unconfirmed",
            "terminal-settings",
            "queue-paused",
            "handover-workspace-mismatch",
          ],
        },
        "SessionRecoveryAction": {
          "type": "string",
          "enum": [
            "reconnect",
            "takeover",
            "configure-handover",
            "stop",
            "approve",
            "answer",
            "steer",
            "queue",
            "handback",
            "resume-queue",
            "end-process",
            "fork",
            "restart-worker",
            "open-model-picker",
          ],
        },
        "SessionRecoverySignal": {
          "type": "string",
          "enum": [
            "turn-change",
            "control-readiness",
            "ownership-change",
            "receipt-reconciled",
            "state-probe",
            "lease-change",
            "queue-change",
            "connection-change",
            "host-restart",
          ],
        },
        "SessionControlRecovery": {
          "oneOf": [
            {
              "title": "SessionControlActionRecovery",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "kind",
                "action",
              ],
              "properties": {
                "kind": {
                  "const": "action",
                },
                "action": {
                  "\$ref": "#/\$defs/SessionRecoveryAction",
                },
              },
            },
            {
              "title": "SessionControlAutomaticRecovery",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "kind",
                "signal",
              ],
              "properties": {
                "kind": {
                  "const": "automatic",
                },
                "signal": {
                  "\$ref": "#/\$defs/SessionRecoverySignal",
                },
              },
            },
            {
              "title": "SessionControlTerminalRecovery",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "kind",
              ],
              "properties": {
                "kind": {
                  "const": "terminal",
                },
              },
            },
          ],
        },
        "SessionControlAvailability": {
          "oneOf": [
            {
              "title": "SessionControlEnabled",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "state",
              ],
              "properties": {
                "state": {
                  "const": "enabled",
                },
              },
            },
            {
              "title": "SessionControlDisabled",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "state",
                "reason",
                "recoveries",
              ],
              "properties": {
                "state": {
                  "const": "disabled",
                },
                "reason": {
                  "\$ref": "#/\$defs/SessionControlReason",
                },
                "recoveries": {
                  "type": "array",
                  "minItems": 1,
                  "uniqueItems": true,
                  "items": {
                    "\$ref": "#/\$defs/SessionControlRecovery",
                  },
                  "description": "Ordered recovery choices. The first entry is the primary outcome. Readers skip future choices and may have no known choices.",
                },
                "detail": {
                  "type": "string",
                  "minLength": 1,
                  "description": "Specific reason reported by the authority that declined the operation, such as a Project Agent role refusal.",
                },
              },
              "allOf": [
                {
                  "if": {
                    "properties": {
                      "recoveries": {
                        "contains": {
                          "properties": {
                            "kind": {
                              "const": "terminal",
                            },
                          },
                        },
                      },
                    },
                  },
                  "then": {
                    "properties": {
                      "reason": {
                        "enum": [
                          "permission-denied",
                          "not-applicable",
                          "no-active-turn",
                          "owned-by-agentkib",
                          "worker-ineligible",
                          "session-unavailable",
                          "handover-workspace-mismatch",
                        ],
                      },
                    },
                    "if": {
                      "properties": {
                        "reason": {
                          "const": "handover-workspace-mismatch",
                        },
                      },
                    },
                    "then": {
                      "properties": {
                        "recoveries": {
                          "items": {
                            "anyOf": [
                              {
                                "properties": {
                                  "kind": {
                                    "const": "terminal",
                                  },
                                },
                              },
                              {
                                "properties": {
                                  "kind": {
                                    "const": "action",
                                  },
                                  "action": {
                                    "const": "fork",
                                  },
                                },
                              },
                            ],
                          },
                        },
                      },
                    },
                    "else": {
                      "properties": {
                        "recoveries": {
                          "maxItems": 1,
                        },
                      },
                    },
                  },
                },
              ],
            },
            {
              "title": "SessionControlHidden",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "state",
              ],
              "properties": {
                "state": {
                  "const": "hidden",
                },
              },
            },
          ],
        },
        "SessionStateControls": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "send",
            "stop",
            "settings",
            "assign",
            "takeover",
            "steer",
            "queue",
            "handback",
            "resumeQueue",
            "report",
            "approve",
            "answer",
            "endProcess",
            "fork",
          ],
          "properties": {
            "send": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "stop": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "settings": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "assign": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "takeover": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "steer": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "queue": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "handback": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "resumeQueue": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "report": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "approve": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "answer": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "endProcess": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
            "fork": {
              "\$ref": "#/\$defs/SessionControlAvailability",
            },
          },
        },
        "SessionStateRole": {
          "oneOf": [
            {
              "title": "SessionStateRoleWithoutLeadId",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "kind",
              ],
              "properties": {
                "kind": {
                  "type": "string",
                  "enum": [
                    "none",
                    "lead",
                    "unknown",
                  ],
                },
              },
            },
            {
              "title": "SessionStateWorkerRole",
              "type": "object",
              "additionalProperties": false,
              "required": [
                "kind",
                "leadId",
              ],
              "properties": {
                "kind": {
                  "const": "worker",
                },
                "leadId": {
                  "type": "string",
                },
              },
            },
          ],
        },
        "SessionStateRead": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "status",
            "canAcknowledge",
          ],
          "properties": {
            "status": {
              "type": "string",
              "enum": [
                "read",
                "unread",
                "unknown",
              ],
            },
            "canAcknowledge": {
              "type": "boolean",
            },
          },
        },
        "SessionStateLease": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "state",
            "reason",
          ],
          "properties": {
            "state": {
              "type": "string",
              "enum": [
                "none",
                "held",
                "returned",
                "pending",
              ],
            },
            "reason": {
              "type": [
                "string",
                "null",
              ],
              "enum": [
                null,
                "takeover-unconfirmed",
                "handback-unconfirmed",
                "contested",
                "writer-unconfirmed",
              ],
            },
          },
        },
        "SessionStateQueue": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "state",
            "reason",
          ],
          "properties": {
            "state": {
              "type": "string",
              "enum": [
                "running",
                "paused",
                "unknown",
              ],
            },
            "reason": {
              "type": [
                "string",
                "null",
              ],
              "enum": [
                null,
                "user-paused",
                "scheduled-input-unconfirmed",
                "scheduled-dispatch-unconfirmed",
                "authorization-or-prepare-failed",
                "system-paused",
              ],
            },
          },
        },
        "SessionStateModelEntry": {
          "type": "string",
          "enum": [
            "agentkib",
            "terminal",
            "display-only",
          ],
        },
      },
      "allOf": [
        {
          "if": {
            "properties": {
              "execution": {
                "properties": {
                  "owner": {
                    "const": "unknown",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "execution": {
                "properties": {
                  "evidence": {
                    "const": "unknown",
                  },
                },
              },
            },
          },
          "else": {
            "properties": {
              "execution": {
                "properties": {
                  "evidence": {
                    "enum": [
                      "live",
                      "inferred",
                    ],
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "lease": {
                "properties": {
                  "state": {
                    "const": "pending",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "lease": {
                "properties": {
                  "reason": {
                    "not": {
                      "const": null,
                    },
                  },
                },
              },
            },
          },
          "else": {
            "properties": {
              "lease": {
                "properties": {
                  "reason": {
                    "const": null,
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "lease": {
                "properties": {
                  "state": {
                    "const": "held",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "execution": {
                "properties": {
                  "owner": {
                    "enum": [
                      "agentkib",
                      "unknown",
                    ],
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "execution": {
                "properties": {
                  "owner": {
                    "const": "agentkib",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "lease": {
                "properties": {
                  "state": {
                    "enum": [
                      "held",
                      "pending",
                    ],
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "lease": {
                "properties": {
                  "reason": {
                    "const": "contested",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "execution": {
                "properties": {
                  "owner": {
                    "enum": [
                      "terminal",
                      "external",
                      "unknown",
                    ],
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "unknownCommands": {
                "properties": {
                  "knowledge": {
                    "const": "known",
                  },
                },
              },
            },
          },
          "then": {
            "if": {
              "properties": {
                "unknownCommands": {
                  "properties": {
                    "kinds": {
                      "contains": {
                        "const": "lease",
                      },
                    },
                  },
                },
              },
            },
            "then": {
              "allOf": [
                {
                  "properties": {
                    "lease": {
                      "properties": {
                        "state": {
                          "const": "pending",
                        },
                      },
                    },
                  },
                },
                {
                  "properties": {
                    "lease": {
                      "properties": {
                        "reason": {
                          "enum": [
                            "takeover-unconfirmed",
                            "handback-unconfirmed",
                          ],
                        },
                      },
                    },
                  },
                },
              ],
            },
            "else": {
              "not": {
                "properties": {
                  "lease": {
                    "properties": {
                      "reason": {
                        "enum": [
                          "takeover-unconfirmed",
                          "handback-unconfirmed",
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
          "else": {
            "properties": {
              "unknownCommands": {
                "properties": {
                  "kinds": {
                    "maxItems": 0,
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "execution": {
                "properties": {
                  "owner": {
                    "const": "none",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "turn": {
                "properties": {
                  "phase": {
                    "enum": [
                      "idle",
                      "outcome-unknown",
                      "unknown",
                    ],
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "execution": {
                "properties": {
                  "owner": {
                    "enum": [
                      "external",
                      "unknown",
                    ],
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "turn": {
                "properties": {
                  "phase": {
                    "const": "unknown",
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "turn": {
                "properties": {
                  "phase": {
                    "const": "unknown",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "turn": {
                "properties": {
                  "turnId": {
                    "const": null,
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "turn": {
                "properties": {
                  "phase": {
                    "const": "outcome-unknown",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "turn": {
                "properties": {
                  "cause": {
                    "not": {
                      "const": null,
                    },
                  },
                },
              },
            },
          },
          "else": {
            "properties": {
              "turn": {
                "properties": {
                  "cause": {
                    "const": null,
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "queue": {
                "properties": {
                  "state": {
                    "const": "paused",
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "queue": {
                "properties": {
                  "reason": {
                    "not": {
                      "const": null,
                    },
                  },
                },
              },
            },
          },
          "else": {
            "properties": {
              "queue": {
                "properties": {
                  "reason": {
                    "const": null,
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "read": {
                "properties": {
                  "status": {
                    "enum": [
                      "read",
                      "unknown",
                    ],
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "read": {
                "properties": {
                  "canAcknowledge": {
                    "const": false,
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "controls": {
                "properties": {
                  "assign": {
                    "properties": {
                      "state": {
                        "const": "enabled",
                      },
                    },
                  },
                },
              },
            },
          },
          "then": {
            "properties": {
              "role": {
                "properties": {
                  "kind": {
                    "const": "none",
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "modelEntry": {
                "const": "agentkib",
              },
            },
          },
          "then": {
            "properties": {
              "execution": {
                "properties": {
                  "owner": {
                    "enum": [
                      "agentkib",
                      "none",
                    ],
                  },
                },
              },
            },
          },
        },
        {
          "if": {
            "properties": {
              "modelEntry": {
                "const": "terminal",
              },
            },
          },
          "then": {
            "properties": {
              "execution": {
                "properties": {
                  "owner": {
                    "const": "terminal",
                  },
                },
              },
            },
          },
        },
      ],
    },
    "providerCoverage": "sessionStateProviders",
    "recoveryActionControls": {
      "steer": "steer",
      "queue": "queue",
      "handback": "handback",
      "resume-queue": "resumeQueue",
      "stop": "stop",
      "takeover": "takeover",
      "approve": "approve",
      "answer": "answer",
      "end-process": "endProcess",
      "fork": "fork",
    },
  };

  static const sessionHistoryLimits = {
    "pageBytes": 2097152,
    "cacheBytes": 33554432,
  };

  static const remoteSessionHistoryProjectionContract = {
    "outline": {
      "path": "/history/outline",
      "method": "GET",
      "lan": true,
      "capability": "sessionHistoryOutline",
      "feature": "historyOutline",
      "userPreview": {
        "lines": 2,
        "characters": 200,
      },
      "assistantPreview": {
        "lines": 3,
        "characters": 300,
      },
    },
    "summary": {
      "path": "/history/summary",
      "method": "GET",
      "lan": true,
      "capability": "sessionSummary",
      "features": {
        "changes": "historyChanges",
        "sources": "historySources",
      },
      "sourceKinds": [
        "image",
        "link",
        "search",
      ],
      "rootStatuses": [
        "outside-git",
        "missing",
      ],
    },
    "pageRows": 200,
    "cursorBytes": 1024,
    "jumpCursorPrefix": "ho1-",
    "unavailableError": "history-projection-unavailable",
    "staleError": "history-source-stale",
    "warnings": [
      "scan-budget-exceeded",
      "history-partial",
      "edit-result-unverified",
      "shell-edits-untracked",
      "branched-edits-untracked",
      "subagent-history-partial",
      "source-records-partial",
    ],
  };

  static const remoteRouteBase = "/api/web/v1";

  static const remoteRoute = {
    "abandonRequest": "/requests/abandon",
    "pushPolicy": "/push/policy",
    "pushActivity": "/push/activity",
    "approvalAudit": "/approval-audit",
    "approvalRules": "/approval-rules",
    "sendWhileRunningPreference": "/settings/send-while-running",
    "historyStatus": "/history/status",
    "access": "/access",
    "info": "/info",
    "catalog": "/catalog",
    "readState": "/read-state",
    "events": "/events",
    "sessionImages": "/session-images",
    "sessionMedia": "/session-media",
    "live": "/live",
    "stream": "/stream",
    "attachments": "/attachments",
    "codexCapabilities": "/codex/capabilities",
    "codexQueue": "/codex/queue",
    "codexSessionSettings": "/codex/session-settings",
    "codexGoals": "/codex/goals",
    "codexContextOptions": "/codex/context-options",
    "managedOptions": "/managed/options",
    "managedCapabilities": "/managed/capabilities",
    "managedInspect": "/managed/inspect",
    "managedContext": "/managed/context",
    "managedResumeCommand": "/managed/resume-command",
    "managedSettings": "/managed/settings",
    "managedQueue": "/managed/queue",
    "managedGoals": "/managed/goals",
    "managedResources": "/managed/resources",
    "managedProjectAgent": "/managed/project-agent",
    "filesWorkspaces": "/files/workspaces",
    "filesList": "/files/list",
    "filesText": "/files/text",
    "artifacts": "/artifacts",
    "artifactsResolve": "/artifacts/resolve",
    "diff": "/diff",
    "approvalRulesRevoke": "/approval-rules/revoke",
    "sessionPin": "/session-pin",
    "historySearch": "/history/search",
    "historyLocate": "/history/locate",
    "historyReferences": "/history/references",
    "historyConfigure": "/history/configure",
    "historyClear": "/history/clear",
    "historyRebuild": "/history/rebuild",
    "devinTerminal": "/devin/terminal",
    "pair": "/pair",
    "pairCancel": "/pair/cancel",
    "accountBinding": "/account-binding",
    "pushSubscribe": "/push/subscribe",
    "pushUnsubscribe": "/push/unsubscribe",
    "logout": "/logout",
    "send": "/send",
    "stop": "/stop",
    "approve": "/approve",
    "answer": "/answer",
    "codexQueueDelete": "/codex/queue-delete",
    "codexGoalSet": "/codex/goal-set",
    "codexGoalPause": "/codex/goal-pause",
    "codexGoalResume": "/codex/goal-resume",
    "codexGoalClear": "/codex/goal-clear",
    "managedCreate": "/managed/create",
    "managedRelease": "/managed/release",
    "managedReconcile": "/managed/reconcile",
    "managedAction": "/managed/action",
    "managedSettingsPrepare": "/managed/settings-prepare",
    "artifactTickets": "/artifact-tickets",
    "livePreviewTickets": "/live-preview-tickets",
    "attachmentsDelete": "/attachments/delete",
    "subagents": "/subagents",
    "subagentEvents": "/subagent/events",
    "codexInspect": "/codex/inspect",
    "receipt": "/requests/{requestId}",
    "socket": "/socket",
  };

  static const remoteRequestPath = {
    "abandonRequest": "requests/abandon",
    "pushPolicy": "push/policy",
    "pushActivity": "push/activity",
    "approvalAudit": "approval-audit",
    "approvalRules": "approval-rules",
    "sendWhileRunningPreference": "settings/send-while-running",
    "historyStatus": "history/status",
    "access": "access",
    "info": "info",
    "catalog": "catalog",
    "readState": "read-state",
    "events": "events",
    "sessionImages": "session-images",
    "sessionMedia": "session-media",
    "live": "live",
    "stream": "stream",
    "attachments": "attachments",
    "codexCapabilities": "codex/capabilities",
    "codexQueue": "codex/queue",
    "codexSessionSettings": "codex/session-settings",
    "codexGoals": "codex/goals",
    "codexContextOptions": "codex/context-options",
    "managedOptions": "managed/options",
    "managedCapabilities": "managed/capabilities",
    "managedInspect": "managed/inspect",
    "managedContext": "managed/context",
    "managedResumeCommand": "managed/resume-command",
    "managedSettings": "managed/settings",
    "managedQueue": "managed/queue",
    "managedGoals": "managed/goals",
    "managedResources": "managed/resources",
    "managedProjectAgent": "managed/project-agent",
    "filesWorkspaces": "files/workspaces",
    "filesList": "files/list",
    "filesText": "files/text",
    "artifacts": "artifacts",
    "artifactsResolve": "artifacts/resolve",
    "diff": "diff",
    "approvalRulesRevoke": "approval-rules/revoke",
    "sessionPin": "session-pin",
    "historySearch": "history/search",
    "historyLocate": "history/locate",
    "historyReferences": "history/references",
    "historyConfigure": "history/configure",
    "historyClear": "history/clear",
    "historyRebuild": "history/rebuild",
    "devinTerminal": "devin/terminal",
    "pair": "pair",
    "pairCancel": "pair/cancel",
    "accountBinding": "account-binding",
    "pushSubscribe": "push/subscribe",
    "pushUnsubscribe": "push/unsubscribe",
    "logout": "logout",
    "send": "send",
    "stop": "stop",
    "approve": "approve",
    "answer": "answer",
    "codexQueueDelete": "codex/queue-delete",
    "codexGoalSet": "codex/goal-set",
    "codexGoalPause": "codex/goal-pause",
    "codexGoalResume": "codex/goal-resume",
    "codexGoalClear": "codex/goal-clear",
    "managedCreate": "managed/create",
    "managedRelease": "managed/release",
    "managedReconcile": "managed/reconcile",
    "managedAction": "managed/action",
    "managedSettingsPrepare": "managed/settings-prepare",
    "artifactTickets": "artifact-tickets",
    "livePreviewTickets": "live-preview-tickets",
    "attachmentsDelete": "attachments/delete",
    "subagents": "subagents",
    "subagentEvents": "subagent/events",
    "codexInspect": "codex/inspect",
    "receipt": "requests/{requestId}",
    "socket": "socket",
  };

  static const remoteRoutePrefixes = {
    "managed": "/managed/",
    "files": "/files/",
    "history": "/history/",
    "requests": "/requests/",
  };

  static const remoteRouteSpecs = {
    "GET": {
      "/push/policy": {
        "lan": true,
      },
      "/push/activity": {
        "lan": true,
      },
      "/approval-audit": {
        "lan": true,
      },
      "/approval-rules": {
        "lan": true,
      },
      "/settings/send-while-running": <String, Object?>{},
      "/history/status": {
        "lan": true,
      },
      "/access": {
        "lan": true,
      },
      "/info": {
        "lan": true,
      },
      "/catalog": {
        "lan": true,
      },
      "/read-state": {
        "lan": true,
      },
      "/events": {
        "lan": true,
      },
      "/session-images": {
        "lan": true,
      },
      "/session-media": {
        "lan": true,
      },
      "/live": {
        "lan": true,
      },
      "/stream": {
        "lan": true,
      },
      "/attachments": {
        "lan": true,
      },
      "/codex/capabilities": {
        "lan": true,
      },
      "/codex/queue": {
        "lan": true,
      },
      "/codex/session-settings": {
        "lan": true,
      },
      "/codex/goals": {
        "lan": true,
      },
      "/codex/context-options": {
        "lan": true,
      },
      "/managed/options": {
        "lan": true,
      },
      "/managed/capabilities": {
        "lan": true,
      },
      "/managed/inspect": {
        "lan": true,
      },
      "/managed/context": {
        "lan": true,
      },
      "/managed/resume-command": {
        "lan": true,
      },
      "/managed/settings": <String, Object?>{},
      "/managed/queue": <String, Object?>{},
      "/managed/goals": <String, Object?>{},
      "/managed/resources": <String, Object?>{},
      "/managed/project-agent": <String, Object?>{},
      "/files/workspaces": {
        "lan": true,
      },
      "/files/list": {
        "lan": true,
      },
      "/files/text": {
        "lan": true,
      },
      "/artifacts": {
        "lan": true,
      },
      "/artifacts/resolve": {
        "lan": true,
      },
      "/diff": {
        "lan": true,
      },
      "/subagents": <String, Object?>{},
      "/subagent/events": <String, Object?>{},
    },
    "POST": {
      "/requests/abandon": {
        "lan": true,
        "control": true,
      },
      "/push/policy": {
        "control": true,
      },
      "/settings/send-while-running": <String, Object?>{},
      "/read-state": {
        "lan": true,
      },
      "/attachments": {
        "lan": true,
      },
      "/managed/project-agent": <String, Object?>{},
      "/approval-rules/revoke": {
        "control": true,
      },
      "/session-pin": {
        "lan": true,
      },
      "/history/search": {
        "lan": true,
      },
      "/history/locate": {
        "lan": true,
      },
      "/history/references": {
        "lan": true,
      },
      "/history/configure": <String, Object?>{},
      "/history/clear": <String, Object?>{},
      "/history/rebuild": <String, Object?>{},
      "/devin/terminal": <String, Object?>{},
      "/pair": {
        "lan": true,
      },
      "/pair/cancel": {
        "lan": true,
      },
      "/account-binding": {
        "lan": true,
      },
      "/push/subscribe": <String, Object?>{},
      "/push/unsubscribe": <String, Object?>{},
      "/logout": {
        "lan": true,
      },
      "/send": {
        "lan": true,
        "control": true,
      },
      "/stop": {
        "lan": true,
        "control": true,
      },
      "/approve": {
        "lan": true,
        "control": true,
      },
      "/answer": {
        "lan": true,
        "control": true,
      },
      "/codex/queue-delete": {
        "lan": true,
        "control": true,
      },
      "/codex/goal-set": {
        "lan": true,
        "control": true,
      },
      "/codex/goal-pause": {
        "lan": true,
        "control": true,
      },
      "/codex/goal-resume": {
        "lan": true,
        "control": true,
      },
      "/codex/goal-clear": {
        "lan": true,
        "control": true,
      },
      "/managed/create": {
        "lan": true,
        "control": true,
      },
      "/managed/release": {
        "lan": true,
        "control": true,
      },
      "/managed/reconcile": {
        "lan": true,
        "control": true,
      },
      "/managed/action": {
        "control": true,
      },
      "/managed/settings-prepare": <String, Object?>{},
      "/artifact-tickets": {
        "lan": true,
      },
      "/live-preview-tickets": <String, Object?>{},
      "/attachments/delete": {
        "lan": true,
      },
      "/codex/inspect": <String, Object?>{},
    },
  };

  static const remoteLegacyCodex = {
    "prefix": "/codex/",
    "postOperations": [
      "inspect",
      "resume",
      "steer",
      "queue-add",
      "queue-update",
      "queue-delete",
      "queue-reorder",
      "queue-start",
      "rename",
      "archive",
      "unarchive",
      "fork",
      "settings",
      "goal-set",
      "goal-pause",
      "goal-resume",
      "goal-clear",
    ],
    "postTarget": "/managed/action",
    "nonControlPath": "/codex/inspect",
    "getAliases": {
      "/codex/capabilities": "/managed/capabilities",
      "/codex/queue": "/managed/queue",
      "/codex/session-settings": "/managed/settings",
      "/codex/goals": "/managed/goals",
      "/codex/context-options": "/managed/resources",
    },
  };

  static const remoteManagedActionOperations = [
    "inspect",
    "resume",
    "steer",
    "queue-add",
    "queue-update",
    "queue-delete",
    "queue-reorder",
    "queue-start",
    "rename",
    "archive",
    "unarchive",
    "fork",
    "settings",
    "goal-set",
    "goal-pause",
    "goal-resume",
    "goal-clear",
    "queue-pause",
    "queue-resume",
    "queue-steer",
    "open-model-picker",
    "adopt-terminal",
    "handover-terminal",
    "usage-limit-cancel",
    "usage-limit-continue",
    "delete",
    "compact",
    "terminals-clean",
  ];

  static const remoteReceiptRoute = {
    "path": "/requests/{requestId}",
    "method": "GET",
    "lan": true,
  };

  static const remoteSocketRoute = {
    "path": "/socket",
    "method": "GET",
    "transport": "websocket",
  };

  static const remoteErrorCodes = {
    "codexAppServerUnavailable": "codex-app-server-unavailable",
    "codexContextOutsideWorkspace": "codex-context-outside-workspace",
    "codexDesktopOwnerMissing": "codex-desktop-owner-missing",
    "codexHomeChanged": "codex-home-changed",
    "codexHomeUnavailable": "codex-home-unavailable",
    "codexSessionDirectoryMissing": "codex-session-directory-missing",
    "codexSessionDirectoryNotDirectory": "codex-session-directory-not-directory",
    "codexSessionDirectoryUnsafe": "codex-session-directory-unsafe",
    "codexSessionDirectoryUnverified": "codex-session-directory-unverified",
    "nativeCollaborationModesUnavailable": "native-collaboration-modes-unavailable",
    "nativeSessionUnconfirmed": "native-session-unconfirmed",
    "recoveryRequired": "recovery-required",
    "requestInterrupted": "request-interrupted",
    "sessionAlreadyManaged": "session-already-managed",
    "sessionNotRunning": "session-not-running",
    "sessionRunnerUnavailable": "session-runner-unavailable",
    "nativeSessionWorkspaceMismatch": "session-workspace-mismatch",
    "unverifiedSessionIdentity": "unverified-session-identity",
    "accessChanged": "access_changed",
    "sessionScopeChanged": "access-changed",
    "accessEnded": "access_ended",
    "accountLoginRequired": "account_login_required",
    "accountLoginUnavailable": "account_login_unavailable",
    "accountUnavailable": "account_unavailable",
    "accountRestricted": "account-restricted",
    "modelUnverified": "model-unverified",
    "agentkibUnavailable": "agentkib-unavailable",
    "alreadyPaired": "already_paired",
    "antigravityAcpList": "antigravity-acp-list",
    "antigravityAcpRecord": "antigravity-acp-record",
    "antigravityAcpWorkspaceUnavailable": "antigravity-acp-workspace-unavailable",
    "antigravityDatabaseRecord": "antigravity-database-record",
    "antigravityDatabaseSource": "antigravity-database-source",
    "antigravityLocalLimit": "antigravity-local-limit",
    "antigravityNativeList": "antigravity-native-list",
    "antigravitySummaryRecord": "antigravity-summary-record",
    "antigravitySummarySource": "antigravity-summary-source",
    "antigravityTrajectoryRecord": "antigravity-trajectory-record",
    "antigravityAcpDisabled": "antigravity-acp-disabled",
    "antigravityCliUnavailable": "antigravity-cli-unavailable",
    "antigravityLoginRequired": "antigravity-login-required",
    "antigravityRunFailed": "antigravity-run-failed",
    "antigravityUsageLimited": "antigravity-usage-limited",
    "approvalAuditUnavailable": "approval_audit_unavailable",
    "approvalNotDelegated": "approval-not-delegated",
    "approvalNotWaiting": "approval-not-waiting",
    "approvalRuleReadOnly": "approval_rule_read_only",
    "approvalRuleRevokeFailed": "approval_rule_revoke_failed",
    "approvalRuleStale": "approval_rule_stale",
    "approvalRulesUnavailable": "approval_rules_unavailable",
    "approvalUnavailable": "approval_unavailable",
    "artifactAccessChanged": "artifact_access_changed",
    "artifactAccessDenied": "artifact_access_denied",
    "artifactBundleDenied": "artifact_bundle_denied",
    "artifactBundleTooLarge": "artifact_bundle_too_large",
    "artifactChanged": "artifact_changed",
    "artifactDirectoryTooLarge": "artifact_directory_too_large",
    "artifactInvalidHost": "artifact_invalid_host",
    "artifactInvalidOrigin": "artifact_invalid_origin",
    "artifactInvalidPath": "artifact_invalid_path",
    "artifactInvalidPreflight": "artifact_invalid_preflight",
    "artifactInvalidRange": "artifact_invalid_range",
    "artifactInvalidTtl": "artifact_invalid_ttl",
    "artifactInvalidUtf8": "artifact_invalid_utf8",
    "artifactMethodNotAllowed": "artifact_method_not_allowed",
    "artifactNotDirectory": "artifact_not_directory",
    "artifactNotFile": "artifact_not_file",
    "artifactNotFound": "artifact_not_found",
    "artifactNotText": "artifact_not_text",
    "artifactPathDenied": "artifact_path_denied",
    "artifactPreparationBusy": "artifact_preparation_busy",
    "artifactReferenceLimit": "artifact_reference_limit",
    "artifactRequestLimit": "artifact_request_limit",
    "artifactRootUnavailable": "artifact_root_unavailable",
    "artifactSensitivePath": "artifact_sensitive_path",
    "artifactSnapshotLimit": "artifact_snapshot_limit",
    "artifactTicketExpired": "artifact_ticket_expired",
    "artifactTicketLimit": "artifact_ticket_limit",
    "artifactTooLarge": "artifact_too_large",
    "artifactTransferLimit": "artifact_transfer_limit",
    "artifactUnavailable": "artifact_unavailable",
    "assetTooLarge": "asset_too_large",
    "attachmentChanged": "attachment_changed",
    "attachmentChangedDetail": "attachment-changed",
    "attachmentEmpty": "attachment_empty",
    "attachmentIndexInvalid": "attachment_index_invalid",
    "attachmentIndexMissingReferences": "attachment_index_missing_references",
    "attachmentInUse": "attachment_in_use",
    "attachmentInvalid": "attachment-invalid",
    "attachmentNotFound": "attachment_not_found",
    "attachmentRequestConflict": "attachment_request_conflict",
    "attachmentRequestSettled": "attachment_request_settled",
    "attachmentRequestsInvalid": "attachment_requests_invalid",
    "attachmentsRequireSameOrigin": "attachments_require_same_origin",
    "attachmentsTooLarge": "attachments_too_large",
    "attachmentStorageFull": "attachment_storage_full",
    "attachmentsUnavailable": "attachments_unavailable",
    "attachmentsUnsupported": "attachments-unsupported",
    "attachmentTooLarge": "attachment_too_large",
    "attachmentUnavailable": "attachment-unavailable",
    "attachmentWorkspaceChanged": "attachment_workspace_changed",
    "attachmentWorkspaceUnavailable": "attachment_workspace_unavailable",
    "authorizationChanged": "authorization-changed",
    "bodyTooLarge": "body_too_large",
    "capabilityUnavailable": "capability_unavailable",
    "catalogReadTimeout": "catalog_read_timeout",
    "catalogStale": "catalog_stale",
    "catalogStaleDetail": "catalog-stale",
    "claudeBackgroundSessionRunning": "claude-background-session-running",
    "claudeCliTooOld": "claude-cli-too-old",
    "claudeCliUnavailable": "claude-cli-unavailable",
    "claudeCommandBackground": "claude-command-background",
    "claudeCommandClear": "claude-command-clear",
    "claudeCommandGoal": "claude-command-goal",
    "claudeCommandOwnerOnly": "claude-command-owner-only",
    "claudeCommandRename": "claude-command-rename",
    "claudeCommandSettings": "claude-command-settings",
    "claudeImagesTooLarge": "claude_images_too_large",
    "claudeOwnerBusy": "claude-owner-busy",
    "claudeOwnerCheckUnavailable": "claude-owner-check-unavailable",
    "claudeSessionFingerprintChanged": "claude-session-fingerprint-changed",
    "claudeStartupModelsUnavailable": "claude-startup-models-unavailable",
    "claudeTerminalExitRefused": "claude-terminal-exit-refused",
    "claudeTerminalForegroundUnconfirmed": "claude-terminal-foreground-unconfirmed",
    "claudeTerminalHandoverModelUnconfirmed": "claude-terminal-handover-model-unconfirmed",
    "claudeTerminalHandoverNotResumed": "claude-terminal-handover-not-resumed",
    "claudeHandoverInitializeUnconfirmed": "claude-handover-initialize-unconfirmed",
    "claudeHandoverSettingsUnconfirmed": "claude-handover-settings-unconfirmed",
    "claudeTerminalHandoverPermissionUnconfirmed": "claude-terminal-handover-permission-unconfirmed",
    "claudeTerminalHandoverResumeUnconfirmed": "claude-terminal-handover-resume-unconfirmed",
    "claudeTerminalHandoverUnavailable": "claude-terminal-handover-unavailable",
    "claudeTerminalHandoverWorkspaceUnavailable": "claude-terminal-handover-workspace-unavailable",
    "claudeTerminalReportOwnerUnavailable": "claude-terminal-report-owner-unavailable",
    "claudeTerminalReportUnconfirmed": "claude-terminal-report-unconfirmed",
    "claudeTranscriptMissing": "claude-transcript-missing",
    "clientLimit": "client_limit",
    "codexCliUnavailable": "codex-cli-unavailable",
    "codexCliVersionTooOld": "codex-cli-version-too-old",
    "codexCliVersionUnavailable": "codex-cli-version-unavailable",
    "codexContextUnavailable": "codex_context_unavailable",
    "codexDesktopIpcUnavailable": "codex-desktop-ipc-unavailable",
    "codexDesktopVersionTooOld": "codex-desktop-version-too-old",
    "codexOwnerBusy": "codex-owner-busy",
    "codexOwnerCheckUnavailable": "codex-owner-check-unavailable",
    "codexOwnerWaitNotCancelled": "codex-owner-wait-not-cancelled",
    "codexPolicyMismatch": "codex-policy-mismatch",
    "codexSandboxMismatch": "codex-sandbox-mismatch",
    "codexTurnStartRejected": "codex-turn-start-rejected",
    "codexWaitingForOwner": "codex-waiting-for-owner",
    "codexWorkspaceMismatch": "codex-workspace-mismatch",
    "codexWritableRootsMismatch": "codex-writable-roots-mismatch",
    "computerSignedOut": "computer_signed_out",
    "connectionFailed": "connection_failed",
    "contextUnavailable": "context_unavailable",
    "controlOutcomeUnconfirmed": "control-outcome-unconfirmed",
    "controlPreflightRejected": "control_preflight_rejected",
    "controlUnavailable": "control_unavailable",
    "createPermissionUnconfirmed": "create-permission-unconfirmed",
    "crossSiteRequest": "cross_site_request",
    "csrfRejected": "csrf_rejected",
    "decisionUnavailable": "decision_unavailable",
    "defaultsUnavailable": "defaults_unavailable",
    "delegationPaused": "delegation-paused",
    "deviceLimit": "device_limit",
    "deadlineExceeded": "deadline-exceeded",
    "devinAuthProbeFailed": "devin-auth-probe-failed",
    "devinCliUnavailable": "devin-cli-unavailable",
    "devinCliUpdateRequired": "devin-cli-update-required",
    "devinLoginRequired": "devin-login-required",
    "devinRunFailed": "devin-run-failed",
    "devinRunStopped": "devin-run-stopped",
    "devinSessionNotFound": "devin-session-not-found",
    "devinSourceBusy": "devin-source-busy",
    "devinSourceChanged": "devin-source-changed",
    "devinSourceCorrupt": "devin-source-corrupt",
    "devinSourceDenied": "devin-source-denied",
    "devinSourceLimit": "devin-source-limit",
    "devinSourceRecord": "devin-source-record",
    "devinSourceUnavailable": "devin-source-unavailable",
    "devinSourceUnsafe": "devin-source-unsafe",
    "devinSourceUnsupported": "devin-source-unsupported",
    "backendClosing": "backend-closing",
    "workerBusy": "worker-busy",
    "workerQueuePaused": "worker-queue-paused",
    "workerRemoved": "worker-removed",
    "workerCommandUnsupported": "worker-command-unsupported",
    "workerTaskRegistrationFailed": "worker-task-registration-failed",
    "workerControlRecordFailed": "worker-control-record-failed",
    "workerFailed": "worker-failed",
    "devinWorkspaceUntrusted": "devin-workspace-untrusted",
    "devinWorkspaceTrustUnverified": "devin-workspace-trust-unverified",
    "dshAttachmentsUnavailable": "dsh-attachments-unavailable",
    "dshCommandAttachments": "dsh-command-attachments",
    "dshCommandFailed": "dsh-command-failed",
    "dshCommandFullAccess": "dsh-command-full-access",
    "dshCommandUnavailable": "dsh-command-unavailable",
    "dshCommandWindowOnly": "dsh-command-window-only",
    "dshCreateAmbiguous": "dsh-create-ambiguous",
    "dshCreateModelNotApplied": "dsh-create-model-not-applied",
    "dshCreateModelSelectionUnsupported": "dsh-create-model-selection-unsupported",
    "dshCreatePermissionNotApplied": "dsh-create-permission-not-applied",
    "dshCreatePermissionSelectionUnsupported": "dsh-create-permission-selection-unsupported",
    "dshExited": "dsh-exited",
    "dshLauncherUnavailable": "dsh-launcher-unavailable",
    "dshModelsUnavailable": "dsh-models-unavailable",
    "dshNativeStatusUnknown": "dsh-native-status-unknown",
    "dshHistoryTimeout": "dsh-history-timeout",
    "dshHistoryUnavailable": "dsh-history-unavailable",
    "dshRuntimeOffline": "dsh-runtime-offline",
    "dshSessionAmbiguous": "dsh-session-ambiguous",
    "dshSessionControllerUnavailable": "dsh-session-controller-unavailable",
    "dshSessionInUse": "dsh-session-in-use",
    "dshStartFailed": "dsh-start-failed",
    "dshVersionUnsupported": "dsh-version-unsupported",
    "duplicateRequest": "duplicate_request",
    "emptySettings": "empty_settings",
    "followerOperationUnverified": "follower-operation-unverified",
    "goalActionUnavailable": "goal-action-unavailable",
    "goalChanged": "goal-changed",
    "goalRoundsExhausted": "goal-rounds-exhausted",
    "goalTokenBudgetUnavailable": "goal-token-budget-unavailable",
    "historyOwnerChanged": "history-owner-changed",
    "historyReadRouteRequired": "history_read_route_required",
    "historyReadTimeout": "history_read_timeout",
    "historyReferenceRangeInvalid": "history-reference-range-invalid",
    "historyReferencesNotSupported": "history_references_not_supported",
    "historyReferencesTooLarge": "history-references-too-large",
    "historyRequestCancelled": "history_request_cancelled",
    "historySearchCacheUnavailable": "history-search-cache-unavailable",
    "historySearchCursorInvalid": "history-search-cursor-invalid",
    "historySearchCursorStale": "history-search-cursor-stale",
    "historySearchDisabled": "history-search-disabled",
    "historySearchInputInvalid": "history-search-input-invalid",
    "historySourceChanged": "history-source-changed",
    "historySourceOwnerChanged": "history-source-owner-changed",
    "historySourceStale": "history-source-stale",
    "historyReadFailed": "history-read-failed",
    "historyReadMissing": "history-read-missing",
    "historySourceUnavailable": "history-source-unavailable",
    "historyProjectionUnavailable": "history-projection-unavailable",
    "imageChanged": "image_changed",
    "imageTooLarge": "image_too_large",
    "imageUnavailable": "image_unavailable",
    "imageUnsupported": "image_unsupported",
    "incompatibleProtocol": "incompatible_protocol",
    "interactionDecisionUnavailable": "interaction_decision_unavailable",
    "interactionExpired": "interaction_expired",
    "interactionHandledElsewhere": "interaction-handled-elsewhere",
    "hostQueuePending": "host-queue-pending",
    "interactionNoLongerPending": "interaction-no-longer-pending",
    "interactionNotActionable": "interaction-not-actionable",
    "interactionStateChanged": "interaction-state-changed",
    "invalidAccountLogin": "invalid_account_login",
    "invalidAccountProof": "invalid_account_proof",
    "invalidAgent": "invalid_agent",
    "invalidAnswers": "invalid_answers",
    "invalidApprovalAuditCursor": "invalid_approval_audit_cursor",
    "invalidApprovalAuditQuery": "invalid_approval_audit_query",
    "invalidApprovalRuleRequest": "invalid_approval_rule_request",
    "invalidAttachmentImage": "invalid_attachment_image",
    "invalidAttachmentName": "invalid_attachment_name",
    "invalidAttachmentRequest": "invalid_attachment_request",
    "invalidAttachmentResponse": "invalid_attachment_response",
    "invalidAttachments": "invalid_attachments",
    "invalidAttachmentType": "invalid_attachment_type",
    "invalidCursor": "invalid_cursor",
    "invalidDecision": "invalid_decision",
    "invalidDiffKind": "invalid_diff_kind",
    "invalidDirectoryId": "invalid_directory_id",
    "invalidEffort": "invalid_effort",
    "invalidGoalIntent": "invalid_goal_intent",
    "invalidHistoryConfiguration": "invalid_history_configuration",
    "invalidHistoryLocation": "invalid_history_location",
    "invalidHistoryQuery": "invalid_history_query",
    "invalidHistoryReference": "invalid_history_reference",
    "invalidHistoryReferences": "invalid_history_references",
    "invalidHistoryRequest": "invalid_history_request",
    "invalidHistoryResolution": "invalid_history_resolution",
    "invalidHost": "invalid_host",
    "invalidImageId": "invalid_image_id",
    "invalidImageRequest": "invalid_image_request",
    "invalidImageResponse": "invalid_image_response",
    "invalidInput": "invalid_input",
    "invalidJson": "invalid_json",
    "invalidLanAddress": "invalid_lan_address",
    "invalidLeadDelegation": "invalid-lead-delegation",
    "invalidLeadRequest": "invalid-lead-request",
    "invalidLeadTurnLimit": "invalid-lead-turn-limit",
    "invalidLeadWorkspaces": "invalid-lead-workspaces",
    "invalidLimit": "invalid_limit",
    "invalidNotificationPolicy": "invalid_notification_policy",
    "invalidNotificationQuery": "invalid_notification_query",
    "invalidObjective": "invalid_objective",
    "invalidOperation": "invalid_operation",
    "invalidOrigin": "invalid_origin",
    "invalidPairingCode": "invalid_pairing_code",
    "invalidPath": "invalid_path",
    "invalidPolicy": "invalid-policy",
    "invalidPreflight": "invalid_preflight",
    "invalidPushSubscription": "invalid_push_subscription",
    "invalidQueueOrder": "invalid_queue_order",
    "invalidReadStateRequest": "invalid_read_state_request",
    "invalidRequest": "invalid_request",
    "invalidRequestDetail": "invalid-request",
    "invalidRequestId": "invalid_request_id",
    "invalidResourceIds": "invalid_resource_ids",
    "invalidRestoreDefaults": "invalid_restore_defaults",
    "invalidRevision": "invalid_revision",
    "invalidSavedConfiguration": "invalid_saved_configuration",
    "invalidSessionPinRequest": "invalid_session_pin_request",
    "invalidSubagentId": "invalid_subagent_id",
    "invalidText": "invalid_text",
    "invalidTokenBudget": "invalid_token_budget",
    "jsonRequired": "json_required",
    "lanAddressUnavailable": "lan_address_unavailable",
    "leadClaudeTerminalDisconnected": "lead-claude-terminal-disconnected",
    "leadExists": "lead-exists",
    "leadNotControllable": "lead-not-controllable",
    "leadRequiresManagedClaude": "lead-requires-managed-claude",
    "leadToolsUnavailable": "lead-tools-unavailable",
    "leadTransferred": "lead-transferred",
    "leadUnavailable": "lead-unavailable",
    "livePreviewCrossSite": "live_preview_cross_site",
    "livePreviewDenied": "live_preview_denied",
    "livePreviewExpired": "live_preview_expired",
    "livePreviewInvalidHost": "live_preview_invalid_host",
    "livePreviewMethodNotAllowed": "live_preview_method_not_allowed",
    "livePreviewNotFound": "live_preview_not_found",
    "livePreviewPortBlocked": "live_preview_port_blocked",
    "livePreviewPortReserved": "live_preview_port_reserved",
    "livePreviewRequestLimit": "live_preview_request_limit",
    "livePreviewTicketLimit": "live_preview_ticket_limit",
    "livePreviewUnreachable": "live_preview_unreachable",
    "livePreviewWorkerRequired": "live_preview_worker_required",
    "liveSessionLimit": "live-session-limit",
    "managedSessionLimit": "managed-session-limit",
    "methodNotAllowed": "method_not_allowed",
    "missingPrompt": "missing_prompt",
    "modelImagesUnsupported": "model-images-unsupported",
    "nativeEffortUnconfirmed": "native-effort-unconfirmed",
    "nativeModelUnconfirmed": "native-model-unconfirmed",
    "nativePolicyApprovalPolicyMismatch": "native-policy-approval-policy-mismatch",
    "nativePolicyApprovalsReviewerMismatch": "native-policy-approvals-reviewer-mismatch",
    "nativePolicyCwdMismatch": "native-policy-cwd-mismatch",
    "nativePolicyFullAccessRequired": "native-policy-full-access-required",
    "nativePolicySandboxNetworkMismatch": "native-policy-sandbox-network-mismatch",
    "nativePolicySandboxReadAccessMismatch": "native-policy-sandbox-read-access-mismatch",
    "nativePolicySandboxSlashTmpMismatch": "native-policy-sandbox-slash-tmp-mismatch",
    "nativePolicySandboxTmpdirMismatch": "native-policy-sandbox-tmpdir-mismatch",
    "nativePolicySandboxTypeMismatch": "native-policy-sandbox-type-mismatch",
    "nativePolicySandboxWritableRootsMismatch": "native-policy-sandbox-writable-roots-mismatch",
    "nativePolicyUnconfirmed": "native-policy-unconfirmed",
    "notFound": "not_found",
    "notificationPolicyUnavailable": "notification_policy_unavailable",
    "operationBusy": "operation_busy",
    "operationUnavailable": "operation_unavailable",
    "orchestrationUnavailable": "orchestration-unavailable",
    "outcomeGracePeriod": "outcome_grace_period",
    "outcomeUnknown": "outcome_unknown",
    "ownerOpenedElsewhere": "owner-opened-elsewhere",
    "ownerRequired": "owner_required",
    "pauseOriginalGoalBeforeHandoff": "pause-original-goal-before-handoff",
    "peerPairingAttemptsExhausted": "REMOTE_PAIRING_ATTEMPTS_EXHAUSTED",
    "peerPairingMismatch": "REMOTE_PAIRING_MISMATCH",
    "peerPairingTimedOut": "REMOTE_PAIRING_TIMED_OUT",
    "peerPairingUpdateRequired": "REMOTE_PAIRING_UPDATE_REQUIRED",
    "peerPairingWrongCode": "REMOTE_PAIRING_WRONG_CODE",
    "pendingLimit": "pending_limit",
    "pendingStorageUnavailable": "pending_storage_unavailable",
    "permissionDenied": "permission_denied",
    "platformUnsupported": "platform-unsupported",
    "portInUse": "port_in_use",
    "previewFailed": "preview_failed",
    "previewUnavailable": "preview_unavailable",
    "projectAgentFailed": "project_agent_failed",
    "promptTooLarge": "prompt_too_large",
    "providerControlNotAllowed": "provider_control_not_allowed",
    "pushActionUnavailable": "push_action_unavailable",
    "pushUnavailable": "push_unavailable",
    "questionUnavailable": "question_unavailable",
    "queueAttachmentsEditUnsupported": "queue_attachments_edit_unsupported",
    "queueItemUnavailable": "queue_item_unavailable",
    "queueItemUnavailableDetail": "queue-item-unavailable",
    "queueLimit": "queue-limit",
    "queueRequiresRunningTurn": "queue_requires_running_turn",
    "queueTooLarge": "queue_too_large",
    "queueFull": "queue-full",
    "quitWorkCandidateUnavailable": "quit-work-candidate-unavailable",
    "quitWorkEvidenceChanged": "quit-work-evidence-changed",
    "quitWorkJournalUnavailable": "quit-work-journal-unavailable",
    "quitWorkListUnavailable": "quit-work-list-unavailable",
    "quitWorkManualRequired": "quit-work-manual-required",
    "quitWorkPlanUnavailable": "quit-work-plan-unavailable",
    "quitWorkQueueRestoreFailed": "quit-work-queue-restore-failed",
    "quitWorkQueueUnconfirmed": "quit-work-queue-unconfirmed",
    "rateLimited": "rate_limited",
    "readStateConflict": "read_state_conflict",
    "readStateConflictDetail": "read-state-conflict",
    "readStateUnavailable": "read_state_unavailable",
    "readStateUnavailableDetail": "read-state-unavailable",
    "readStateUnsupported": "read_state_unsupported",
    "readStateUnsupportedDetail": "read-state-unsupported",
    "receiptUnavailable": "receipt_unavailable",
    "relayUnavailable": "relay_unavailable",
    "requestNotAuthorized": "request_not_authorized",
    "remoteEnableUnavailable": "remote_enable_unavailable",
    "remoteEnvironmentNotSupported": "remote-environment-not-supported",
    "requestConflict": "request_conflict",
    "requestFailed": "request_failed",
    "runtimeReadTimeout": "runtime_read_timeout",
    "runtimeUnavailable": "runtime_unavailable",
    "requestIdConflict": "request_id_conflict",
    "resourcesNotSupported": "resources_not_supported",
    "resourceUnavailable": "resource_unavailable",
    "responseTooLarge": "response_too_large",
    "rpcApplicationFailure": "rpc_application_failure",
    "rpcIncompatibleProtocol": "rpc_incompatible_protocol",
    "rpcInvalidParams": "rpc_invalid_params",
    "rpcInvalidRequest": "rpc_invalid_request",
    "rpcMethodNotFound": "rpc_method_not_found",
    "sessionBusy": "session-busy",
    "sessionCompacting": "session-compacting",
    "sessionControlNotAllowed": "session_control_not_allowed",
    "sessionImageChanged": "session-image-changed",
    "sessionImageInvalid": "session-image-invalid",
    "sessionImageTooLarge": "session-image-too-large",
    "sessionImageUnavailable": "session-image-unavailable",
    "sessionImageUnsupported": "session-image-unsupported",
    "sessionMediaChanged": "session-media-changed",
    "sessionMediaInvalid": "session-media-invalid",
    "sessionMediaRangeInvalid": "session-media-range-invalid",
    "sessionMediaUnavailable": "session-media-unavailable",
    "sessionMediaUnsupported": "session-media-unsupported",
    "sessionIndexStale": "session_index_stale",
    "sessionIndexStaleDetail": "session-index-stale",
    "sessionIsAProjectAgent": "session-is-a-project-agent",
    "sessionIsAWorker": "session-is-a-worker",
    "sessionManagedByAnotherRuntime": "session-managed-by-another-runtime",
    "sessionNotFound": "session_not_found",
    "sessionOpenElsewhere": "session-open-elsewhere",
    "sessionPinBusy": "session_pin_busy",
    "sessionPinUnavailable": "session_pin_unavailable",
    "sessionReleased": "session-released",
    "sessionRetiring": "session-retiring",
    "sessionUnknown": "session_unknown",
    "sessionUnavailable": "session-unavailable",
    "sessionWorkspaceMismatch": "session_workspace_mismatch",
    "sessionWorkspaceUnavailable": "session-workspace-unavailable",
    "settingUnavailable": "setting_unavailable",
    "staleBoot": "stale_boot",
    "staleClaudeRevision": "stale-Claude-revision",
    "sourcePartial": "source-partial",
    "sourceUnavailable": "source-unavailable",
    "staleCursor": "stale_cursor",
    "sendAdmissionUnsettled": "send-admission-unsettled",
    "sendAdmissionRevisionUnavailable": "send-admission-revision-unavailable",
    "turnInterleaved": "turn-interleaved",
    "settingsChanged": "settings-changed",
    "bindingChanged": "binding-changed",
    "runtimeRestarted": "runtime-restarted",
    "staleState": "stale_state",
    "staleQueueOrder": "stale-queue-order",
    "stateUnavailable": "state_unavailable",
    "streamBackpressure": "stream_backpressure",
    "streamCursorTooLarge": "stream_cursor_too_large",
    "streamInvalidResponse": "stream_invalid_response",
    "streamLimit": "stream_limit",
    "streamTooLarge": "stream_too_large",
    "streamUnavailable": "stream_unavailable",
    "subagentUnavailable": "subagent_unavailable",
    "subagentUnavailableDetail": "subagent-unavailable",
    "tooManyInputItems": "too_many_input_items",
    "transcriptCursorInvalid": "TRANSCRIPT_CURSOR_INVALID",
    "transcriptCursorStale": "TRANSCRIPT_CURSOR_STALE",
    "transcriptScanStateLimit": "TRANSCRIPT_SCAN_STATE_LIMIT",
    "transcriptUnreadable": "TRANSCRIPT_UNREADABLE",
    "turnUnavailable": "turn_unavailable",
    "stopUnavailable": "stop-unavailable",
    "turnChanged": "turn-changed",
    "turnEnded": "turn-ended",
    "unpaired": "unpaired",
    "userTodoChanged": "todo-changed",
    "userTodoAlreadyResolved": "todo-already-resolved",
    "userTodoLimitReached": "todo-limit-reached",
    "unsupportedCodexCliVersion": "unsupported-codex-cli-version",
    "unsupportedEffort": "unsupported_effort",
    "unsupportedEffortDetail": "unsupported-effort",
    "unsupportedHost": "unsupported_host",
    "unsupportedMode": "unsupported_mode",
    "unsupportedModel": "unsupported_model",
    "unsupportedModelDetail": "unsupported-model",
    "unsupportedPermissionMode": "unsupported_permission_mode",
    "unsupportedPolicy": "unsupported_policy",
    "unsupportedProviderResources": "unsupported_provider_resources",
    "unsupportedServiceTier": "unsupported_service_tier",
    "unsupportedServiceTierDetail": "unsupported-service-tier",
    "unverifiedInstallation": "unverified-installation",
    "uploadFailed": "upload_failed",
    "webBusy": "web-busy",
    "webServerError": "web_server_error",
    "webStartFailed": "web_start_failed",
    "webStateSaveFailed": "web_state_save_failed",
    "missingApproval": "missing-approval",
    "missingQuestion": "missing-question",
    "missingText": "missing-text",
    "notAProjectAgent": "not-a-project-agent",
    "questionNotDelegated": "question-not-delegated",
    "questionNotWaiting": "question-not-waiting",
    "reportLeadUsageLimited": "report-lead-usage-limited",
    "reportQueueFull": "report-queue-full",
    "reportQueueUpdateRefused": "report-queue-update-refused",
    "reportReceiptMismatch": "report-receipt-mismatch",
    "reportStorageUnavailable": "report-storage-unavailable",
    "reportTargetUnavailable": "report-target-unavailable",
    "reportTooLong": "report-too-long",
    "steerUnsupported": "steer-unsupported",
    "toolNotOffered": "tool-not-offered",
    "unknownWorkerTool": "unknown-tool",
    "workerActionFailed": "worker-action-failed",
    "workerAgentUnsupported": "worker-agent-unsupported",
    "workerAssignmentChanged": "worker-assignment-changed",
    "workerLimitReached": "worker-limit-reached",
    "workerNotAssigned": "worker-not-assigned",
    "workerNotControllable": "worker-not-controllable",
    "workerHistoryReadFailed": "worker-history-read-failed",
    "workerNotRunning": "worker-not-running",
    "workerOutsideProject": "worker-outside-project",
    "workerProbeFailed": "worker-probe-failed",
    "workerTerminalDisconnected": "worker-terminal-disconnected",
    "workerRestartFailed": "worker-restart-failed",
    "workerRestartInProgress": "worker-restart-in-progress",
    "workerRestartNativeInputPending": "worker-restart-native-input-pending",
    "workerRestartNotReady": "worker-restart-not-ready",
    "workerRestartOutcomeUnknown": "worker-restart-outcome-unknown",
    "workerRestartRateLimit": "worker-restart-rate-limit",
    "workerRestartUnsupported": "worker-restart-unsupported",
    "workerRestartUserOnly": "worker-restart-user-only",
    "workerRunning": "worker-running",
    "workerSettingsUnavailable": "worker-settings-unavailable",
    "workerStaleOrDisabledControl": "stale-or-disabled-control",
    "workerStateUnavailable": "worker-state-unavailable",
    "workerToolInvalidAnswers": "invalid-answers",
    "workerToolInvalidApproval": "invalid-approval",
    "workerToolInvalidDecision": "invalid-decision",
    "workerToolInvalidInput": "invalid-input",
    "workerToolInvalidMode": "invalid-mode",
    "workerToolInvalidQuestion": "invalid-question",
    "workerToolInvalidText": "invalid-text",
    "workerToolInvalidTitle": "invalid-title",
    "workerToolInvalidWorker": "invalid-worker",
    "workerUnavailable": "worker-unavailable",
    "workerUsageLimited": "worker-usage-limited",
    "workspaceNotAllowed": "workspace-not-allowed",
    "workspaceNotAuthorized": "workspace_not_authorized",
    "workspaceUnavailable": "workspace-unavailable",
  };

  static const remoteErrorRetryPolicies = [
    "unclassified",
    "never",
    "after-refresh",
    "after-backoff",
    "after-user-action",
    "reconcile-only",
  ];

  static const remoteErrorContract = {
    "codexAppServerUnavailable": {
      "code": "codex-app-server-unavailable",
      "retry": "after-backoff",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-app-server-unavailable",
      },
    },
    "codexContextOutsideWorkspace": {
      "code": "codex-context-outside-workspace",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-context-outside-workspace",
      },
    },
    "codexDesktopOwnerMissing": {
      "code": "codex-desktop-owner-missing",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-desktop-owner-missing",
      },
    },
    "codexHomeChanged": {
      "code": "codex-home-changed",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-home-changed",
      },
    },
    "codexHomeUnavailable": {
      "code": "codex-home-unavailable",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-home-unavailable",
      },
    },
    "codexSessionDirectoryMissing": {
      "code": "codex-session-directory-missing",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-session-directory-missing",
      },
    },
    "codexSessionDirectoryNotDirectory": {
      "code": "codex-session-directory-not-directory",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-session-directory-not-directory",
      },
    },
    "codexSessionDirectoryUnsafe": {
      "code": "codex-session-directory-unsafe",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-session-directory-unsafe",
      },
    },
    "codexSessionDirectoryUnverified": {
      "code": "codex-session-directory-unverified",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-session-directory-unverified",
      },
    },
    "nativeCollaborationModesUnavailable": {
      "code": "native-collaboration-modes-unavailable",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-collaboration-modes-unavailable",
      },
    },
    "nativeSessionUnconfirmed": {
      "code": "native-session-unconfirmed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-session-unconfirmed",
      },
    },
    "recoveryRequired": {
      "code": "recovery-required",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "recovery-required",
      },
    },
    "requestInterrupted": {
      "code": "request-interrupted",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "request-interrupted",
      },
    },
    "sessionAlreadyManaged": {
      "code": "session-already-managed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-already-managed",
      },
    },
    "sessionNotRunning": {
      "code": "session-not-running",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-not-running",
      },
    },
    "sessionRunnerUnavailable": {
      "code": "session-runner-unavailable",
      "retry": "after-backoff",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-runner-unavailable",
      },
    },
    "nativeSessionWorkspaceMismatch": {
      "code": "session-workspace-mismatch",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-workspace-mismatch",
      },
    },
    "unverifiedSessionIdentity": {
      "code": "unverified-session-identity",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "unverified-session-identity",
      },
    },
    "accessChanged": {
      "code": "access_changed",
      "retry": "unclassified",
      "http": {
        "status": 409,
        "overrides": {
          "accessRevokedDuringRequest": 403,
        },
      },
      "ipc": {
        "kind": "none",
      },
    },
    "sessionScopeChanged": {
      "code": "access-changed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "access-changed",
      },
    },
    "accessEnded": {
      "code": "access_ended",
      "retry": "unclassified",
      "http": {
        "status": 401,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "accountLoginRequired": {
      "code": "account_login_required",
      "retry": "unclassified",
      "http": {
        "status": 401,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "accountLoginUnavailable": {
      "code": "account_login_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "accountUnavailable": {
      "code": "account_unavailable",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "accountRestricted": {
      "code": "account-restricted",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "account-restricted",
      },
    },
    "modelUnverified": {
      "code": "model-unverified",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "model-unverified",
      },
    },
    "agentkibUnavailable": {
      "code": "agentkib-unavailable",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "alreadyPaired": {
      "code": "already_paired",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityAcpList": {
      "code": "antigravity-acp-list",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityAcpRecord": {
      "code": "antigravity-acp-record",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityAcpWorkspaceUnavailable": {
      "code": "antigravity-acp-workspace-unavailable",
      "retry": "after-user-action",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityDatabaseRecord": {
      "code": "antigravity-database-record",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityDatabaseSource": {
      "code": "antigravity-database-source",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityLocalLimit": {
      "code": "antigravity-local-limit",
      "retry": "never",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityNativeList": {
      "code": "antigravity-native-list",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravitySummaryRecord": {
      "code": "antigravity-summary-record",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravitySummarySource": {
      "code": "antigravity-summary-source",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityTrajectoryRecord": {
      "code": "antigravity-trajectory-record",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "antigravityAcpDisabled": {
      "code": "antigravity-acp-disabled",
      "retry": "never",
      "http": {
        "status": 409,
        "additional": {
          "historyRead": {
            "status": 500,
            "reasonFor": "request_failed",
            "readOnly": true,
          },
        },
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "antigravity-acp-disabled",
      },
    },
    "antigravityCliUnavailable": {
      "code": "antigravity-cli-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "antigravity-cli-unavailable",
      },
    },
    "antigravityLoginRequired": {
      "code": "antigravity-login-required",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "antigravity-login-required",
      },
    },
    "antigravityRunFailed": {
      "code": "antigravity-run-failed",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "antigravity-run-failed",
      },
    },
    "antigravityUsageLimited": {
      "code": "antigravity-usage-limited",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "antigravity-usage-limited",
      },
    },
    "approvalAuditUnavailable": {
      "code": "approval_audit_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "approvalNotDelegated": {
      "code": "approval-not-delegated",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "approvalNotWaiting": {
      "code": "approval-not-waiting",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "approvalRuleReadOnly": {
      "code": "approval_rule_read_only",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "approvalRuleRevokeFailed": {
      "code": "approval_rule_revoke_failed",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "approvalRuleStale": {
      "code": "approval_rule_stale",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "approvalRulesUnavailable": {
      "code": "approval_rules_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "approvalUnavailable": {
      "code": "approval_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactAccessChanged": {
      "code": "artifact_access_changed",
      "retry": "after-refresh",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactAccessDenied": {
      "code": "artifact_access_denied",
      "retry": "after-user-action",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactBundleDenied": {
      "code": "artifact_bundle_denied",
      "retry": "never",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactBundleTooLarge": {
      "code": "artifact_bundle_too_large",
      "retry": "after-user-action",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactChanged": {
      "code": "artifact_changed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactDirectoryTooLarge": {
      "code": "artifact_directory_too_large",
      "retry": "after-user-action",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactInvalidHost": {
      "code": "artifact_invalid_host",
      "retry": "never",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactInvalidOrigin": {
      "code": "artifact_invalid_origin",
      "retry": "never",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactInvalidPath": {
      "code": "artifact_invalid_path",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactInvalidPreflight": {
      "code": "artifact_invalid_preflight",
      "retry": "never",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactInvalidRange": {
      "code": "artifact_invalid_range",
      "retry": "after-refresh",
      "http": {
        "status": 416,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactInvalidTtl": {
      "code": "artifact_invalid_ttl",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactInvalidUtf8": {
      "code": "artifact_invalid_utf8",
      "retry": "after-user-action",
      "http": {
        "status": 415,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactMethodNotAllowed": {
      "code": "artifact_method_not_allowed",
      "retry": "never",
      "http": {
        "status": 405,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactNotDirectory": {
      "code": "artifact_not_directory",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactNotFile": {
      "code": "artifact_not_file",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactNotFound": {
      "code": "artifact_not_found",
      "retry": "after-refresh",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactNotText": {
      "code": "artifact_not_text",
      "retry": "after-user-action",
      "http": {
        "status": 415,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactPathDenied": {
      "code": "artifact_path_denied",
      "retry": "never",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactPreparationBusy": {
      "code": "artifact_preparation_busy",
      "retry": "after-backoff",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactReferenceLimit": {
      "code": "artifact_reference_limit",
      "retry": "after-user-action",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactRequestLimit": {
      "code": "artifact_request_limit",
      "retry": "after-backoff",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactRootUnavailable": {
      "code": "artifact_root_unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactSensitivePath": {
      "code": "artifact_sensitive_path",
      "retry": "never",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactSnapshotLimit": {
      "code": "artifact_snapshot_limit",
      "retry": "unclassified",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactTicketExpired": {
      "code": "artifact_ticket_expired",
      "retry": "after-refresh",
      "http": {
        "status": 410,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactTicketLimit": {
      "code": "artifact_ticket_limit",
      "retry": "after-backoff",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactTooLarge": {
      "code": "artifact_too_large",
      "retry": "after-user-action",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactTransferLimit": {
      "code": "artifact_transfer_limit",
      "retry": "after-backoff",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "artifactUnavailable": {
      "code": "artifact_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 500,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "assetTooLarge": {
      "code": "asset_too_large",
      "retry": "unclassified",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentChanged": {
      "code": "attachment_changed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentChangedDetail": {
      "code": "attachment-changed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "attachment-changed",
      },
    },
    "attachmentEmpty": {
      "code": "attachment_empty",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentIndexInvalid": {
      "code": "attachment_index_invalid",
      "retry": "after-user-action",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentIndexMissingReferences": {
      "code": "attachment_index_missing_references",
      "retry": "after-user-action",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentInUse": {
      "code": "attachment_in_use",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentInvalid": {
      "code": "attachment-invalid",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "attachment-invalid",
      },
    },
    "attachmentNotFound": {
      "code": "attachment_not_found",
      "retry": "after-refresh",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentRequestConflict": {
      "code": "attachment_request_conflict",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentRequestSettled": {
      "code": "attachment_request_settled",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentRequestsInvalid": {
      "code": "attachment_requests_invalid",
      "retry": "after-user-action",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentsRequireSameOrigin": {
      "code": "attachments_require_same_origin",
      "retry": "never",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentsTooLarge": {
      "code": "attachments_too_large",
      "retry": "after-user-action",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentStorageFull": {
      "code": "attachment_storage_full",
      "retry": "after-user-action",
      "http": {
        "status": 507,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentsUnavailable": {
      "code": "attachments_unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentsUnsupported": {
      "code": "attachments-unsupported",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "attachments-unsupported",
      },
    },
    "attachmentTooLarge": {
      "code": "attachment_too_large",
      "retry": "after-user-action",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentUnavailable": {
      "code": "attachment-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "attachment-unavailable",
      },
    },
    "attachmentWorkspaceChanged": {
      "code": "attachment_workspace_changed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "attachmentWorkspaceUnavailable": {
      "code": "attachment_workspace_unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "authorizationChanged": {
      "code": "authorization-changed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "bodyTooLarge": {
      "code": "body_too_large",
      "retry": "unclassified",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "capabilityUnavailable": {
      "code": "capability_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
        "overrides": {
          "routeDenied": 403,
          "handlerUnavailable": 404,
          "serviceUnavailable": 503,
        },
      },
      "ipc": {
        "kind": "none",
      },
    },
    "catalogReadTimeout": {
      "code": "catalog_read_timeout",
      "retry": "after-backoff",
      "http": {
        "status": 504,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "catalogStale": {
      "code": "catalog_stale",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "catalog-stale",
      },
    },
    "catalogStaleDetail": {
      "code": "catalog-stale",
      "retry": "after-refresh",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "catalog-stale",
      },
    },
    "claudeBackgroundSessionRunning": {
      "code": "claude-background-session-running",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-background-session-running",
      },
    },
    "claudeCliTooOld": {
      "code": "claude-cli-too-old",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-cli-too-old",
      },
    },
    "claudeCliUnavailable": {
      "code": "claude-cli-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-cli-unavailable",
      },
    },
    "claudeCommandBackground": {
      "code": "claude-command-background",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-command-background",
      },
    },
    "claudeCommandClear": {
      "code": "claude-command-clear",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-command-clear",
      },
    },
    "claudeCommandGoal": {
      "code": "claude-command-goal",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-command-goal",
      },
    },
    "claudeCommandOwnerOnly": {
      "code": "claude-command-owner-only",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-command-owner-only",
      },
    },
    "claudeCommandRename": {
      "code": "claude-command-rename",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-command-rename",
      },
    },
    "claudeCommandSettings": {
      "code": "claude-command-settings",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-command-settings",
      },
    },
    "claudeImagesTooLarge": {
      "code": "claude_images_too_large",
      "retry": "after-user-action",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "claudeOwnerBusy": {
      "code": "claude-owner-busy",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-owner-busy",
      },
    },
    "claudeOwnerCheckUnavailable": {
      "code": "claude-owner-check-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-owner-check-unavailable",
      },
    },
    "claudeSessionFingerprintChanged": {
      "code": "claude-session-fingerprint-changed",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-session-fingerprint-changed",
      },
    },
    "claudeStartupModelsUnavailable": {
      "code": "claude-startup-models-unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-startup-models-unavailable",
      },
    },
    "claudeTerminalExitRefused": {
      "code": "claude-terminal-exit-refused",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-terminal-exit-refused",
      },
    },
    "claudeTerminalForegroundUnconfirmed": {
      "code": "claude-terminal-foreground-unconfirmed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "claude-terminal-foreground-unconfirmed",
      },
    },
    "claudeTerminalHandoverModelUnconfirmed": {
      "code": "claude-terminal-handover-model-unconfirmed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "claude-terminal-handover-model-unconfirmed",
      },
    },
    "claudeTerminalHandoverNotResumed": {
      "code": "claude-terminal-handover-not-resumed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-terminal-handover-not-resumed",
      },
    },
    "claudeHandoverInitializeUnconfirmed": {
      "code": "claude-handover-initialize-unconfirmed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "claude-handover-initialize-unconfirmed",
      },
    },
    "claudeHandoverSettingsUnconfirmed": {
      "code": "claude-handover-settings-unconfirmed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "claude-handover-settings-unconfirmed",
      },
    },
    "claudeTerminalHandoverPermissionUnconfirmed": {
      "code": "claude-terminal-handover-permission-unconfirmed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "claude-terminal-handover-permission-unconfirmed",
      },
    },
    "claudeTerminalHandoverResumeUnconfirmed": {
      "code": "claude-terminal-handover-resume-unconfirmed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-terminal-handover-resume-unconfirmed",
      },
    },
    "claudeTerminalHandoverUnavailable": {
      "code": "claude-terminal-handover-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "claude-terminal-handover-unavailable",
      },
    },
    "claudeTerminalHandoverWorkspaceUnavailable": {
      "code": "claude-terminal-handover-workspace-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "claude-terminal-handover-workspace-unavailable",
      },
    },
    "claudeTerminalReportOwnerUnavailable": {
      "code": "claude-terminal-report-owner-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "claude-terminal-report-owner-unavailable",
      },
    },
    "claudeTerminalReportUnconfirmed": {
      "code": "claude-terminal-report-unconfirmed",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "claude-terminal-report-unconfirmed",
      },
    },
    "claudeTranscriptMissing": {
      "code": "claude-transcript-missing",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "claude-transcript-missing",
      },
    },
    "clientLimit": {
      "code": "client_limit",
      "retry": "unclassified",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "codexCliUnavailable": {
      "code": "codex-cli-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-cli-unavailable",
      },
    },
    "codexCliVersionTooOld": {
      "code": "codex-cli-version-too-old",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-cli-version-too-old",
      },
    },
    "codexCliVersionUnavailable": {
      "code": "codex-cli-version-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-cli-version-unavailable",
      },
    },
    "codexContextUnavailable": {
      "code": "codex_context_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "codexDesktopIpcUnavailable": {
      "code": "codex-desktop-ipc-unavailable",
      "retry": "after-backoff",
      "http": {
        "status": 409,
        "additional": {
          "sendAdmission": {
            "status": 409,
            "reasonFor": "codex-owner-busy",
          },
          "sendRuntimeRefusal": {
            "status": 409,
            "reasonFor": "control_preflight_rejected",
          },
        },
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-desktop-ipc-unavailable",
      },
    },
    "codexDesktopVersionTooOld": {
      "code": "codex-desktop-version-too-old",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "codexOwnerBusy": {
      "code": "codex-owner-busy",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-owner-busy",
      },
    },
    "codexOwnerCheckUnavailable": {
      "code": "codex-owner-check-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-owner-check-unavailable",
      },
    },
    "codexOwnerWaitNotCancelled": {
      "code": "codex-owner-wait-not-cancelled",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "codexPolicyMismatch": {
      "code": "codex-policy-mismatch",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-policy-mismatch",
      },
    },
    "codexSandboxMismatch": {
      "code": "codex-sandbox-mismatch",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-sandbox-mismatch",
      },
    },
    "codexTurnStartRejected": {
      "code": "codex-turn-start-rejected",
      "retry": "unclassified",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-turn-start-rejected",
      },
    },
    "codexWaitingForOwner": {
      "code": "codex-waiting-for-owner",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "codexWorkspaceMismatch": {
      "code": "codex-workspace-mismatch",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-workspace-mismatch",
      },
    },
    "codexWritableRootsMismatch": {
      "code": "codex-writable-roots-mismatch",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "codex-writable-roots-mismatch",
      },
    },
    "computerSignedOut": {
      "code": "computer_signed_out",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "connectionFailed": {
      "code": "connection_failed",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "contextUnavailable": {
      "code": "context_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "controlOutcomeUnconfirmed": {
      "code": "control-outcome-unconfirmed",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "control-outcome-unconfirmed",
      },
    },
    "controlPreflightRejected": {
      "code": "control_preflight_rejected",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "controlUnavailable": {
      "code": "control_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "createPermissionUnconfirmed": {
      "code": "create-permission-unconfirmed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "create-permission-unconfirmed",
      },
    },
    "crossSiteRequest": {
      "code": "cross_site_request",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "csrfRejected": {
      "code": "csrf_rejected",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "decisionUnavailable": {
      "code": "decision_unavailable",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "defaultsUnavailable": {
      "code": "defaults_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "defaults_unavailable",
      },
    },
    "delegationPaused": {
      "code": "delegation-paused",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "delegation-paused",
      },
    },
    "deviceLimit": {
      "code": "device_limit",
      "retry": "unclassified",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "deadlineExceeded": {
      "code": "deadline-exceeded",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "devinAuthProbeFailed": {
      "code": "devin-auth-probe-failed",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "devin-auth-probe-failed",
      },
    },
    "devinCliUnavailable": {
      "code": "devin-cli-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "devin-cli-unavailable",
      },
    },
    "devinCliUpdateRequired": {
      "code": "devin-cli-update-required",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "devin-cli-update-required",
      },
    },
    "devinLoginRequired": {
      "code": "devin-login-required",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "devin-login-required",
      },
    },
    "devinRunFailed": {
      "code": "devin-run-failed",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "devin-run-failed",
      },
    },
    "devinRunStopped": {
      "code": "devin-run-stopped",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "devin-run-stopped",
      },
    },
    "devinSessionNotFound": {
      "code": "devin-session-not-found",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "devin-session-not-found",
      },
    },
    "devinSourceBusy": {
      "code": "devin-source-busy",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "devinSourceChanged": {
      "code": "devin-source-changed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "none",
      },
    },
    "devinSourceCorrupt": {
      "code": "devin-source-corrupt",
      "retry": "after-user-action",
      "ipc": {
        "kind": "none",
      },
    },
    "devinSourceDenied": {
      "code": "devin-source-denied",
      "retry": "after-user-action",
      "ipc": {
        "kind": "none",
      },
    },
    "devinSourceLimit": {
      "code": "devin-source-limit",
      "retry": "never",
      "ipc": {
        "kind": "none",
      },
    },
    "devinSourceRecord": {
      "code": "devin-source-record",
      "retry": "after-user-action",
      "ipc": {
        "kind": "none",
      },
    },
    "devinSourceUnavailable": {
      "code": "devin-source-unavailable",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "devinSourceUnsafe": {
      "code": "devin-source-unsafe",
      "retry": "after-user-action",
      "ipc": {
        "kind": "none",
      },
    },
    "devinSourceUnsupported": {
      "code": "devin-source-unsupported",
      "retry": "after-user-action",
      "ipc": {
        "kind": "none",
      },
    },
    "backendClosing": {
      "code": "backend-closing",
      "retry": "never",
      "ipc": {
        "kind": "none",
      },
    },
    "workerBusy": {
      "code": "worker-busy",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerQueuePaused": {
      "code": "worker-queue-paused",
      "retry": "after-user-action",
      "ipc": {
        "kind": "none",
      },
    },
    "workerRemoved": {
      "code": "worker-removed",
      "retry": "never",
      "ipc": {
        "kind": "none",
      },
    },
    "workerCommandUnsupported": {
      "code": "worker-command-unsupported",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerTaskRegistrationFailed": {
      "code": "worker-task-registration-failed",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerControlRecordFailed": {
      "code": "worker-control-record-failed",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerFailed": {
      "code": "worker-failed",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "devinWorkspaceUntrusted": {
      "code": "devin-workspace-untrusted",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "devin-workspace-untrusted",
      },
    },
    "devinWorkspaceTrustUnverified": {
      "code": "devin-workspace-trust-unverified",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "devin-workspace-trust-unverified",
      },
    },
    "dshAttachmentsUnavailable": {
      "code": "dsh-attachments-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-attachments-unavailable",
      },
    },
    "dshCommandAttachments": {
      "code": "dsh-command-attachments",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-command-attachments",
      },
    },
    "dshCommandFailed": {
      "code": "dsh-command-failed",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-command-failed",
      },
    },
    "dshCommandFullAccess": {
      "code": "dsh-command-full-access",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-command-full-access",
      },
    },
    "dshCommandUnavailable": {
      "code": "dsh-command-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-command-unavailable",
      },
    },
    "dshCommandWindowOnly": {
      "code": "dsh-command-window-only",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-command-window-only",
      },
    },
    "dshCreateAmbiguous": {
      "code": "dsh-create-ambiguous",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-create-ambiguous",
      },
    },
    "dshCreateModelNotApplied": {
      "code": "dsh-create-model-not-applied",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-create-model-not-applied",
      },
    },
    "dshCreateModelSelectionUnsupported": {
      "code": "dsh-create-model-selection-unsupported",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-create-model-selection-unsupported",
      },
    },
    "dshCreatePermissionNotApplied": {
      "code": "dsh-create-permission-not-applied",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-create-permission-not-applied",
      },
    },
    "dshCreatePermissionSelectionUnsupported": {
      "code": "dsh-create-permission-selection-unsupported",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-create-permission-selection-unsupported",
      },
    },
    "dshExited": {
      "code": "dsh-exited",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-exited",
      },
    },
    "dshLauncherUnavailable": {
      "code": "dsh-launcher-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-launcher-unavailable",
      },
    },
    "dshModelsUnavailable": {
      "code": "dsh-models-unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-models-unavailable",
      },
    },
    "dshNativeStatusUnknown": {
      "code": "dsh-native-status-unknown",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-native-status-unknown",
      },
    },
    "dshHistoryTimeout": {
      "code": "dsh-history-timeout",
      "retry": "after-backoff",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "dsh-history-timeout",
      },
    },
    "dshHistoryUnavailable": {
      "code": "dsh-history-unavailable",
      "retry": "after-backoff",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "dsh-history-unavailable",
      },
    },
    "dshRuntimeOffline": {
      "code": "dsh-runtime-offline",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-runtime-offline",
      },
    },
    "dshSessionAmbiguous": {
      "code": "dsh-session-ambiguous",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "dsh-session-ambiguous",
      },
    },
    "dshSessionControllerUnavailable": {
      "code": "dsh-session-controller-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "dsh-session-controller-unavailable",
      },
    },
    "dshSessionInUse": {
      "code": "dsh-session-in-use",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-session-in-use",
      },
    },
    "dshStartFailed": {
      "code": "dsh-start-failed",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-start-failed",
      },
    },
    "dshVersionUnsupported": {
      "code": "dsh-version-unsupported",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "dsh-version-unsupported",
      },
    },
    "duplicateRequest": {
      "code": "duplicate_request",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "emptySettings": {
      "code": "empty_settings",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "empty_settings",
      },
    },
    "followerOperationUnverified": {
      "code": "follower-operation-unverified",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "follower-operation-unverified",
      },
    },
    "goalActionUnavailable": {
      "code": "goal-action-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "goal-action-unavailable",
      },
    },
    "goalChanged": {
      "code": "goal-changed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "goal-changed",
      },
    },
    "goalRoundsExhausted": {
      "code": "goal-rounds-exhausted",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "goal-rounds-exhausted",
      },
    },
    "goalTokenBudgetUnavailable": {
      "code": "goal-token-budget-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "goal-token-budget-unavailable",
      },
    },
    "historyOwnerChanged": {
      "code": "history-owner-changed",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-owner-changed",
      },
    },
    "historyReadRouteRequired": {
      "code": "history_read_route_required",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "historyReadTimeout": {
      "code": "history_read_timeout",
      "retry": "after-backoff",
      "http": {
        "status": 408,
        "reasonFor": "history_request_cancelled",
      },
      "ipc": {
        "kind": "none",
      },
    },
    "historyReferenceRangeInvalid": {
      "code": "history-reference-range-invalid",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-reference-range-invalid",
      },
    },
    "historyReferencesNotSupported": {
      "code": "history_references_not_supported",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "historyReferencesTooLarge": {
      "code": "history-references-too-large",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-references-too-large",
      },
    },
    "historyRequestCancelled": {
      "code": "history_request_cancelled",
      "retry": "never",
      "http": {
        "status": 408,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "historySearchCacheUnavailable": {
      "code": "history-search-cache-unavailable",
      "retry": "unclassified",
      "http": {
        "status": 410,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-search-cache-unavailable",
      },
    },
    "historySearchCursorInvalid": {
      "code": "history-search-cursor-invalid",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-search-cursor-invalid",
      },
    },
    "historySearchCursorStale": {
      "code": "history-search-cursor-stale",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-search-cursor-stale",
      },
    },
    "historySearchDisabled": {
      "code": "history-search-disabled",
      "retry": "unclassified",
      "http": {
        "status": 410,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-search-disabled",
      },
    },
    "historySearchInputInvalid": {
      "code": "history-search-input-invalid",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-search-input-invalid",
      },
    },
    "historySourceChanged": {
      "code": "history-source-changed",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-source-changed",
      },
    },
    "historySourceOwnerChanged": {
      "code": "history-source-owner-changed",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-source-owner-changed",
      },
    },
    "historySourceStale": {
      "code": "history-source-stale",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-source-stale",
      },
    },
    "historyReadFailed": {
      "code": "history-read-failed",
      "retry": "after-backoff",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-read-failed",
      },
    },
    "historyReadMissing": {
      "code": "history-read-missing",
      "retry": "after-refresh",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-read-missing",
      },
    },
    "historySourceUnavailable": {
      "code": "history-source-unavailable",
      "retry": "unclassified",
      "http": {
        "status": 410,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-source-unavailable",
      },
    },
    "historyProjectionUnavailable": {
      "code": "history-projection-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "history-projection-unavailable",
      },
    },
    "imageChanged": {
      "code": "image_changed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-changed",
      },
    },
    "imageTooLarge": {
      "code": "image_too_large",
      "retry": "after-user-action",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-too-large",
      },
    },
    "imageUnavailable": {
      "code": "image_unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-unavailable",
      },
    },
    "imageUnsupported": {
      "code": "image_unsupported",
      "retry": "after-user-action",
      "http": {
        "status": 415,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-unsupported",
      },
    },
    "incompatibleProtocol": {
      "code": "incompatible_protocol",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32001,
      },
    },
    "interactionDecisionUnavailable": {
      "code": "interaction_decision_unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
        "additional": {
          "approvalPreflight": {
            "status": 409,
            "reasonFor": "approval_unavailable",
          },
        },
      },
      "ipc": {
        "kind": "none",
      },
    },
    "interactionExpired": {
      "code": "interaction_expired",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "interactionHandledElsewhere": {
      "code": "interaction-handled-elsewhere",
      "retry": "after-refresh",
      "http": {
        "status": 409,
        "reasonFor": "interaction_expired",
      },
      "ipc": {
        "kind": "none",
      },
    },
    "hostQueuePending": {
      "code": "host-queue-pending",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "host-queue-pending",
      },
    },
    "interactionNoLongerPending": {
      "code": "interaction-no-longer-pending",
      "retry": "after-refresh",
      "http": {
        "status": 409,
        "reasonFor": "interaction_expired",
        "additional": {
          "approvalPreflight": {
            "status": 409,
            "reasonFor": "approval_unavailable",
          },
          "questionPreflight": {
            "status": 409,
            "reasonFor": "question_unavailable",
          },
        },
      },
      "ipc": {
        "kind": "none",
      },
    },
    "interactionNotActionable": {
      "code": "interaction-not-actionable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
        "reasonFor": "interaction_expired",
        "additional": {
          "approvalPreflight": {
            "status": 409,
            "reasonFor": "approval_unavailable",
          },
          "questionPreflight": {
            "status": 409,
            "reasonFor": "question_unavailable",
          },
        },
      },
      "ipc": {
        "kind": "none",
      },
    },
    "interactionStateChanged": {
      "code": "interaction-state-changed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
        "reasonFor": "interaction_expired",
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAccountLogin": {
      "code": "invalid_account_login",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAccountProof": {
      "code": "invalid_account_proof",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAgent": {
      "code": "invalid_agent",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAnswers": {
      "code": "invalid_answers",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidApprovalAuditCursor": {
      "code": "invalid_approval_audit_cursor",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "invalid_approval_audit_cursor",
      },
    },
    "invalidApprovalAuditQuery": {
      "code": "invalid_approval_audit_query",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "invalid_approval_audit_cursor",
      },
    },
    "invalidApprovalRuleRequest": {
      "code": "invalid_approval_rule_request",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAttachmentImage": {
      "code": "invalid_attachment_image",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAttachmentName": {
      "code": "invalid_attachment_name",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAttachmentRequest": {
      "code": "invalid_attachment_request",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAttachmentResponse": {
      "code": "invalid_attachment_response",
      "retry": "after-refresh",
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAttachments": {
      "code": "invalid_attachments",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidAttachmentType": {
      "code": "invalid_attachment_type",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidCursor": {
      "code": "invalid_cursor",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "TRANSCRIPT_CURSOR_INVALID",
      },
    },
    "invalidDecision": {
      "code": "invalid_decision",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidDiffKind": {
      "code": "invalid_diff_kind",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidDirectoryId": {
      "code": "invalid_directory_id",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidEffort": {
      "code": "invalid_effort",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "invalidGoalIntent": {
      "code": "invalid_goal_intent",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidHistoryConfiguration": {
      "code": "invalid_history_configuration",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidHistoryLocation": {
      "code": "invalid_history_location",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidHistoryQuery": {
      "code": "invalid_history_query",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidHistoryReference": {
      "code": "invalid_history_reference",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidHistoryReferences": {
      "code": "invalid_history_references",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidHistoryRequest": {
      "code": "invalid_history_request",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidHistoryResolution": {
      "code": "invalid_history_resolution",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidHost": {
      "code": "invalid_host",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidImageId": {
      "code": "invalid_image_id",
      "retry": "after-refresh",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-invalid",
      },
    },
    "invalidImageRequest": {
      "code": "invalid_image_request",
      "retry": "after-user-action",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidImageResponse": {
      "code": "invalid_image_response",
      "retry": "after-refresh",
      "http": {
        "status": 502,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidInput": {
      "code": "invalid_input",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "invalid-request",
        "additional": {
          "providerValidation": {
            "kind": "result",
            "field": "error",
            "reason": "invalid_input",
            "status": 400,
          },
        },
      },
    },
    "invalidJson": {
      "code": "invalid_json",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidLanAddress": {
      "code": "invalid_lan_address",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "invalidLeadDelegation": {
      "code": "invalid-lead-delegation",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "invalid-lead-delegation",
      },
    },
    "invalidLeadRequest": {
      "code": "invalid-lead-request",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "invalid-lead-request",
      },
    },
    "invalidLeadTurnLimit": {
      "code": "invalid-lead-turn-limit",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "invalid-lead-turn-limit",
      },
    },
    "invalidLeadWorkspaces": {
      "code": "invalid-lead-workspaces",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "invalid-lead-workspaces",
      },
    },
    "invalidLimit": {
      "code": "invalid_limit",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidNotificationPolicy": {
      "code": "invalid_notification_policy",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidNotificationQuery": {
      "code": "invalid_notification_query",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidObjective": {
      "code": "invalid_objective",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidOperation": {
      "code": "invalid_operation",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidOrigin": {
      "code": "invalid_origin",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidPairingCode": {
      "code": "invalid_pairing_code",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidPath": {
      "code": "invalid_path",
      "retry": "unclassified",
      "http": {
        "status": 400,
        "overrides": {
          "invalidRemoteRequestTarget": 403,
        },
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidPolicy": {
      "code": "invalid-policy",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "invalid-policy",
      },
    },
    "invalidPreflight": {
      "code": "invalid_preflight",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidPushSubscription": {
      "code": "invalid_push_subscription",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidQueueOrder": {
      "code": "invalid_queue_order",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidReadStateRequest": {
      "code": "invalid_read_state_request",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidRequest": {
      "code": "invalid_request",
      "retry": "unclassified",
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "invalid_request",
      },
    },
    "invalidRequestDetail": {
      "code": "invalid-request",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "invalid-request",
      },
    },
    "invalidRequestId": {
      "code": "invalid_request_id",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidResourceIds": {
      "code": "invalid_resource_ids",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidRestoreDefaults": {
      "code": "invalid_restore_defaults",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "invalid_restore_defaults",
      },
    },
    "invalidRevision": {
      "code": "invalid_revision",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidSavedConfiguration": {
      "code": "invalid_saved_configuration",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "invalidSessionPinRequest": {
      "code": "invalid_session_pin_request",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidSubagentId": {
      "code": "invalid_subagent_id",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidText": {
      "code": "invalid_text",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "invalidTokenBudget": {
      "code": "invalid_token_budget",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "jsonRequired": {
      "code": "json_required",
      "retry": "unclassified",
      "http": {
        "status": 415,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "lanAddressUnavailable": {
      "code": "lan_address_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "leadClaudeTerminalDisconnected": {
      "code": "lead-claude-terminal-disconnected",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "lead-claude-terminal-disconnected",
      },
    },
    "leadExists": {
      "code": "lead-exists",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "lead-exists",
      },
    },
    "leadNotControllable": {
      "code": "lead-not-controllable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "lead-not-controllable",
      },
    },
    "leadRequiresManagedClaude": {
      "code": "lead-requires-managed-claude",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "lead-requires-managed-claude",
      },
    },
    "leadToolsUnavailable": {
      "code": "lead-tools-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "lead-tools-unavailable",
      },
    },
    "leadTransferred": {
      "code": "lead-transferred",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "lead-transferred",
      },
    },
    "leadUnavailable": {
      "code": "lead-unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "lead-unavailable",
      },
    },
    "livePreviewCrossSite": {
      "code": "live_preview_cross_site",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewDenied": {
      "code": "live_preview_denied",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewExpired": {
      "code": "live_preview_expired",
      "retry": "unclassified",
      "http": {
        "status": 410,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewInvalidHost": {
      "code": "live_preview_invalid_host",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewMethodNotAllowed": {
      "code": "live_preview_method_not_allowed",
      "retry": "unclassified",
      "http": {
        "status": 405,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewNotFound": {
      "code": "live_preview_not_found",
      "retry": "unclassified",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewPortBlocked": {
      "code": "live_preview_port_blocked",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewPortReserved": {
      "code": "live_preview_port_reserved",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewRequestLimit": {
      "code": "live_preview_request_limit",
      "retry": "unclassified",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewTicketLimit": {
      "code": "live_preview_ticket_limit",
      "retry": "unclassified",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewUnreachable": {
      "code": "live_preview_unreachable",
      "retry": "unclassified",
      "http": {
        "status": 409,
        "overrides": {
          "previewProxyUnavailable": 502,
        },
      },
      "ipc": {
        "kind": "none",
      },
    },
    "livePreviewWorkerRequired": {
      "code": "live_preview_worker_required",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "liveSessionLimit": {
      "code": "live-session-limit",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "managedSessionLimit": {
      "code": "managed-session-limit",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "methodNotAllowed": {
      "code": "method_not_allowed",
      "retry": "unclassified",
      "http": {
        "status": 405,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "missingPrompt": {
      "code": "missing_prompt",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "modelImagesUnsupported": {
      "code": "model-images-unsupported",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "model-images-unsupported",
      },
    },
    "nativeEffortUnconfirmed": {
      "code": "native-effort-unconfirmed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-effort-unconfirmed",
      },
    },
    "nativeModelUnconfirmed": {
      "code": "native-model-unconfirmed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-model-unconfirmed",
      },
    },
    "nativePolicyApprovalPolicyMismatch": {
      "code": "native-policy-approval-policy-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-approval-policy-mismatch",
      },
    },
    "nativePolicyApprovalsReviewerMismatch": {
      "code": "native-policy-approvals-reviewer-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-approvals-reviewer-mismatch",
      },
    },
    "nativePolicyCwdMismatch": {
      "code": "native-policy-cwd-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-cwd-mismatch",
      },
    },
    "nativePolicyFullAccessRequired": {
      "code": "native-policy-full-access-required",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-full-access-required",
      },
    },
    "nativePolicySandboxNetworkMismatch": {
      "code": "native-policy-sandbox-network-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-sandbox-network-mismatch",
      },
    },
    "nativePolicySandboxReadAccessMismatch": {
      "code": "native-policy-sandbox-read-access-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-sandbox-read-access-mismatch",
      },
    },
    "nativePolicySandboxSlashTmpMismatch": {
      "code": "native-policy-sandbox-slash-tmp-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-sandbox-slash-tmp-mismatch",
      },
    },
    "nativePolicySandboxTmpdirMismatch": {
      "code": "native-policy-sandbox-tmpdir-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-sandbox-tmpdir-mismatch",
      },
    },
    "nativePolicySandboxTypeMismatch": {
      "code": "native-policy-sandbox-type-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-sandbox-type-mismatch",
      },
    },
    "nativePolicySandboxWritableRootsMismatch": {
      "code": "native-policy-sandbox-writable-roots-mismatch",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-sandbox-writable-roots-mismatch",
      },
    },
    "nativePolicyUnconfirmed": {
      "code": "native-policy-unconfirmed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "native-policy-unconfirmed",
      },
    },
    "notFound": {
      "code": "not_found",
      "retry": "unclassified",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "notificationPolicyUnavailable": {
      "code": "notification_policy_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "operationBusy": {
      "code": "operation_busy",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "operation_busy",
      },
    },
    "operationUnavailable": {
      "code": "operation_unavailable",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "orchestrationUnavailable": {
      "code": "orchestration-unavailable",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "orchestration-unavailable",
      },
    },
    "outcomeGracePeriod": {
      "code": "outcome_grace_period",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "outcomeUnknown": {
      "code": "outcome_unknown",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
        "overrides": {
          "runtimeResponseUnconfirmed": 502,
          "runtimeResponseTimedOut": 504,
        },
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "outcome_unknown",
      },
    },
    "ownerOpenedElsewhere": {
      "code": "owner-opened-elsewhere",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "owner-opened-elsewhere",
      },
    },
    "ownerRequired": {
      "code": "owner_required",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "pauseOriginalGoalBeforeHandoff": {
      "code": "pause-original-goal-before-handoff",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "pause-original-goal-before-handoff",
      },
    },
    "peerPairingAttemptsExhausted": {
      "code": "REMOTE_PAIRING_ATTEMPTS_EXHAUSTED",
      "retry": "after-user-action",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "REMOTE_PAIRING_ATTEMPTS_EXHAUSTED",
      },
    },
    "peerPairingMismatch": {
      "code": "REMOTE_PAIRING_MISMATCH",
      "retry": "after-user-action",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "REMOTE_PAIRING_MISMATCH",
      },
    },
    "peerPairingTimedOut": {
      "code": "REMOTE_PAIRING_TIMED_OUT",
      "retry": "after-user-action",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "REMOTE_PAIRING_TIMED_OUT",
      },
    },
    "peerPairingUpdateRequired": {
      "code": "REMOTE_PAIRING_UPDATE_REQUIRED",
      "retry": "after-user-action",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "REMOTE_PAIRING_UPDATE_REQUIRED",
      },
    },
    "peerPairingWrongCode": {
      "code": "REMOTE_PAIRING_WRONG_CODE",
      "retry": "after-user-action",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "REMOTE_PAIRING_WRONG_CODE",
      },
    },
    "pendingLimit": {
      "code": "pending_limit",
      "retry": "unclassified",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "pendingStorageUnavailable": {
      "code": "pending_storage_unavailable",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "permissionDenied": {
      "code": "permission_denied",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "permission_denied",
      },
    },
    "platformUnsupported": {
      "code": "platform-unsupported",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "platform-unsupported",
      },
    },
    "portInUse": {
      "code": "port_in_use",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "previewFailed": {
      "code": "preview_failed",
      "retry": "unclassified",
      "http": {
        "status": 500,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "previewUnavailable": {
      "code": "preview_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "projectAgentFailed": {
      "code": "project_agent_failed",
      "retry": "unclassified",
      "http": {
        "status": 500,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "promptTooLarge": {
      "code": "prompt_too_large",
      "retry": "unclassified",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "providerControlNotAllowed": {
      "code": "provider_control_not_allowed",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "pushActionUnavailable": {
      "code": "push_action_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "pushUnavailable": {
      "code": "push_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "questionUnavailable": {
      "code": "question_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "queueAttachmentsEditUnsupported": {
      "code": "queue_attachments_edit_unsupported",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "queueItemUnavailable": {
      "code": "queue_item_unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "queueItemUnavailableDetail": {
      "code": "queue-item-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
        "overrides": {
          "receiptReplay": 409,
        },
        "additional": {
          "receiptReplay": {
            "status": 409,
            "reasonFor": "control_preflight_rejected",
          },
        },
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "queue-item-unavailable",
      },
    },
    "queueLimit": {
      "code": "queue-limit",
      "retry": "after-backoff",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
        "overrides": {
          "receiptReplay": 409,
        },
        "additional": {
          "receiptReplay": {
            "status": 409,
            "reasonFor": "control_preflight_rejected",
          },
        },
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "queue-limit",
      },
    },
    "queueRequiresRunningTurn": {
      "code": "queue_requires_running_turn",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "queueTooLarge": {
      "code": "queue_too_large",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "queueFull": {
      "code": "queue-full",
      "retry": "after-backoff",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "queue-full",
      },
    },
    "quitWorkCandidateUnavailable": {
      "code": "quit-work-candidate-unavailable",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "quit-work-candidate-unavailable",
      },
    },
    "quitWorkEvidenceChanged": {
      "code": "quit-work-evidence-changed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "quit-work-evidence-changed",
      },
    },
    "quitWorkJournalUnavailable": {
      "code": "quit-work-journal-unavailable",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "quit-work-journal-unavailable",
        "additional": {
          "resultBookkeeping": {
            "kind": "result",
            "field": "bookkeepingReason",
            "reason": "quit-work-journal-unavailable",
          },
          "listRpc": {
            "kind": "rpc",
            "rpcCode": -32000,
            "detail": "quit-work-journal-unavailable",
          },
        },
      },
    },
    "quitWorkListUnavailable": {
      "code": "quit-work-list-unavailable",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "quitWorkManualRequired": {
      "code": "quit-work-manual-required",
      "retry": "after-user-action",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "quit-work-manual-required",
      },
    },
    "quitWorkPlanUnavailable": {
      "code": "quit-work-plan-unavailable",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "quit-work-plan-unavailable",
      },
    },
    "quitWorkQueueRestoreFailed": {
      "code": "quit-work-queue-restore-failed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "queueRestoreReason",
        "reason": "quit-work-queue-restore-failed",
      },
    },
    "quitWorkQueueUnconfirmed": {
      "code": "quit-work-queue-unconfirmed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "quit-work-queue-unconfirmed",
      },
    },
    "rateLimited": {
      "code": "rate_limited",
      "retry": "after-backoff",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "readStateConflict": {
      "code": "read_state_conflict",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "read-state-conflict",
      },
    },
    "readStateConflictDetail": {
      "code": "read-state-conflict",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "read-state-conflict",
      },
    },
    "readStateUnavailable": {
      "code": "read_state_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "read-state-unavailable",
      },
    },
    "readStateUnavailableDetail": {
      "code": "read-state-unavailable",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "read-state-unavailable",
      },
    },
    "readStateUnsupported": {
      "code": "read_state_unsupported",
      "retry": "unclassified",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "read-state-unsupported",
      },
    },
    "readStateUnsupportedDetail": {
      "code": "read-state-unsupported",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "read-state-unsupported",
      },
    },
    "receiptUnavailable": {
      "code": "receipt_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 503,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "relayUnavailable": {
      "code": "relay_unavailable",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "requestNotAuthorized": {
      "code": "request_not_authorized",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "remoteEnableUnavailable": {
      "code": "remote_enable_unavailable",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "remoteEnvironmentNotSupported": {
      "code": "remote-environment-not-supported",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "remote-environment-not-supported",
      },
    },
    "requestConflict": {
      "code": "request_conflict",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "requestFailed": {
      "code": "request_failed",
      "retry": "unclassified",
      "http": {
        "status": 500,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
      },
    },
    "runtimeReadTimeout": {
      "code": "runtime_read_timeout",
      "retry": "after-backoff",
      "http": {
        "status": 504,
        "reasonFor": "outcome_unknown",
      },
      "ipc": {
        "kind": "none",
      },
    },
    "runtimeUnavailable": {
      "code": "runtime_unavailable",
      "retry": "after-backoff",
      "http": {
        "status": 500,
        "overrides": {
          "accessRuntimeStarting": 503,
        },
      },
      "ipc": {
        "kind": "none",
      },
    },
    "requestIdConflict": {
      "code": "request_id_conflict",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "resourcesNotSupported": {
      "code": "resources_not_supported",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "resourceUnavailable": {
      "code": "resource_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "responseTooLarge": {
      "code": "response_too_large",
      "retry": "unclassified",
      "http": {
        "status": 413,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "rpcApplicationFailure": {
      "code": "rpc_application_failure",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
      },
    },
    "rpcIncompatibleProtocol": {
      "code": "rpc_incompatible_protocol",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32001,
      },
    },
    "rpcInvalidParams": {
      "code": "rpc_invalid_params",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32602,
      },
    },
    "rpcInvalidRequest": {
      "code": "rpc_invalid_request",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32600,
      },
    },
    "rpcMethodNotFound": {
      "code": "rpc_method_not_found",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32601,
      },
    },
    "sessionBusy": {
      "code": "session-busy",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-busy",
      },
    },
    "sessionCompacting": {
      "code": "session-compacting",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-compacting",
      },
    },
    "sessionControlNotAllowed": {
      "code": "session_control_not_allowed",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "sessionImageChanged": {
      "code": "session-image-changed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-changed",
      },
    },
    "sessionImageInvalid": {
      "code": "session-image-invalid",
      "retry": "after-refresh",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-invalid",
      },
    },
    "sessionImageTooLarge": {
      "code": "session-image-too-large",
      "retry": "after-user-action",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-too-large",
      },
    },
    "sessionImageUnavailable": {
      "code": "session-image-unavailable",
      "retry": "after-refresh",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-unavailable",
      },
    },
    "sessionImageUnsupported": {
      "code": "session-image-unsupported",
      "retry": "after-user-action",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-image-unsupported",
      },
    },
    "sessionMediaChanged": {
      "code": "session-media-changed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-media-changed",
      },
    },
    "sessionMediaInvalid": {
      "code": "session-media-invalid",
      "retry": "after-refresh",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-media-invalid",
      },
    },
    "sessionMediaRangeInvalid": {
      "code": "session-media-range-invalid",
      "retry": "never",
      "http": {
        "status": 416,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-media-range-invalid",
      },
    },
    "sessionMediaUnavailable": {
      "code": "session-media-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-media-unavailable",
      },
    },
    "sessionMediaUnsupported": {
      "code": "session-media-unsupported",
      "retry": "after-user-action",
      "http": {
        "status": 415,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-media-unsupported",
      },
    },
    "sessionIndexStale": {
      "code": "session_index_stale",
      "retry": "unclassified",
      "ipc": {
        "kind": "none",
      },
    },
    "sessionIndexStaleDetail": {
      "code": "session-index-stale",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "sessionIsAProjectAgent": {
      "code": "session-is-a-project-agent",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-is-a-project-agent",
      },
    },
    "sessionIsAWorker": {
      "code": "session-is-a-worker",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-is-a-worker",
      },
    },
    "sessionManagedByAnotherRuntime": {
      "code": "session-managed-by-another-runtime",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-managed-by-another-runtime",
      },
    },
    "sessionNotFound": {
      "code": "session_not_found",
      "retry": "unclassified",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "sessionOpenElsewhere": {
      "code": "session-open-elsewhere",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-open-elsewhere",
      },
    },
    "sessionPinBusy": {
      "code": "session_pin_busy",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "sessionPinUnavailable": {
      "code": "session_pin_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "sessionReleased": {
      "code": "session-released",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-released",
      },
    },
    "sessionRetiring": {
      "code": "session-retiring",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "session-retiring",
      },
    },
    "sessionUnknown": {
      "code": "session_unknown",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "sessionUnavailable": {
      "code": "session-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "sessionWorkspaceMismatch": {
      "code": "session_workspace_mismatch",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "sessionWorkspaceUnavailable": {
      "code": "session-workspace-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "session-workspace-unavailable",
      },
    },
    "settingUnavailable": {
      "code": "setting_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "setting_unavailable",
      },
    },
    "staleBoot": {
      "code": "stale_boot",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "staleClaudeRevision": {
      "code": "stale-Claude-revision",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "stale-Claude-revision",
      },
    },
    "sourcePartial": {
      "code": "source-partial",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "sourceUnavailable": {
      "code": "source-unavailable",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "staleCursor": {
      "code": "stale_cursor",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "TRANSCRIPT_CURSOR_STALE",
      },
    },
    "sendAdmissionUnsettled": {
      "code": "send-admission-unsettled",
      "retry": "after-refresh",
      "http": {
        "status": 409,
        "reasonFor": "stale_state",
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "send-admission-unsettled",
      },
    },
    "sendAdmissionRevisionUnavailable": {
      "code": "send-admission-revision-unavailable",
      "retry": "never",
      "http": {
        "status": 409,
        "reasonFor": "stale_state",
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "send-admission-revision-unavailable",
      },
    },
    "turnInterleaved": {
      "code": "turn-interleaved",
      "retry": "never",
      "http": {
        "status": 409,
        "reasonFor": "stale_state",
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "turn-interleaved",
      },
    },
    "settingsChanged": {
      "code": "settings-changed",
      "retry": "never",
      "http": {
        "status": 409,
        "reasonFor": "stale_state",
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "settings-changed",
      },
    },
    "bindingChanged": {
      "code": "binding-changed",
      "retry": "never",
      "http": {
        "status": 409,
        "reasonFor": "stale_state",
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "binding-changed",
      },
    },
    "runtimeRestarted": {
      "code": "runtime-restarted",
      "retry": "never",
      "http": {
        "status": 409,
        "reasonFor": "stale_state",
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "runtime-restarted",
      },
    },
    "staleState": {
      "code": "stale_state",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "stale_state",
      },
    },
    "staleQueueOrder": {
      "code": "stale-queue-order",
      "retry": "after-refresh",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
        "overrides": {
          "receiptReplay": 409,
        },
        "additional": {
          "receiptReplay": {
            "status": 409,
            "reasonFor": "control_preflight_rejected",
          },
        },
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "stale-queue-order",
      },
    },
    "stateUnavailable": {
      "code": "state_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "streamBackpressure": {
      "code": "stream_backpressure",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "streamCursorTooLarge": {
      "code": "stream_cursor_too_large",
      "retry": "after-refresh",
      "ipc": {
        "kind": "none",
      },
    },
    "streamInvalidResponse": {
      "code": "stream_invalid_response",
      "retry": "after-refresh",
      "ipc": {
        "kind": "none",
      },
    },
    "streamLimit": {
      "code": "stream_limit",
      "retry": "after-backoff",
      "http": {
        "status": 429,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "streamTooLarge": {
      "code": "stream_too_large",
      "retry": "after-refresh",
      "ipc": {
        "kind": "none",
      },
    },
    "streamUnavailable": {
      "code": "stream_unavailable",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "subagentUnavailable": {
      "code": "subagent_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 404,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "subagent-unavailable",
      },
    },
    "subagentUnavailableDetail": {
      "code": "subagent-unavailable",
      "retry": "unclassified",
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "subagent-unavailable",
      },
    },
    "tooManyInputItems": {
      "code": "too_many_input_items",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "transcriptCursorInvalid": {
      "code": "TRANSCRIPT_CURSOR_INVALID",
      "retry": "never",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "TRANSCRIPT_CURSOR_INVALID",
      },
    },
    "transcriptCursorStale": {
      "code": "TRANSCRIPT_CURSOR_STALE",
      "retry": "after-refresh",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "TRANSCRIPT_CURSOR_STALE",
      },
    },
    "transcriptScanStateLimit": {
      "code": "TRANSCRIPT_SCAN_STATE_LIMIT",
      "retry": "never",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "TRANSCRIPT_SCAN_STATE_LIMIT",
      },
    },
    "transcriptUnreadable": {
      "code": "TRANSCRIPT_UNREADABLE",
      "retry": "after-backoff",
      "http": {
        "status": 500,
        "reasonFor": "request_failed",
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "TRANSCRIPT_UNREADABLE",
      },
    },
    "turnUnavailable": {
      "code": "turn_unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "stopUnavailable": {
      "code": "stop-unavailable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
        "reasonFor": "turn_unavailable",
      },
      "ipc": {
        "kind": "none",
      },
    },
    "turnChanged": {
      "code": "turn-changed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
        "reasonFor": "turn_unavailable",
      },
      "ipc": {
        "kind": "none",
      },
    },
    "turnEnded": {
      "code": "turn-ended",
      "retry": "never",
      "http": {
        "status": 409,
        "reasonFor": "turn_unavailable",
      },
      "ipc": {
        "kind": "none",
      },
    },
    "unpaired": {
      "code": "unpaired",
      "retry": "unclassified",
      "http": {
        "status": 401,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "userTodoChanged": {
      "code": "todo-changed",
      "retry": "never",
      "http": {
        "status": 409,
        "body": "UserTodoMutationResult",
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "todo-changed",
      },
    },
    "userTodoAlreadyResolved": {
      "code": "todo-already-resolved",
      "retry": "never",
      "http": {
        "status": 409,
        "body": "UserTodoMutationResult",
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "todo-already-resolved",
      },
    },
    "userTodoLimitReached": {
      "code": "todo-limit-reached",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "todo-limit-reached",
      },
    },
    "unsupportedCodexCliVersion": {
      "code": "unsupported-codex-cli-version",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "unsupported-codex-cli-version",
      },
    },
    "unsupportedEffort": {
      "code": "unsupported_effort",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "unsupported_effort",
      },
    },
    "unsupportedEffortDetail": {
      "code": "unsupported-effort",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "unsupported-effort",
      },
    },
    "unsupportedHost": {
      "code": "unsupported_host",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "unsupportedMode": {
      "code": "unsupported_mode",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "unsupported_mode",
      },
    },
    "unsupportedModel": {
      "code": "unsupported_model",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "unsupported_model",
      },
    },
    "unsupportedModelDetail": {
      "code": "unsupported-model",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "unsupported-model",
      },
    },
    "unsupportedPermissionMode": {
      "code": "unsupported_permission_mode",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "unsupported_permission_mode",
      },
    },
    "unsupportedPolicy": {
      "code": "unsupported_policy",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "unsupported_policy",
      },
    },
    "unsupportedProviderResources": {
      "code": "unsupported_provider_resources",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "unsupportedServiceTier": {
      "code": "unsupported_service_tier",
      "retry": "unclassified",
      "http": {
        "status": 400,
      },
      "ipc": {
        "kind": "result",
        "field": "error",
        "reason": "unsupported_service_tier",
      },
    },
    "unsupportedServiceTierDetail": {
      "code": "unsupported-service-tier",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "unsupported-service-tier",
      },
    },
    "unverifiedInstallation": {
      "code": "unverified-installation",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "unverified-installation",
      },
    },
    "uploadFailed": {
      "code": "upload_failed",
      "retry": "after-refresh",
      "ipc": {
        "kind": "none",
      },
    },
    "webBusy": {
      "code": "web-busy",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "web-busy",
      },
    },
    "webServerError": {
      "code": "web_server_error",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "webStartFailed": {
      "code": "web_start_failed",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "webStateSaveFailed": {
      "code": "web_state_save_failed",
      "retry": "unclassified",
      "ipc": {
        "kind": "transport",
      },
    },
    "missingApproval": {
      "code": "missing-approval",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "missingQuestion": {
      "code": "missing-question",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "missingText": {
      "code": "missing-text",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "notAProjectAgent": {
      "code": "not-a-project-agent",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "questionNotDelegated": {
      "code": "question-not-delegated",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "questionNotWaiting": {
      "code": "question-not-waiting",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "reportLeadUsageLimited": {
      "code": "report-lead-usage-limited",
      "retry": "after-backoff",
      "ipc": {
        "kind": "none",
      },
    },
    "reportQueueFull": {
      "code": "report-queue-full",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "reportQueueUpdateRefused": {
      "code": "report-queue-update-refused",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "reportReceiptMismatch": {
      "code": "report-receipt-mismatch",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "reportStorageUnavailable": {
      "code": "report-storage-unavailable",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "reportTargetUnavailable": {
      "code": "report-target-unavailable",
      "retry": "after-refresh",
      "ipc": {
        "kind": "none",
      },
    },
    "reportTooLong": {
      "code": "report-too-long",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "steerUnsupported": {
      "code": "steer-unsupported",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "toolNotOffered": {
      "code": "tool-not-offered",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "unknownWorkerTool": {
      "code": "unknown-tool",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerActionFailed": {
      "code": "worker-action-failed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerAgentUnsupported": {
      "code": "worker-agent-unsupported",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-agent-unsupported",
      },
    },
    "workerAssignmentChanged": {
      "code": "worker-assignment-changed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-assignment-changed",
      },
    },
    "workerLimitReached": {
      "code": "worker-limit-reached",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-limit-reached",
      },
    },
    "workerNotAssigned": {
      "code": "worker-not-assigned",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-not-assigned",
      },
    },
    "workerNotControllable": {
      "code": "worker-not-controllable",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-not-controllable",
      },
    },
    "workerHistoryReadFailed": {
      "code": "worker-history-read-failed",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerNotRunning": {
      "code": "worker-not-running",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "worker-not-running",
      },
    },
    "workerOutsideProject": {
      "code": "worker-outside-project",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-outside-project",
      },
    },
    "workerProbeFailed": {
      "code": "worker-probe-failed",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-probe-failed",
      },
    },
    "workerTerminalDisconnected": {
      "code": "worker-terminal-disconnected",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-terminal-disconnected",
      },
    },
    "workerRestartFailed": {
      "code": "worker-restart-failed",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerRestartInProgress": {
      "code": "worker-restart-in-progress",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerRestartNativeInputPending": {
      "code": "worker-restart-native-input-pending",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerRestartNotReady": {
      "code": "worker-restart-not-ready",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerRestartOutcomeUnknown": {
      "code": "worker-restart-outcome-unknown",
      "retry": "reconcile-only",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerRestartRateLimit": {
      "code": "worker-restart-rate-limit",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerRestartUnsupported": {
      "code": "worker-restart-unsupported",
      "retry": "never",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerRestartUserOnly": {
      "code": "worker-restart-user-only",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerRunning": {
      "code": "worker-running",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerSettingsUnavailable": {
      "code": "worker-settings-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerStaleOrDisabledControl": {
      "code": "stale-or-disabled-control",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerStateUnavailable": {
      "code": "worker-state-unavailable",
      "retry": "after-refresh",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidAnswers": {
      "code": "invalid-answers",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidApproval": {
      "code": "invalid-approval",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidDecision": {
      "code": "invalid-decision",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidInput": {
      "code": "invalid-input",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidMode": {
      "code": "invalid-mode",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidQuestion": {
      "code": "invalid-question",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidText": {
      "code": "invalid-text",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidTitle": {
      "code": "invalid-title",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerToolInvalidWorker": {
      "code": "invalid-worker",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workerUnavailable": {
      "code": "worker-unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "worker-unavailable",
        "additional": {
          "actionRefusal": {
            "kind": "result",
            "field": "reason",
            "reason": "worker-unavailable",
          },
        },
      },
    },
    "workerUsageLimited": {
      "code": "worker-usage-limited",
      "retry": "after-backoff",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workspaceNotAllowed": {
      "code": "workspace-not-allowed",
      "retry": "after-user-action",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "none",
      },
    },
    "workspaceNotAuthorized": {
      "code": "workspace_not_authorized",
      "retry": "unclassified",
      "http": {
        "status": 403,
      },
      "ipc": {
        "kind": "rpc",
        "rpcCode": -32000,
        "detail": "workspace_not_authorized",
      },
    },
    "workspaceUnavailable": {
      "code": "workspace-unavailable",
      "retry": "unclassified",
      "http": {
        "status": 409,
      },
      "ipc": {
        "kind": "result",
        "field": "reason",
        "reason": "workspace-unavailable",
      },
    },
  };
}

final class SendScope {
  const SendScope({
    required this.workspaceId,
    required this.runtimeBootId,
    required this.bindingId,
  });

  final String workspaceId;
  final String runtimeBootId;
  final String bindingId;

  static SendScope? tryParse(Object? value) {
    if (value is! Map || value.length != 3) return null;
    bool fits(String identifier, int minLength, int maxLength) {
      if (identifier.length > maxLength * 2) return false;
      final length = identifier.runes.length;
      return length >= minLength && length <= maxLength;
    }

    final workspaceId = value['workspaceId'];
    if (workspaceId is! String || !fits(workspaceId, 1, 256)) return null;
    final runtimeBootId = value['runtimeBootId'];
    if (runtimeBootId is! String || !fits(runtimeBootId, 1, 256)) return null;
    final bindingId = value['bindingId'];
    if (bindingId is! String || !fits(bindingId, 1, 256)) return null;
    return SendScope(
      workspaceId: workspaceId,
      runtimeBootId: runtimeBootId,
      bindingId: bindingId,
    );
  }

  Map<String, String> toJson() => {
    'workspaceId': workspaceId,
    'runtimeBootId': runtimeBootId,
    'bindingId': bindingId,
  };
}

enum SessionExecutionOwner {
  agentkib("agentkib"),
  terminal("terminal"),
  external("external"),
  none("none"),
  unknown("unknown");

  const SessionExecutionOwner(this.value);

  final String value;

  static SessionExecutionOwner fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid SessionExecutionOwner", value);
  }
}

enum SessionExecutionEvidence {
  live("live"),
  inferred("inferred"),
  unknown("unknown");

  const SessionExecutionEvidence(this.value);

  final String value;

  static SessionExecutionEvidence fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid SessionExecutionEvidence", value);
  }
}

final class SessionStateExecution {
  const SessionStateExecution({
    required this.owner,
    required this.evidence,
  });

  final SessionExecutionOwner owner;
  final SessionExecutionEvidence evidence;

  factory SessionStateExecution.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["owner", "evidence"]);
    return SessionStateExecution(
      owner: SessionExecutionOwner.fromJson(fields["owner"]),
      evidence: SessionExecutionEvidence.fromJson(fields["evidence"]),
    );
  }
}

enum SessionTurnPhase {
  unknown("unknown"),
  idle("idle"),
  starting("starting"),
  running("running"),
  awaitingApproval("awaiting-approval"),
  awaitingAnswer("awaiting-answer"),
  outcomeUnknown("outcome-unknown");

  const SessionTurnPhase(this.value);

  final String value;

  static SessionTurnPhase fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid SessionTurnPhase", value);
  }
}

final class SessionStateTurn {
  const SessionStateTurn({
    required this.phase,
    required this.turnId,
    required this.cause,
  });

  final SessionTurnPhase phase;
  final String? turnId;
  final String? cause;

  factory SessionStateTurn.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["phase", "turnId", "cause"]);
    return SessionStateTurn(
      phase: SessionTurnPhase.fromJson(fields["phase"]),
      turnId: fields["turnId"] as String?,
      cause: fields["cause"] == null ? null : _sessionStateString(fields["cause"], const ["runner-lost", "protocol-stop", "writer-unconfirmed", "input-unconfirmed", "terminal-unconfirmed", "takeover-unconfirmed"]),
    );
  }
}

sealed class SessionReconciliation {
  const SessionReconciliation();

  String get phase;

  factory SessionReconciliation.fromJson(Object? json) {
    if (json is Map<String, Object?>) {
      switch (json["phase"]) {
      case "reconciling":
        return SessionReconciliationInProgress.fromJson(json);
      case "unconfirmed":
        return SessionReconciliationUnconfirmed.fromJson(json);
      }
    }
    throw FormatException("Invalid SessionReconciliation", json);
  }
}

final class SessionReconciliationInProgress extends SessionReconciliation {
  const SessionReconciliationInProgress();

  @override
  final String phase = "reconciling";

  factory SessionReconciliationInProgress.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["phase"]);
    if (fields["phase"] is! String || fields["phase"] != "reconciling") {
      throw const FormatException("Invalid SessionReconciliationInProgress.phase");
    }
    return const SessionReconciliationInProgress();
  }
}

final class SessionReconciliationUnconfirmed extends SessionReconciliation {
  const SessionReconciliationUnconfirmed();

  @override
  final String phase = "unconfirmed";

  factory SessionReconciliationUnconfirmed.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["phase"]);
    if (fields["phase"] is! String || fields["phase"] != "unconfirmed") {
      throw const FormatException("Invalid SessionReconciliationUnconfirmed.phase");
    }
    return const SessionReconciliationUnconfirmed();
  }
}

enum SessionUnknownCommandKind {
  send("send"),
  steer("steer"),
  stop("stop"),
  settings("settings"),
  report("report"),
  lease("lease"),
  interaction("interaction"),
  other("other"),
  unclassified("unclassified");

  const SessionUnknownCommandKind(this.value);

  final String value;

  static SessionUnknownCommandKind fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid SessionUnknownCommandKind", value);
  }
}

final class SessionStateUnknownCommands {
  const SessionStateUnknownCommands({
    required this.knowledge,
    required this.kinds,
  });

  final String knowledge;
  final List<SessionUnknownCommandKind> kinds;

  factory SessionStateUnknownCommands.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["knowledge", "kinds"]);
    return SessionStateUnknownCommands(
      knowledge: _sessionStateString(fields["knowledge"], const ["known", "unknown"]),
      kinds: List<SessionUnknownCommandKind>.unmodifiable(
        (fields["kinds"] as List<Object?>).map((item) => SessionUnknownCommandKind.fromJson(item)),
      ),
    );
  }
}

enum SessionControlReason {
  unsupported("unsupported"),
  permissionDenied("permission-denied"),
  sessionUnavailable("session-unavailable"),
  stateUnknown("state-unknown"),
  connectionLost("connection-lost"),
  awaitingSendAck("awaiting-send-ack"),
  awaitingStopAck("awaiting-stop-ack"),
  sendPathUnavailable("send-path-unavailable"),
  stopPathUnavailable("stop-path-unavailable"),
  activationRequired("activation-required"),
  compacting("compacting"),
  externalOwner("external-owner"),
  ownedByAgentkib("owned-by-agentkib"),
  turnActive("turn-active"),
  noActiveTurn("no-active-turn"),
  awaitingApproval("awaiting-approval"),
  awaitingAnswer("awaiting-answer"),
  outcomeUnknown("outcome-unknown"),
  commandOutcomeUnknown("command-outcome-unknown"),
  workerIneligible("worker-ineligible"),
  handoverUnavailable("handover-unavailable"),
  notApplicable("not-applicable"),
  leasePending("lease-pending"),
  leaseContested("lease-contested"),
  writerUnconfirmed("writer-unconfirmed"),
  terminalSettings("terminal-settings"),
  queuePaused("queue-paused"),
  handoverWorkspaceMismatch("handover-workspace-mismatch");

  const SessionControlReason(this.value);

  final String value;

  static SessionControlReason fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid SessionControlReason", value);
  }
}

enum SessionRecoveryAction {
  reconnect("reconnect"),
  takeover("takeover"),
  configureHandover("configure-handover"),
  stop("stop"),
  approve("approve"),
  answer("answer"),
  steer("steer"),
  queue("queue"),
  handback("handback"),
  resumeQueue("resume-queue"),
  endProcess("end-process"),
  fork("fork"),
  restartWorker("restart-worker"),
  openModelPicker("open-model-picker");

  const SessionRecoveryAction(this.value);

  final String value;

  static SessionRecoveryAction fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid SessionRecoveryAction", value);
  }
}

enum SessionRecoverySignal {
  turnChange("turn-change"),
  controlReadiness("control-readiness"),
  ownershipChange("ownership-change"),
  receiptReconciled("receipt-reconciled"),
  stateProbe("state-probe"),
  leaseChange("lease-change"),
  queueChange("queue-change"),
  connectionChange("connection-change"),
  hostRestart("host-restart");

  const SessionRecoverySignal(this.value);

  final String value;

  static SessionRecoverySignal fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid SessionRecoverySignal", value);
  }
}

sealed class SessionControlRecovery {
  const SessionControlRecovery();

  String get kind;

  factory SessionControlRecovery.fromJson(Object? json) {
    if (json is Map<String, Object?>) {
      switch (json["kind"]) {
      case "action":
        return SessionControlActionRecovery.fromJson(json);
      case "automatic":
        return SessionControlAutomaticRecovery.fromJson(json);
      case "terminal":
        return SessionControlTerminalRecovery.fromJson(json);
      }
    }
    throw FormatException("Invalid SessionControlRecovery", json);
  }
}

final class SessionControlActionRecovery extends SessionControlRecovery {
  const SessionControlActionRecovery({
    required this.action,
  });

  @override
  final String kind = "action";
  final SessionRecoveryAction action;

  factory SessionControlActionRecovery.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["kind", "action"]);
    if (fields["kind"] is! String || fields["kind"] != "action") {
      throw const FormatException("Invalid SessionControlActionRecovery.kind");
    }
    return SessionControlActionRecovery(
      action: SessionRecoveryAction.fromJson(fields["action"]),
    );
  }
}

final class SessionControlAutomaticRecovery extends SessionControlRecovery {
  const SessionControlAutomaticRecovery({
    required this.signal,
  });

  @override
  final String kind = "automatic";
  final SessionRecoverySignal signal;

  factory SessionControlAutomaticRecovery.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["kind", "signal"]);
    if (fields["kind"] is! String || fields["kind"] != "automatic") {
      throw const FormatException("Invalid SessionControlAutomaticRecovery.kind");
    }
    return SessionControlAutomaticRecovery(
      signal: SessionRecoverySignal.fromJson(fields["signal"]),
    );
  }
}

final class SessionControlTerminalRecovery extends SessionControlRecovery {
  const SessionControlTerminalRecovery();

  @override
  final String kind = "terminal";

  factory SessionControlTerminalRecovery.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["kind"]);
    if (fields["kind"] is! String || fields["kind"] != "terminal") {
      throw const FormatException("Invalid SessionControlTerminalRecovery.kind");
    }
    return const SessionControlTerminalRecovery();
  }
}

sealed class SessionControlAvailability {
  const SessionControlAvailability();

  String get state;

  factory SessionControlAvailability.fromJson(Object? json) {
    if (json is Map<String, Object?>) {
      switch (json["state"]) {
      case "enabled":
        return SessionControlEnabled.fromJson(json);
      case "disabled":
        return SessionControlDisabled.fromJson(json);
      case "hidden":
        return SessionControlHidden.fromJson(json);
      }
    }
    throw FormatException("Invalid SessionControlAvailability", json);
  }
}

final class SessionControlEnabled extends SessionControlAvailability {
  const SessionControlEnabled();

  @override
  final String state = "enabled";

  factory SessionControlEnabled.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["state"]);
    if (fields["state"] is! String || fields["state"] != "enabled") {
      throw const FormatException("Invalid SessionControlEnabled.state");
    }
    return const SessionControlEnabled();
  }
}

final class SessionControlDisabled extends SessionControlAvailability {
  const SessionControlDisabled({
    required this.reason,
    required this.recoveries,
    this.detail,
  });

  @override
  final String state = "disabled";
  final SessionControlReason reason;
  final List<SessionControlRecovery> recoveries;
  final String? detail;

  factory SessionControlDisabled.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["state", "reason", "recoveries", "detail"], const ["state", "reason", "recoveries"]);
    if (fields["state"] is! String || fields["state"] != "disabled") {
      throw const FormatException("Invalid SessionControlDisabled.state");
    }
    return SessionControlDisabled(
      reason: SessionControlReason.fromJson(fields["reason"]),
      recoveries: List<SessionControlRecovery>.unmodifiable(
        (fields["recoveries"] as List<Object?>).where((item) => !_isUnknownSessionRecovery(item)).map((item) => SessionControlRecovery.fromJson(item)),
      ),
      detail: fields["detail"] == null ? null : fields["detail"] as String,
    );
  }
}

final class SessionControlHidden extends SessionControlAvailability {
  const SessionControlHidden();

  @override
  final String state = "hidden";

  factory SessionControlHidden.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["state"]);
    if (fields["state"] is! String || fields["state"] != "hidden") {
      throw const FormatException("Invalid SessionControlHidden.state");
    }
    return const SessionControlHidden();
  }
}

final class SessionStateControls {
  const SessionStateControls({
    required this.send,
    required this.stop,
    required this.settings,
    required this.assign,
    required this.takeover,
    required this.steer,
    required this.queue,
    required this.handback,
    required this.resumeQueue,
    required this.report,
    required this.approve,
    required this.answer,
    required this.endProcess,
    required this.fork,
  });

  final SessionControlAvailability send;
  final SessionControlAvailability stop;
  final SessionControlAvailability settings;
  final SessionControlAvailability assign;
  final SessionControlAvailability takeover;
  final SessionControlAvailability steer;
  final SessionControlAvailability queue;
  final SessionControlAvailability handback;
  final SessionControlAvailability resumeQueue;
  final SessionControlAvailability report;
  final SessionControlAvailability approve;
  final SessionControlAvailability answer;
  final SessionControlAvailability endProcess;
  final SessionControlAvailability fork;

  factory SessionStateControls.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["send", "stop", "settings", "assign", "takeover", "steer", "queue", "handback", "resumeQueue", "report", "approve", "answer", "endProcess", "fork"]);
    return SessionStateControls(
      send: SessionControlAvailability.fromJson(fields["send"]),
      stop: SessionControlAvailability.fromJson(fields["stop"]),
      settings: SessionControlAvailability.fromJson(fields["settings"]),
      assign: SessionControlAvailability.fromJson(fields["assign"]),
      takeover: SessionControlAvailability.fromJson(fields["takeover"]),
      steer: SessionControlAvailability.fromJson(fields["steer"]),
      queue: SessionControlAvailability.fromJson(fields["queue"]),
      handback: SessionControlAvailability.fromJson(fields["handback"]),
      resumeQueue: SessionControlAvailability.fromJson(fields["resumeQueue"]),
      report: SessionControlAvailability.fromJson(fields["report"]),
      approve: SessionControlAvailability.fromJson(fields["approve"]),
      answer: SessionControlAvailability.fromJson(fields["answer"]),
      endProcess: SessionControlAvailability.fromJson(fields["endProcess"]),
      fork: SessionControlAvailability.fromJson(fields["fork"]),
    );
  }
}

sealed class SessionStateRole {
  const SessionStateRole();

  String get kind;

  factory SessionStateRole.fromJson(Object? json) {
    if (json is Map<String, Object?>) {
      switch (json["kind"]) {
      case "none":
      case "lead":
      case "unknown":
        return SessionStateRoleWithoutLeadId.fromJson(json);
      case "worker":
        return SessionStateWorkerRole.fromJson(json);
      }
    }
    throw FormatException("Invalid SessionStateRole", json);
  }
}

final class SessionStateRoleWithoutLeadId extends SessionStateRole {
  const SessionStateRoleWithoutLeadId({
    required this.kind,
  });

  @override
  final String kind;

  factory SessionStateRoleWithoutLeadId.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["kind"]);
    return SessionStateRoleWithoutLeadId(
      kind: _sessionStateString(fields["kind"], const ["none", "lead", "unknown"]),
    );
  }
}

final class SessionStateWorkerRole extends SessionStateRole {
  const SessionStateWorkerRole({
    required this.leadId,
  });

  @override
  final String kind = "worker";
  final String leadId;

  factory SessionStateWorkerRole.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["kind", "leadId"]);
    if (fields["kind"] is! String || fields["kind"] != "worker") {
      throw const FormatException("Invalid SessionStateWorkerRole.kind");
    }
    return SessionStateWorkerRole(
      leadId: fields["leadId"] as String,
    );
  }
}

final class SessionStateRead {
  const SessionStateRead({
    required this.status,
    required this.canAcknowledge,
  });

  final String status;
  final bool canAcknowledge;

  factory SessionStateRead.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["status", "canAcknowledge"]);
    return SessionStateRead(
      status: _sessionStateString(fields["status"], const ["read", "unread", "unknown"]),
      canAcknowledge: fields["canAcknowledge"] as bool,
    );
  }
}

final class SessionStateLease {
  const SessionStateLease({
    required this.state,
    required this.reason,
  });

  final String state;
  final String? reason;

  factory SessionStateLease.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["state", "reason"]);
    return SessionStateLease(
      state: _sessionStateString(fields["state"], const ["none", "held", "returned", "pending"]),
      reason: fields["reason"] == null ? null : _sessionStateString(fields["reason"], const ["takeover-unconfirmed", "handback-unconfirmed", "contested", "writer-unconfirmed"]),
    );
  }
}

final class SessionStateQueue {
  const SessionStateQueue({
    required this.state,
    required this.reason,
  });

  final String state;
  final String? reason;

  factory SessionStateQueue.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["state", "reason"]);
    return SessionStateQueue(
      state: _sessionStateString(fields["state"], const ["running", "paused", "unknown"]),
      reason: fields["reason"] == null ? null : _sessionStateString(fields["reason"], const ["user-paused", "scheduled-input-unconfirmed", "scheduled-dispatch-unconfirmed", "authorization-or-prepare-failed", "system-paused"]),
    );
  }
}

enum SessionStateModelEntry {
  agentkib("agentkib"),
  terminal("terminal"),
  displayOnly("display-only");

  const SessionStateModelEntry(this.value);

  final String value;

  static SessionStateModelEntry fromJson(Object? value) {
    for (final option in values) {
      if (option.value == value) return option;
    }
    throw FormatException("Invalid SessionStateModelEntry", value);
  }
}

final class SessionState {
  const SessionState({
    required this.revision,
    required this.execution,
    required this.turn,
    this.reconciliation,
    required this.unknownCommands,
    required this.controls,
    required this.role,
    required this.read,
    required this.lease,
    required this.queue,
    required this.modelEntry,
    required this.projectAgentToolsReady,
  });

  final int version = 1;
  final int revision;
  final SessionStateExecution execution;
  final SessionStateTurn turn;
  final SessionReconciliation? reconciliation;
  final SessionStateUnknownCommands unknownCommands;
  final SessionStateControls controls;
  final SessionStateRole role;
  final SessionStateRead read;
  final SessionStateLease lease;
  final SessionStateQueue queue;
  final SessionStateModelEntry modelEntry;
  final bool? projectAgentToolsReady;

  factory SessionState.fromJson(Object? json) {
    final fields = _sessionStateFields(json, const ["version", "revision", "execution", "turn", "reconciliation", "unknownCommands", "controls", "role", "read", "lease", "queue", "modelEntry", "projectAgentToolsReady"], const ["version", "revision", "execution", "turn", "unknownCommands", "controls", "role", "read", "lease", "queue", "modelEntry", "projectAgentToolsReady"]);
    _checkSessionStateContract(fields);
    if (fields["version"] is! int || fields["version"] != 1) {
      throw const FormatException("Invalid SessionState.version");
    }
    if ((fields["revision"] as int) < 0 || (fields["revision"] as int) > 9007199254740991) {
      throw const FormatException("Invalid SessionState.revision");
    }
    return SessionState(
      revision: fields["revision"] as int,
      execution: SessionStateExecution.fromJson(fields["execution"]),
      turn: SessionStateTurn.fromJson(fields["turn"]),
      reconciliation: fields["reconciliation"] == null ? null : SessionReconciliation.fromJson(fields["reconciliation"]),
      unknownCommands: SessionStateUnknownCommands.fromJson(fields["unknownCommands"]),
      controls: SessionStateControls.fromJson(fields["controls"]),
      role: SessionStateRole.fromJson(fields["role"]),
      read: SessionStateRead.fromJson(fields["read"]),
      lease: SessionStateLease.fromJson(fields["lease"]),
      queue: SessionStateQueue.fromJson(fields["queue"]),
      modelEntry: SessionStateModelEntry.fromJson(fields["modelEntry"]),
      projectAgentToolsReady: fields["projectAgentToolsReady"] as bool?,
    );
  }

  /// Returns null for absent, unsupported or invalid state.
  /// The access capability distinguishes legacy hosts from invalid v1 responses.
  static SessionState? tryParse(Object? json) {
    try {
      return SessionState.fromJson(json);
    } on FormatException {
      return null;
    } on TypeError {
      return null;
    }
  }
}

Map<String, Object?> _sessionStateFields(
  Object? value, List<String> allowed, [List<String>? requiredFields]
) {
  if (value is! Map<String, Object?> ||
      !value.keys.every(allowed.contains) ||
      !(requiredFields ?? allowed).every(value.containsKey)) {
    throw const FormatException("Invalid session state object fields");
  }
  return value;
}

String _sessionStateString(Object? value, List<String> allowed) {
  if (value is String && allowed.contains(value)) return value;
  throw FormatException("Invalid session state enum value", value);
}

bool _isUnknownSessionRecovery(Object? value) {
  if (value is! Map<String, Object?>) return false;
  final kind = value["kind"];
  if (kind is! String || kind.isEmpty) return false;
  if (!const ["action", "automatic", "terminal"].contains(kind)) return true;
  if (value.length != 2) return false;
  return switch ((kind, value["action"], value["signal"])) {
    ("action", String name, _) when name.isNotEmpty =>
        !SessionRecoveryAction.values.any((entry) => entry.value == name),
    ("automatic", _, String name) when name.isNotEmpty =>
        !SessionRecoverySignal.values.any((entry) => entry.value == name),
    _ => false,
  };
}

void _checkSessionStateContract(Map<String, Object?> fields) {
  final contract = AgentKibRemoteContract.remoteSessionStateContract;
  final schema = contract["schema"] as Map<String, Object?>;
  final definitions = schema[r"$defs"] as Map<String, Object?>;
  if (!_matchesSessionStateSchema(schema, fields, definitions)) {
    throw const FormatException("Invalid session state combination");
  }
  final controls = fields["controls"] as Map<String, Object?>;
  final targets = contract["recoveryActionControls"] as Map<String, Object?>;
  for (final control in controls.values.cast<Map<String, Object?>>()) {
    if (control["state"] != "disabled") continue;
    final seen = <(Object?, Object?)>{};
    final recoveries = (control["recoveries"] as List<Object?>).where((entry) => !_isUnknownSessionRecovery(entry)).cast<Map<String, Object?>>();
    for (final recovery in recoveries) {
      final kind = recovery["kind"];
      final key = (kind, kind == "action" ? recovery["action"] : recovery["signal"]);
      if (!seen.add(key)) {
        throw const FormatException("Session state recovery appears more than once");
      }
      if (kind != "action") continue;
      final target = targets[recovery["action"]];
      if (target is String &&
          (controls[target] as Map<String, Object?>)["state"] != "enabled") {
        throw const FormatException("Session state recovery refers to a disabled control");
      }
    }
  }
}

bool _matchesSessionStateSchema(
  Map<String, Object?> schema,
  Object? value,
  Map<String, Object?> definitions, {
  bool recoveryList = false,
}) {
  bool matches(Object? rule, Object? entry, {bool recoveryList = false}) => rule is Map<String, Object?> &&
      _matchesSessionStateSchema(rule, entry, definitions, recoveryList: recoveryList);
  final reference = schema[r"$ref"];
  if (reference is String) {
    return matches(definitions[reference.split("/").last], value);
  }
  if (schema.containsKey("const") && schema["const"] != value) return false;
  final values = schema["enum"];
  if (values is List<Object?> && !values.contains(value)) return false;
  final oneOf = schema["oneOf"];
  final anyOf = schema["anyOf"];
  final allOf = schema["allOf"];
  if (oneOf is List<Object?> && oneOf.where((rule) => matches(rule, value)).length != 1) return false;
  if (anyOf is List<Object?> && !anyOf.any((rule) => matches(rule, value))) return false;
  if (allOf is List<Object?> && !allOf.every((rule) => matches(rule, value))) return false;
  if (matches(schema["not"], value)) return false;
  if (schema.containsKey("if")) {
    final consequence = matches(schema["if"], value) ? schema["then"] : schema["else"];
    if (consequence != null && !matches(consequence, value)) return false;
  }

  final type = switch (value) {
    null => "null",
    String _ => "string",
    int _ => "integer",
    bool _ => "boolean",
    List<Object?> _ => "array",
    Map<String, Object?> _ => "object",
    _ => "",
  };
  final typeRule = schema["type"];
  if (typeRule is String && type != typeRule) return false;
  if (typeRule is List<Object?> && !typeRule.contains(type)) return false;
  final minimum = schema["minimum"];
  final maximum = schema["maximum"];
  if (value is int && ((minimum is int && value < minimum) ||
      (maximum is int && value > maximum))) {
    return false;
  }
  final minLength = schema["minLength"];
  if (value is String && minLength is int && value.runes.length < minLength) return false;
  if (value is List<Object?>) {
    final minItems = schema["minItems"];
    final maxItems = schema["maxItems"];
    if (minItems is int && value.length < minItems) return false;
    // The wire list must be nonempty even when every choice is unknown to this client.
    final known = recoveryList ? value.where((entry) => !_isUnknownSessionRecovery(entry)).toList() : value;
    if (maxItems is int && known.length > maxItems) return false;
    if (schema["uniqueItems"] == true && known.toSet().length != known.length) return false;
    final items = schema["items"];
    if (items != null && !known.every((entry) => matches(items, entry))) return false;
    final contains = schema["contains"];
    if (contains != null && !known.any((entry) => matches(contains, entry))) return false;
  }
  if (value is Map<String, Object?>) {
    final requiredFields = schema["required"];
    if (requiredFields is List<Object?> && !requiredFields.every(value.containsKey)) return false;
    final properties = schema["properties"];
    for (final entry in value.entries) {
      final property = properties is Map<String, Object?> ? properties[entry.key] : null;
      if (property != null ? !matches(property, entry.value, recoveryList: entry.key == "recoveries") :
          schema["additionalProperties"] == false) {
        return false;
      }
    }
  }
  return true;
}

enum SessionStateNegotiationKind { legacy, unavailable, v1 }

/// Negotiate from the authorized access scope and the selected session's own Provider.
({SessionStateNegotiationKind kind, SessionState? state}) negotiateSessionState(
  Map<String, Object?> access,
  String provider,
  Object? value,
) {
  if (access["sessionStateVersion"] != 1) {
    return (kind: SessionStateNegotiationKind.legacy, state: null);
  }
  final covered = access["sessionStateProviders"];
  if (covered is! List<Object?> ||
      covered.any((key) => key is! String || key.isEmpty || key.trim() != key) ||
      covered.toSet().length != covered.length) {
    return (kind: SessionStateNegotiationKind.unavailable, state: null);
  }
  if (!covered.contains(provider)) {
    return (kind: SessionStateNegotiationKind.legacy, state: null);
  }
  final state = SessionState.tryParse(value);
  return state == null
      ? (kind: SessionStateNegotiationKind.unavailable, state: null)
      : (kind: SessionStateNegotiationKind.v1, state: state);
}