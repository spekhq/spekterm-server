# team-servers Specification

## Purpose
Defines how a team runs more than one server: a primary and its secondaries that all serve clients, each keeping
its own handoffs and relay grants while sharing the membership over peer links, and what a client of more than one
server relies on.

## Requirements

### Requirement: Roles

A server SHALL have peers only when `PEER_ROLE` is set, to `primary` or `secondary` (`server-operation`). Without it
the server SHALL behave as a single server: no `/peer` path, no `servers` in results, no outbound connection, and
`AUTH_FAILED` for unknown devices. A team SHALL have one primary and from one to eight secondaries; each secondary
SHALL link to the primary only, and no secondary to another. A server SHALL NOT change its role on its own. Members
and devices SHALL be created only on the primary (through its invites); a secondary SHALL accept every other
membership change that a single server accepts (renaming a device or member, a device leaving, revoking a device,
removing a member, setting the team name).

#### Scenario: Single server
- **WHEN** a server runs without `PEER_ROLE`
- **THEN** `/peer` is refused with HTTP 404, `join` and `hello` results carry no `servers`, and the server opens
  no connection

#### Scenario: Leaving on a secondary
- **WHEN** `sam` has two devices and one of them sends `device.leave` to a secondary
- **THEN** the answer carries `memberRemoved: false`, that device is revoked on that secondary at once, on the primary
  after their next exchange, and on the other secondaries after their next exchange with the primary

### Requirement: The peer links

Each secondary SHALL keep one WebSocket connection open to `<PEER_URL>/peer`, verifying the primary's certificate
before sending anything: when `PEER_FP` is set, by the SHA-256 of the leaf certificate in DER equal to `PEER_FP` (no
authority, no host name); otherwise against the system's trust store and the host name. Only a primary SHALL accept
`/peer`; every other server SHALL refuse the upgrade with HTTP 404. Frames on `/peer` SHALL be the protocol's
request, answer and event frames as UTF-8 JSON text, at most 16 MiB each; a larger frame SHALL close the link with
1009 and a binary frame with 1003. The primary SHALL ping each link every 30 seconds and end it when the previous ping
went unanswered.

