# Conversation block replay

`conversation-block-replay.json` contains synthetic records and protocol v2 replay inputs. The desktop test runs the frames through `SessionStreamHub` and applies its delivered events to the conversation store. The Web test feeds the same frames to the production stream consumer and resolves the HTTP history reads explicitly. The file is plain JSON so the Dart tests can use it offline.

| Step        | Meaning                                                                                                                                                                                          |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `frame`     | A stream type and payload. Each test supplies its connection envelope. An explicit `frame.sessionId` delivers a late frame from another session.                                                 |
| `history`   | A persisted history page and its pagination cursor. The preceding invalidation or cache-generation change starts the read.                                                                       |
| `page-read` | Start an earlier-page read with the specified cursor. An ensuing `history` step with `older: true` resolves the numbered read, even when a verified latest page has already replaced its source. |
| `resume`    | Resume just after the numbered frame in the current session. The backend uses its real cursor and the client receives the retained suffix, including any preview preceding its replacement.      |
| `select`    | Switch the consumer to the specified session with fresh history coverage. A session can reuse the same raw record ID as its parent.                                                              |
| `check`     | Assert the exact visible row order and supplied fields. `segments` specifies group order. `historyReads` counts authoritative rereads triggered by a snapshot's source change.                   |

The `native` values are shared by the synthetic CLI and transcript tests. Those tests exercise native block confirmations, request-blob copies, and both a new managed session and a terminal takeover with a 1.13 GB sparse transcript. The sparse file is created in a temporary directory at test time. The fixture carries no real transcript content or paths.

The baseline covers U96 and U113. The identity cases replay a change of transcript generation, reuse of a native wire ID, and reassignment of that ID to a different turn. Late updates and replacing snapshots cannot restore older coverage for the reused ID. The legacy-history cases pair a complete turn, which retires the preview, with a partial page, which retains it.

The page proof cases also cover a verified latest page with no block position, an empty verified page, replacement of both native row and turn IDs, an adjacent tool confirmation before the text's own confirmation, and a previous source's delayed pagination. The current source supplies the next cursor and still accepts an earlier page from that cursor. An empty stream snapshot can remove a proved row only if it represents the current source.

When an authoritative history page verifies a new transcript generation, every visible row from the retired generation is removed, including rows without block identity and independently fetched older pages. When a snapshot first witnesses an unconfirmed generation, the consumer requests one authoritative latest page. Repeated snapshots for that generation and late snapshots from a retired generation do not cause additional reads. The idle case exercises this without a separate history invalidation or cache epoch change at the transition.
