## MODIFIED Requirements

### Requirement: Change sequence

Every change to a handoff — being sent, delivered, taken, declined, done (including a newer report), expired, or
its recipient being removed from the team (in any status) — whether made by the server, by the admin command
line, or by a merge of another server's membership (`team-servers`), SHALL give the handoff a new sequence number,
a positive integer greater than every sequence number given before on this server. A repeated report that
changes nothing SHALL NOT give a new one. Deleting a report or a record for retention SHALL NOT give one.

#### Scenario: Expired by the admin command line
- **WHEN** the admin command line removes Sam while a handoff from Alex to Sam is pending
- **THEN** the handoff becomes `expired` with a sequence number greater than any before

#### Scenario: Recipient removed after taking
- **WHEN** Sam took a handoff from Alex and the admin then removes Sam
- **THEN** the handoff stays `taken` and takes a new sequence number, and its record carries `to.removed: true`