A secondary's first request SHALL be `peer.hello { protocol, secret, url, team }`, where `url` is its `PUBLIC_URL`
and `team` its team id once it has linked, or `null` before. The primary SHALL check, in this order: the protocol
version (`UNSUPPORTED_VERSION` with `detail.supported`), the secret against the secret of every configured secondary
(`AUTH_FAILED` when none matches; every comparison in constant time and all of them made), which identifies the
secondary, its address (`PEER_MISMATCH` with `detail.field: "url"` when the `url` sent differs from that secondary's
configured address), and the team (`PEER_MISMATCH` with `detail.field: "team"` when `team` is not null and differs
from the primary's team id), and answer `{ protocol, url, team: { id } }` with its own `PUBLIC_URL` and team id. Any other first request SHALL be answered `UNKNOWN_OPERATION`.
Every error answer SHALL be followed one second later by close 4003; a link without a successful `peer.hello` within
10 seconds SHALL be closed with 4001. When a second link of the same secondary completes `peer.hello`, the primary
SHALL close the first with 4006; links of different secondaries SHALL NOT affect each other.

A secondary SHALL give up on an attempt that has not received the answer to `peer.hello` within 20 seconds of
starting to dial (TCP, TLS, upgrade and the handshake together), and treat it as an end of the link. It SHALL redial
after every end of the link, with a delay starting at 1 second, doubling up to 60 seconds, with ±20 % jitter, reset
after a link that stayed up for 60 seconds; after `AUTH_FAILED`, `PEER_MISMATCH`, `UNSUPPORTED_VERSION` or a
certificate that does not verify, it SHALL wait 60 seconds before each attempt.

#### Scenario: Wrong secret
- **WHEN** a secondary's `PEER_SECRET` matches none of the primary's secondary secrets
- **THEN** its `peer.hello` is answered `AUTH_FAILED` and the link is closed with 4003, both servers log it, and the
  secondary tries again every 60 seconds

#### Scenario: Two machines with one secondary's settings
- **WHEN** a new machine was set up with a copy of secondary 1's settings but its own `PUBLIC_URL`, while secondary 1
  is linked
- **THEN** the new machine's `peer.hello` is answered `PEER_MISMATCH` with `detail.field: "url"`, it tries again every
  60 seconds, and secondary 1's link stays open

#### Scenario: Wrong pin
- **WHEN** a secondary's `PEER_FP` does not match the primary's certificate
- **THEN** the secondary sends nothing on that connection, logs a certificate mismatch, and tries again every 60
  seconds

#### Scenario: Primary accepts TCP but never answers TLS
- **WHEN** the primary's port accepts TCP connections and never sends a TLS handshake
- **THEN** each secondary gives up on each attempt after 20 seconds and dials again with backoff, and links once the
  primary answers again

#### Scenario: Peer path on a secondary
- **WHEN** a client opens a WebSocket to `/peer` on a secondary
- **THEN** the upgrade is refused with HTTP 404

#### Scenario: Half-open link replaced
- **WHEN** secondary 1's link went half-open, it dials again and completes `peer.hello`, while secondary 2 is linked
- **THEN** the primary closes secondary 1's old link with 4006 and exchanges on the new one, and secondary 2's link
  stays open

### Requirement: Exchanging membership

After `peer.hello` is answered, the primary SHALL send `peer.state { snapshot, servers }` on that link, and a
secondary that has linked SHALL send `peer.state { snapshot }`; a secondary that has not linked SHALL send its first
snapshot only after it has taken in the primary's (requirement "The first link"). Each server SHALL answer a
`peer.state` with `{}` once the merge is committed. The snapshot SHALL carry the team (`id`, `name`, `nameAt`), every
member ever created (`id`, `handle`, `displayName`, `displayNameAt`, `createdAt`, `removedAt` or null) and every
device ever created (`id`, `memberId`, `name`, `nameAt`, `secretHash` as lower-case hex of the stored SHA-256,
`createdAt`, `revokedAt` or null); `servers` is the primary's current list (requirement "The team's servers"). On each
link, each server SHALL send its snapshot right after the handshake (subject to the rule above), within 5 seconds of
any change to its membership made by the server, by a merge from another link or by the admin command line — also
while no client is connected — and every 60 seconds; the primary SHALL also send it on every link within 5 seconds of its `servers` list changing
(a secondary linking for the first time); it SHALL have at most one `peer.state` unanswered on a link, and
a `peer.state` unanswered after 15 seconds SHALL end that link. A snapshot SHALL NOT carry invites, handoffs, relay
grants, last-seen times or any secret other than the stored hashes. A snapshot larger than the 16 MiB frame limit SHALL
NOT be sent; the server SHALL log it and record it as the link's last error.

#### Scenario: Revocation crosses
- **WHEN** the admin revokes Sam's laptop on the primary while the links are up and the laptop is connected to a
  secondary
- **THEN** within 15 seconds that secondary has the laptop revoked and has closed its connection there with 4004

#### Scenario: Through the primary
- **WHEN** the admin revokes Sam's laptop on secondary 1 while both secondaries' links are up and the laptop is
  connected to secondary 2
- **THEN** within 25 seconds secondary 2 has the laptop revoked and has closed its connection there with 4004

#### Scenario: Change made by the command line
- **WHEN** the admin runs `member rename sam "Sam W."` on a secondary while its link is up and no client is connected
  to any server
- **THEN** within 10 seconds a device authenticating on the primary sees `sam`'s display name "Sam W."

#### Scenario: New device reaches the secondaries
- **WHEN** a device joins on the primary while the links are up
- **THEN** within 10 seconds its credential authenticates on every secondary

#### Scenario: Nothing private crosses
- **WHEN** a link carries a snapshot while a handoff with a known marker text is pending and a device has just joined
- **THEN** neither the marker text, the device secret, nor any invite code appears in what crossed

### Requirement: Merging membership

A server SHALL merge a received snapshot into its own membership so that the result depends only on the states
merged, not on their order:

- a member or device it does not know SHALL be added as received;
- `removedAt` and `revokedAt` SHALL become the earlier of the two non-null values, and stay null only when both are
  null;
- a member's display name, a device's name and the team name SHALL become the value with the later change time,
  and on equal times the value that sorts higher by UTF-16 code unit;
- after applying, every device of a removed member SHALL be revoked, at the later of the member's removal time and
  the device's creation time, if it was not revoked earlier.

A rename on any server SHALL record as its change time the later of the current time and one millisecond after the
previous change time of that name, so that a server whose clock is behind still records a later change.

If the snapshot disagrees for a known id on a member's handle, a device's member, a device's secret hash, a creation
time, or the team id (except for a secondary that has not linked, taking in the primary's first snapshot), or if
applying it would leave two members that are not removed with the same handle, the server SHALL merge nothing from
it, SHALL end the link, and SHALL log the ids or the handle. A merge that removes a member or revokes a device SHALL
have, in the same transaction, the effects a removal or revocation made on this server has (`team-membership`,
`phone-relay`, `handoff-delivery`, `handoff-status`): the removed member's pending handoffs on this server expire,
every handoff to them on this server takes a new sequence number, their unused device invites are cancelled, the
revoked devices' relay grants are deleted and their tunnels end, and their connections are closed with 4004 within
10 seconds. Applying the same snapshot again SHALL change nothing.

#### Scenario: Revoked on two servers
- **WHEN** the same device was revoked on the primary at 10:00 and on a secondary at 10:05 while their link was down,
  and the link comes back
- **THEN** both servers record it revoked at 10:00

#### Scenario: Renamed on two servers
- **WHEN** `sam`'s display name was changed to "Sam" on the primary at 10:00 and to "Sam W." on a secondary at
  10:05 while their link was down, and the link comes back
- **THEN** both servers show "Sam W.", and so do the other secondaries after their next exchange with the primary

#### Scenario: Removal wins over a new device
- **WHEN** while a secondary's link is down `sam` leaves from their only device on that secondary, and redeems a
  device invite on the primary
- **THEN** after the next exchange `sam` is removed on both servers and the new device is revoked on both

#### Scenario: Removed member's pending handoff on another server
- **WHEN** a handoff to `sam` is pending on the primary and the admin removes `sam` on a secondary
- **THEN** after the next exchange the handoff is `expired` on the primary with a new `seq`, and its sender's
  connections that synced receive the `handoff.status` event

#### Scenario: Handle reused after a removal
- **WHEN** on the primary `sam` is removed and a new member then joins with the handle `sam`, and a secondary
  learns both in one snapshot
- **THEN** the secondary has the old `sam` removed and the new `sam` active, and the merge succeeds

#### Scenario: Removed after taking, learned from another server
- **WHEN** Sam took a handoff from Alex on the primary and the admin then removes `sam` on a secondary
- **THEN** after the next exchange the handoff stays `taken` on the primary with a new `seq`, and its record carries
  `to.removed: true`

#### Scenario: Two active members with one handle
- **WHEN** the primary was restored from a backup older than member `sam`, a different person then joined it as
  `sam`, and a secondary still has the first `sam` active
- **THEN** neither server merges the other's snapshot, their link is ended, and both log the handle `sam`

#### Scenario: Clock behind
- **WHEN** a device was renamed on the primary at 10:00:05 by the primary's clock, that rename reached a secondary,
  and the secondary, whose clock is 10 seconds behind, then renames it again
- **THEN** after the next exchange both servers show the secondary's name

#### Scenario: Echo
- **WHEN** a server receives a snapshot that changes nothing in its membership
- **THEN** it does not send a snapshot in return, on that link or another, before its next periodic one

#### Scenario: Conflicting snapshot
- **WHEN** a snapshot carries a known device id with a different secret hash
- **THEN** the server merges nothing from it, ends the link, and logs the device id

### Requirement: The first link

A secondary SHALL start only from an empty team: when `PEER_ROLE=secondary`, a data directory that has not linked
and holds any member SHALL stop the server at startup with a message saying that a secondary starts from an empty data
directory. A secondary that has not linked SHALL take the primary's first snapshot as it is — the team's id, name and
name change time replacing its own, without the name rule of "Merging membership" — together with its members and
devices, record that it has linked, and only then send its own snapshot; from then on it SHALL send that team id in
`peer.hello`. Its taking in of the first snapshot and its recording that it has linked SHALL be one transaction. A
primary SHALL keep its team id and name. A primary SHALL record that a given secondary has **linked** once that
secondary has answered one of its `peer.state` requests (the secondary then holds the primary's membership). The first
time a given secondary links, the primary SHALL close every `/connect` connection with 1001 right after recording it,
so that every connected device sends `hello` again and learns of that secondary (requirement "The team's servers").

#### Scenario: Fresh secondary
- **WHEN** a secondary with an empty data directory links to a primary with three members
- **THEN** after the first exchange the secondary answers `hello` for their devices with the primary's team id and
  name, and the primary's team name is unchanged (also for a name such as "Billing crew" that sorts below "Team")

#### Scenario: Connected devices learn of a secondary at once
- **WHEN** a primary was restarted with a new secondary configured, its devices reconnected before the secondary
  dialed, and the secondary then links for the first time
- **THEN** the primary closes their connections with 1001, and within 10 seconds of the link their new `hello`
  answers list the secondary

#### Scenario: A known secondary links again
- **WHEN** a secondary that has linked before reconnects after a restart
- **THEN** the primary does not close any `/connect` connection

#### Scenario: Turning a used server into a secondary
- **WHEN** a server with members of its own is restarted with `PEER_ROLE=secondary`
- **THEN** it refuses to start and says a secondary starts from an empty data directory

#### Scenario: Pointed at another team
- **WHEN** a linked secondary is reconfigured with the address and a secret of another team's primary
- **THEN** its `peer.hello` is answered `PEER_MISMATCH` and nothing is merged

### Requirement: Devices a server has not heard of

On a secondary, a `hello` or `relay.accept` whose `deviceId` is not a device the secondary knows SHALL be answered with
`DEVICE_NOT_SYNCED` instead of `AUTH_FAILED`, with the same refusal that follows any error before authentication. A
known device that is revoked, or a wrong secret, SHALL still be answered `AUTH_FAILED`. A primary SHALL answer an
unknown device with `DEVICE_NOT_SYNCED` from the moment it starts until, for **every** configured secondary, either it
has committed the merge of a snapshot from that secondary sent on a link whose `peer.hello` carried a team id, or that
secondary has taken in the primary's first snapshot on a link whose `peer.hello` carried `team: null` (a fresh
secondary holds nothing the primary lacks); only then SHALL it answer `AUTH_FAILED`. While a configured secondary has
not come back, that stays `DEVICE_NOT_SYNCED`, which costs no credential. This way a primary restored from an older
backup does not turn away a device it lost before every secondary that might hold it has given back what it has.

#### Scenario: Joined a moment ago
- **WHEN** a device that joined on the primary two seconds ago sends `hello` to a secondary before their next
  exchange
- **THEN** it is answered `DEVICE_NOT_SYNCED` and closed with 4003, and a `hello` after the exchange succeeds

#### Scenario: Secondary before its first link
- **WHEN** a secondary that has never linked receives a `hello`
- **THEN** it is answered `DEVICE_NOT_SYNCED`

#### Scenario: Primary restored from an older backup
- **WHEN** a primary restored from a backup older than a device restarts, and that device sends `hello` before the
  first exchange
- **THEN** it is answered `DEVICE_NOT_SYNCED`, also after a secondary has answered the primary's own snapshot but
  before that secondary's snapshot is merged, and once that merge is committed it authenticates

#### Scenario: A lagging secondary comes back first
- **WHEN** a device was created after the primary's backup and reached secondary 2 but not secondary 1, the primary
  is restored from that backup, and secondary 1 links and exchanges before secondary 2
- **THEN** the device's `hello` to the primary is still answered `DEVICE_NOT_SYNCED`, and once secondary 2's snapshot
  is merged it authenticates

#### Scenario: A new secondary links first after a restore
- **WHEN** a restored primary links a fresh secondary 3 (which closes every client connection with 1001) before the
  linked secondary 2 comes back
- **THEN** a device that only secondary 2 still holds is answered `DEVICE_NOT_SYNCED` by the primary until secondary
  2's snapshot is merged

#### Scenario: Revoked device on a secondary
- **WHEN** a device revoked on the primary and merged into a secondary sends `hello` to that secondary
- **THEN** it is answered `AUTH_FAILED`

### Requirement: The team's servers

With peers, the results of `join` and `hello` SHALL carry `servers`, the team's servers, each `{ url, role, fp? }`
where `url` is the server's address (`wss://host[:port]`), `role` is `primary` or `secondary`, and `fp`, when present,
is 64 upper-case hexadecimal digits. On the primary, the list SHALL be: the primary first, with its `PUBLIC_URL` and,
when it serves a self-signed certificate itself, that certificate's fingerprint; then each secondary that has linked
(requirement "The first link"), in the order of its number, with its configured address and, when set, its configured
pin in upper case. A secondary SHALL answer with the latest list the primary sent it, kept across restarts, or, before
it has received one, with the primary (`PEER_URL`, `PEER_FP`) and itself (its `PUBLIC_URL` and, when it serves a
self-signed certificate itself, that certificate's fingerprint). Without peers, `servers` SHALL be absent.
Clients take the list from the primary (requirement "Client rules for more than one server").

#### Scenario: Learning a secondary
- **WHEN** a device that joined before a secondary existed sends `hello` to the primary after that secondary linked
- **THEN** the answer's `servers` lists the primary and then the secondary with its pin, and `team.id` is the same id
  the secondary reports

#### Scenario: Secondary not linked yet
- **WHEN** a primary is configured with two secondaries of which only secondary 2 has ever linked, and a device sends
  `hello`
- **THEN** `servers` lists the primary and secondary 2 only

#### Scenario: Same list everywhere
- **WHEN** secondary 2 links for the first time while secondary 1 is linked, and 10 seconds later a device
  authenticates on the primary and on each secondary
- **THEN** all three answers list the primary first and then secondary 1 and secondary 2

### Requirement: Each server keeps its own handoffs and grants

A handoff SHALL stay on the server it was sent to: it is offered, acknowledged, reported and listed in its sender's
status records only there, numbered by that server's own sequence. The hourly send limit SHALL count the handoffs a
member sent through this server. Relay grants and tunnels SHALL stay on the server that created them; the grant limit
SHALL be per device on each server.

#### Scenario: Recipient on another server only
- **WHEN** Alex sends to `sam` through a secondary and Sam's desktop is connected only to the primary
- **THEN** the handoff stays pending on the secondary, and Sam's desktop receives it when it connects to that
  secondary

#### Scenario: Grant on another server
- **WHEN** a phone opens `/relay` on a secondary with a grant created on the primary
- **THEN** it is answered `GRANT_INVALID`

### Requirement: What the peer links log

Each server SHALL log each link connecting and ending (with the reason and, on the primary, the secondary's number),
refusals by error code, each exchange that changed the membership with the number of members and devices that
changed (an exchange that changed nothing is not logged, so the periodic exchange does not fill the log), and conflicts
with the ids involved. It SHALL NOT log any peer secret, secret hashes, or invite codes. For each link it SHALL record
the time of the last completed exchange (the later of its own `peer.state` being answered and its merge of the
other's being committed) and the last error with its time where the admin command line can read them.

#### Scenario: Log hygiene
- **WHEN** a primary and two secondaries link, exchange, and a device joins and is revoked
- **THEN** no peer secret and no device secret hash appears in any server's output, and the device id does

### Requirement: Client rules for more than one server

`docs/protocol.md` SHALL state the rules a client follows when `servers` lists more than one server, which the
requirements above rely on:

- take the list of servers from the latest `join` or `hello` answer of the primary (the server it joined); keep its
  own pin for that server, and for every other server use the pin of the primary's latest list; use a server only
  while it reports the same `team.id` as the primary;
- hold an authenticated connection to each server, each with its own reconnect backoff; on `DEVICE_NOT_SYNCED`, keep
  the credential and retry with backoff;
- discard the credential on `AUTH_FAILED` from the primary, or on close 4004 from any server (which comes only on a
  connection that had authenticated); on `AUTH_FAILED` from a secondary, stop using that secondary, tell the user,
  and try it again only after a later `hello` answer from the primary still lists it, or every 30 minutes: a secondary
  that lost or never had its configuration must not cost the team its credentials; the same holds for `AUTH_FAILED`
  answered to `relay.accept` on a secondary's `/relay`;
- send `device.leave` to the primary unless it cannot be reached, so that whether the member leaves with it is decided
  where devices are created;
- send a new handoff to the first server in the list whose connection is authenticated;
- acknowledge and report a handoff only to the server that offered it, and keep that server with the stored item;
- keep one `handoff.sync` cursor and one reset state per server; a server's `seq` means nothing on another;
- after a lost `handoff.send` answer, resend with the same `clientId`, through another server only once the first has
  stayed unreachable for a while;
- treat offers with the same `from.id` and `clientId` as one handoff: show the first, acknowledge the others without
  showing them, and report only on the one shown; as a sender, merge status records with the same `clientId` and show
  the most advanced status;
- for the relay, use each server's own grant, and open a tunnel's leg to the server that offered it.

#### Scenario: Rules documented
- **WHEN** a client developer reads `docs/protocol.md`
- **THEN** each rule above is stated with the fields and error codes it uses

#### Scenario: Secondary started without its configuration
- **WHEN** a secondary's machine restarts it without `PEER_ROLE`, so it answers every device `AUTH_FAILED`
- **THEN** per the documented rules every client keeps its credential, stops using that secondary and keeps using the
  other servers
