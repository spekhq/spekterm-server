## ADDED Requirements

### Requirement: An agent's handoffs are not in the Sent list

A handoff an agent sent through its key (`agent-access`) SHALL NOT appear in the sender's records: not in the answer
to `handoff.sync`, not in a `handoff.status` event. Its changes SHALL still take sequence numbers like any handoff's,
so that `latest` stays the highest number given. Its status SHALL be reported by the recipient's device as for any
handoff (`Reporting a status`, `Who may report`), and the agent SHALL learn it through its own tools.

#### Scenario: Agent's handoff absent from sync
- **WHEN** Sam's agent sent a handoff that is now `done`, and Sam's desktop sends `handoff.sync` with `after: 0`
- **THEN** the answer's records do not include it, and `latest` is at least its sequence number

#### Scenario: No status event for an agent's handoff
- **WHEN** Sam's desktop is subscribed to status events and reports `taken` for a handoff Sam's agent sent
- **THEN** no `handoff.status` event for that handoff is sent to any of Sam's connections

#### Scenario: Reported like any other
- **WHEN** Sam's desktop acknowledged a handoff from Sam's agent and reports `done` with a report
- **THEN** the answer is `{status: "done"}` and the agent's `get_handoff` for it returns `status: "done"` with the report

## MODIFIED Requirements

### Requirement: Status records

A status record SHALL describe a handoff a device of the member sent, in its current state:
`{ "seq": number, "id": string, "clientId": string, "to": { "id", "handle", "displayName", "removed" }, "sentFrom": string,
"status": string, "sentAt": number, "expiresAt": number, "changedAt": number, "deliveredAt"?: number,
"reports"?: number, "payload"?: { "enc": "none", "text": string } }`.

- `seq` is the handoff's latest sequence number; `changedAt` the time of its latest change;
- `to` is the recipient, also after they were removed from the team; `removed` (boolean) says whether they were;
  `handle` and `displayName` may lag a rename, which alone gives no new `seq`;
- `sentFrom` is the id of the sender's device that sent it;
- `deliveredAt` is present once it was delivered;
- `payload` is present when the handoff is `declined` with a non-empty reason or `done`, and the text has not
  been deleted for retention; its `text` is the reason or the latest report;
- `reports` is present when the handoff is `done`: how many reports were accepted.

A status record SHALL NOT carry the handoff's title or body.

#### Scenario: Done
- **WHEN** a handoff from Alex to Sam is `done` with report R
- **THEN** its record carries `status: "done"`, `to.handle: "sam"`, `reports: 1`, `payload.text` R, and no title

### Requirement: Syncing the sender's handoffs

An authenticated device SHALL be able to ask for the handoffs its member's devices sent that changed after a sequence
number with `handoff.sync` carrying `after` (a non-negative integer; absent means 0). The answer SHALL be
`{ "records": [StatusRecord], "more": boolean, "latest": number, "reset": boolean }`:

- `records` are the handoffs the member's devices sent whose sequence number is greater than `after`, in increasing order of
  `seq`: at most 100, and together at most 200 KiB of UTF-8 JSON, except that the first record is always
  included;
- `more` is `true` when there are further records; the client asks again with `after` set to the last
  record's `seq`;
- `latest` is the highest sequence number given on the server so far;
- when `after` is greater than `latest` (the server's data was restored from an older backup), the server SHALL
  answer as for `after: 0` with `reset: true`; otherwise `reset` is `false`.

`records` and `latest` SHALL be read from one consistent state of the database, so that no change below `latest`
is missing from `records` because another process committed it while the answer was being made. A non-integer
or negative `after` SHALL be answered `BAD_PARAMS` with `detail.field: "after"`.

#### Scenario: First sync on a new device
- **WHEN** Alex joins with a second device and sends `handoff.sync` with `after: 0`
- **THEN** the answer lists every handoff Alex's devices sent that the server still keeps, each in its current state

#### Scenario: Resume after being offline
- **WHEN** Alex's desktop stored records up to `seq` 40 and disconnected, and meanwhile one handoff was taken
  and then done
- **THEN** `handoff.sync` with `after: 40` returns that handoff once, as `done` with its report

#### Scenario: Paged
- **WHEN** Alex has 250 records after `after`
- **THEN** the first answer carries 100 records and `more: true`, and asking again from the last `seq` returns
  the rest

#### Scenario: Paged by size
- **WHEN** Alex has 50 `done` records whose reports are 4,000 CJK characters each
- **THEN** each answer's records stay within 200 KiB of UTF-8 JSON, and paging returns all 50

#### Scenario: Cursor from a newer state
- **WHEN** the client sends `after: 500` and `latest` is 300
- **THEN** the answer carries `reset: true` and the records from the beginning

### Requirement: Status events

A connection is **subscribed** while its latest successful `handoff.sync` answer said `more: false`; an error
answer leaves it as it was. Its starting point is
the `seq` of the last record of that answer or, with no records, the `after` it sent (0 when the answer said
`reset: true`). A subscribed connection SHALL receive a `handoff.status` event, carrying a status record as its
data, for every handoff a device of its member sent whose `seq` becomes greater than what the connection was last given
(its starting point, or the last event's `seq`), including changes made by the admin command line, in
increasing order of `seq`, without gaps that a later event would hide. The server SHALL send these events to
every subscribed connection of the member, and only after the answer to the request that caused the change. A
change made by the admin command line SHALL reach subscribed connections within 10 seconds. Before sending an
event to a connection, the server SHALL check that its device is still not revoked; if it is, it SHALL close
that connection with 4004 instead. If the server cannot bring a subscribed connection up to date (an internal
failure), it SHALL close that connection with 1011, so that the client reconnects and syncs again, rather than
leave it behind. A connection that is not subscribed SHALL NOT receive `handoff.status`
events.

#### Scenario: Taken while the sender is connected
- **WHEN** Alex's desktop has synced, and Sam's desktop reports `taken`
- **THEN** Alex's desktop receives a `handoff.status` event with `status: "taken"` within a second

#### Scenario: Two devices of the sender
- **WHEN** Alex's desktop and laptop have both synced, and Sam reports `done`
- **THEN** both receive the event, each carrying `sentFrom` the device that sent it

#### Scenario: Own send
- **WHEN** Alex's desktop has synced and sends a handoff
- **THEN** it receives the send answer first and then a `handoff.status` event with `status: "pending"` for it

#### Scenario: Recipient removed by the admin
- **WHEN** Alex's desktop has synced and the admin command line removes Sam while Alex's handoff to Sam is
  pending
- **THEN** within 10 seconds Alex's desktop receives a `handoff.status` event with `status: "expired"`

#### Scenario: Expired by time
- **WHEN** a handoff from Alex has been pending for 30 days and Alex's desktop is connected and synced
- **THEN** Alex's desktop receives a `handoff.status` event with `status: "expired"` within a minute

#### Scenario: Changed while the sync answer was being made
- **WHEN** Alex's desktop sends `handoff.sync` and the admin command line commits a change to one of Alex's
  handoffs while the server is making the answer
- **THEN** the change reaches the desktop exactly once, in the answer or as an event

#### Scenario: Not synced
- **WHEN** Alex's desktop authenticated but has not sent `handoff.sync`, and Sam reports `taken`
- **THEN** Alex's desktop receives no event; its next `handoff.sync` returns the change
