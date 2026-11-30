## MODIFIED Requirements

### Requirement: One team per server

A server SHALL serve exactly one team. The team SHALL have a stable id, created with the server's data (derived from the earliest
member's id when an existing database is upgraded, so that upgrading the same data twice gives the same id) and never
changed afterwards except once by a secondary at its first link (`team-servers`), and a name, which the admin sets
and which every inspecting, joining or authenticating device is told. Before the admin sets one, the name SHALL be
`Team`. With peers, the primary and its secondaries SHALL serve the same team, with the same id, members and devices;
members and devices SHALL be created only on the primary.

#### Scenario: Team name reaches devices
- **WHEN** the admin has set the team name to "Billing crew" and a device authenticates
- **THEN** the authentication result carries the team name "Billing crew"

#### Scenario: Name not set yet
- **WHEN** no team name was ever set and a device joins
- **THEN** the join result carries the team name "Team"

#### Scenario: Id survives an upgrade
- **WHEN** a server is upgraded from 0.4.0 and restarted twice
- **THEN** every authentication result carries the same team id

#### Scenario: Same data upgraded twice
- **WHEN** two copies of the same 0.4.0 data directory with members are each upgraded
- **THEN** both report the same team id

#### Scenario: Joining on a secondary
- **WHEN** a client sends `join` with an invite code to a secondary
- **THEN** it is answered `INVITE_UNKNOWN`, because invites exist only on the primary
