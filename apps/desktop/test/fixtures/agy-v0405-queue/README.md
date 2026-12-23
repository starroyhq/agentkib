# AGY queue receipts from AgentKib v0.40.5

These SQLite dumps contain only synthetic data. The released source at `c8823b746` produced each ledger with `initializeProviderWork`, a local AGY lead and one `SerialSessionQueue.control` call for `queue-add`. The fake adapter received no requests. `members` bound two synthetic report members before admission, `nomembers` submitted a report without a member projection, and `ordinary` submitted personal text. The test used `indexed-session`, workspace `workspace`, native ID `native`, boot `boot`, device `device-a` and live revision `4`.

Dump the closed database with `sqlite3 -readonly executions.sqlite .dump`. Preserve its original fingerprints, activation rows and absent `expectedRevision` fields verbatim. A current writer generates different queue proof data and is unsuitable for producing these fixtures.
