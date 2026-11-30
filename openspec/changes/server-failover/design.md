## Context

One team runs spekterm-server 0.4.0 on a Synology DS218j at the office, at a fixed address with a self-signed
certificate pinned in every invite (`fp`). On 2026-11-27 and 2026-11-28 the server accepted TCP but never answered
TLS; for two days handoffs between teammates did not cross and the phone relay was dead. The cause was not found
(the server's log was not examined for this change); a process whose event loop is stuck while the kernel keeps
accepting into the listen backlog shows exactly this.

Today everything assumes one server:

- **Server**: one SQLite database holds the team, members, devices (with a SHA-256 of each device secret),
  invites, handoffs with their per-server sequence numbers (`counters.handoff_seq`), hourly send counts derived
  from the handoffs, and relay grants. The server makes no outbound connections (PRD §9, `server-operation`).
- **Desktop** (spekterm): one membership in `team.json` — `server: { address, fingerprint? }`, team, member,
  device, `operations` — and the device secret in `secrets.json`. One `TeamConnection`. The outbox
  (`team-outgoing.json`), inbox (`team-incoming.json`), Sent list with its `handoff.sync` cursor (`team-sent.json`),
  return reports and relay grants are each stamped with the membership's server **address string** and dropped
  when it does not match. The connection's 20 s timeout runs from before TCP until `hello` is answered, so a server
  that accepts TCP and never answers TLS is given up on after 20 s; requests time out after 15 s and a connection
  with no server ping for 75 s is ended. Reconnect backoff: 1 s doubling to 5 min, ±20 %. The join-link parser
  refuses any field other than `v`, `s`, `c`, `fp` (`team-invite.ts`).
- **Phone** (spekterm-android): one pairing with one `RelayGrant(url, fp?, grant, secret)`, replaced by each
  `hello` answer or `relay.changed` from the desktop. A connection round races the desktop's addresses 250 ms
  apart and starts the relay 1 s after the previous start; `RelayClient` gives TCP + TLS + upgrade 15 s. Unknown
  fields in the grant are ignored.

Decided by the maintainer, not to be reopened here:

- 2026-11-29: failover lives in the protocol (the apps know the team's servers), not only in the network; of the
  protocol-level architectures, **independent mailboxes sharing one membership** (D1).
- 2026-11-30: not just a second server but **any number**, linked in a **star**: every secondary links to the
  primary only (D2).

## Goals / Non-Goals

**Goals:**

- With one or more secondary servers running, handoffs between teammates and the phone relay keep working while
  any of the team's servers is down, as long as one is up, without anyone joining again.
- A device that joined before a secondary existed starts using it without doing anything.
- Nothing is lost or duplicated when a server goes down or comes back, and nothing has to be switched back.
- A team with one server is unaffected, and so is a client that knows nothing of more than one server.
- Additive to protocol version 1.
- A design the spekterm and spekterm-android changes can implement without reopening the server's side.

**Non-Goals:**

- Secondaries linking to each other (a mesh); a membership change reaches the other secondaries through the
  primary (D2).
- Replicating handoffs, so that a handoff held by a server that is down could be delivered by another.
- Automatic detection on the server side of "another server has a problem", or any promotion: no server ever takes
  over another's role.
- Joining through a secondary while the primary is down.
- Servers of different teams talking to each other (federation stays out, PRD §4).
- Fixing whatever stopped the office server (D19 suggests a watchdog; it is not part of this change).

## Decisions

### D1. Independent mailboxes, one membership

Three shapes were weighed for "A normally, B when A has a problem":

| | Network only | Primary + replica | **Independent mailboxes, shared membership** |
|---|---|---|---|
| What | Same certificate on A and B, A's database copied to B, one address moved by DNS or a floating IP | A replicates its whole database to B; B is promoted when A fails | All servers serve all the time; each holds the handoffs sent through it; only the membership is mirrored |
| App changes | none | a second address and pin | hold a connection to each server, merge their inboxes and Sent lists |
| Who decides that A failed | the operator, or a health check that moves the address | someone must promote B: by hand (the outage lasted two days because nobody acted), or automatically, which with two machines cannot tell "A is down" from "I cannot reach A" and risks two primaries | nobody: each client uses whichever server answers |
| State lost or duplicated on a switch | whatever the copy had not caught up with | whatever replication had not caught up with; after two primaries, divergent handoff histories with no merge | nothing: no handoff changes servers |
| A comes back | switch back | resynchronise A from B, then switch back | nothing to do |
| Cost | — | handoff bodies copied to a second machine; promotion, fencing and failback in a small project | handoffs pending on A when it fails wait for A; a connection per server per device; rate limits and grants per server |

The maintainer chose the third (2026-11-29). It is the familiar pattern of mail exchangers: every server accepts,
and a message stays with the server that took it. What it gives up — a handoff that is waiting on A when A fails
waits until A returns — is a delay of the few items in flight, not a loss; new handoffs go through another server at
once.

### D2. Roles, and a star

A server with peers has a role, `PEER_ROLE=primary` or `secondary`. A team has **one primary and up to eight
secondaries**. No server ever changes role on its own.

- The **primary** is where devices and members are created (it holds the invites), the first entry in `servers`,
  and the hub: it accepts a peer link from each of its configured secondaries.
- A **secondary** dials the primary and nobody else (D4), refuses `invite create`, and starts with an empty data
  directory (D7).

**Why a star, not a mesh** (decided 2026-11-30). In a star, each secondary is configured with one address (the
primary's) and the primary with the list of its secondaries; there are n links for n secondaries, and n outbound
connections, one per secondary. In a mesh every secondary would also be configured with and connected to every
other: n(n+1)/2 links, and every secondary an outbound client of every other. What the mesh would buy is that, **while
the primary is down**, a revocation or removal made on one secondary reaches the others; in a star it waits for the
primary to come back (D19). Joining needs the primary in both shapes, so the star loses nothing else.

**Why at most eight.** Each desktop holds a connection to every server and the phone tries every server's relay in
turn; past a handful, the clients pay more than the team gains. Eight is far beyond what a team needs (two or three)
and keeps the configuration numbered `PEER_1_…` to `PEER_8_…`.

Roles exist because creation needs one place (D5) and clients need one order to prefer (D12). The primary is the
existing server, so the office NAS stays inbound-only.

### D3. What is shared and what stays

| Shared (mirrored over the peer links) | Each server's own |
|---|---|
| Team: id, name | Invites (the primary's only) |
| Members: id, handle, display name, created, removed | Handoffs, their text, statuses, reports, `seq` and the sequence counter |
| Devices: id, member, name, SHA-256 of the secret, created, revoked | Hourly send counts (derived from its own handoffs) |
| | Relay grants and tunnels |
| | A device's last-seen time; which connections are open |

Membership is what makes a credential valid; it is small (a team of 20 with 5 devices each is about 30 KiB as JSON)
and changes rarely. Everything else is either tied to one server's sequence numbers (handoffs), meaningless on
another server (connections, tunnels), or harmless to keep apart (rate counts, grants: D11, D13).

### D4. The peer links

**Configuration.** The primary has, for each secondary `n` from 1 up to 8 without gaps, `PEER_n_URL` (the
secondary's address), `PEER_n_FP` (optional, its certificate's pin) and `PEER_n_SECRET` (a secret for that secondary
alone; all different). A secondary has `PEER_URL`, `PEER_FP` and `PEER_SECRET` — the primary's address, pin and the
secret the primary holds for it. One secret per secondary lets the operator take one secondary away, or replace a
leaked secret, without touching the others.

**Shape.** A secondary opens a WebSocket over TLS to `<PEER_URL>/peer`, checking the primary's certificate as a
client does: against `PEER_FP` when set (leaf SHA-256, no CA, no host name), otherwise the system's trust store and
the host name. It sends nothing before the check. Frames are the protocol's request / answer / event frames (UTF-8
JSON text), at most **16 MiB** each on this path; `/peer` gets its own WebSocket server with that limit, and the dialer
the same, while `/connect` keeps 256 KiB.

**Handshake.** The secondary's first request is `peer.hello { protocol: [1], secret, url, team }`: its secret, its own
`PUBLIC_URL`, and `team` — its team id once it has linked, or `null` before its first link. The primary checks, in
this order: the protocol version (`UNSUPPORTED_VERSION`), the secret against every configured `PEER_n_SECRET`
(constant-time comparisons of SHA-256 digests, all of them compared; `AUTH_FAILED` when none matches) — the match
says which secondary this is — then that the `url` sent is that secondary's `PEER_n_URL` (`PEER_MISMATCH`,
`detail.field: "url"`), and the team (`PEER_MISMATCH`, `detail.field: "team"`, when `team` is not null and is not the
primary's id). It answers `{ protocol: 1, url, team: { id } }`. Checking the address matters because the secret is
the secondary's identity: an operator who sets up a third machine by copying the second's settings would otherwise
have two machines both taken for secondary n, each replacing the other's link (4006) in turn, for ever. As on `/connect`, an error answer is followed by close 4003 one second later, and a link that has not
completed `peer.hello` within 10 seconds is closed with 4001. A second link of the **same** secondary that completes
the handshake replaces the first (4006), so a secondary that redials after a half-open connection is not refused;
links of different secondaries never affect each other.

**Exchange.** After the answer, the primary sends `peer.state { snapshot, servers }` (D5, D9) on that link, and so
does a secondary that has linked (with its snapshot only); a secondary that has not linked waits for the primary's
snapshot, takes it in (D7), and only then sends its own. The receiver answers `{}` once the merge is committed. On
each link, each side sends its snapshot: right after the handshake; within 5 seconds of any change to its membership
(D6); and every 60 seconds regardless; the primary also sends it on every link within 5 seconds of its `servers` list
changing (a secondary linking for the first time), since that moves no membership. A side never has more than one `peer.state` unanswered on a link; a change
during that wait is sent once the answer arrives. A `peer.state` not answered within 15 seconds ends that link.

**Through the hub.** A change made on secondary B reaches the primary within about 5 seconds; merging it moves the
primary's membership, so the primary sends its snapshot on every link within the next 5 seconds, and secondary C has
it within about 10–15 seconds of the change. No secondary ever sends to another.

**Keepalive and redial.** The primary pings every link every 30 s like any connection. An attempt that has not had its
`peer.hello` answered within **20 s** of starting to dial (TCP, TLS, upgrade and handshake together, as the desktop's
connect timeout) is given up — without that, the failure that started this change (TCP accepted, TLS never answered)
would hold the secondary's dial open for ever, and it would never exchange again once the primary recovered. A
secondary redials after any end with backoff (1 s doubling to 60 s, ±20 %); after `AUTH_FAILED`, `PEER_MISMATCH`,
`UNSUPPORTED_VERSION` or a certificate that does not verify it waits the full 60 s each time and logs the reason,
since only the operator can fix those.

**Why the secondaries dial.** Any sharing of state needs an outbound connection somewhere. Making each secondary dial
keeps the primary — the server that already exists, often behind a home or office router — exactly as inbound-only
as today, and the operator who adds a machine is the one who accepts its outbound connection. `/peer` is answered
with HTTP 404 on any server that is not a primary with peers, so a standalone server looks as it does today.

**Why secrets and not certificates.** One more environment variable per secondary, the same kind of credential the
server already checks for devices, sent only inside a TLS connection whose certificate was checked first. The command
line prints a fresh one (`peer secret`, 32 random bytes in base64url).

### D5. Merging whole snapshots

**Snapshot.** `{ team: { id, name, nameAt }, members: [{ id, handle, displayName, displayNameAt, createdAt,
removedAt }], devices: [{ id, memberId, name, nameAt, secretHash, createdAt, revokedAt }] }`, every member and device
ever created, removed ones included (`removedAt` / `revokedAt` null while active). `secretHash` is the stored SHA-256
of the device secret, in lower-case hex. `*At` are milliseconds since the epoch.

**Rules.** The merge is a function of the two states only, so applying the same snapshot twice, or snapshots in any
order, ends in the same state on every server once each has merged the others' (directly or through the primary):

| Field | Rule |
|---|---|
| A member or device unknown here | Inserted as it is |
| `removedAt`, `revokedAt` | The earlier of the two non-null values; null only if both are null (once removed, always removed) |
| `displayName` with `displayNameAt`, device `name` with `nameAt`, team `name` with `nameAt` | The pair with the later time; on equal times, the value that sorts higher by code unit |
| `handle`, `memberId`, `secretHash`, `createdAt`, team `id` | Never change. A snapshot that disagrees on one of them for a known id is not merged at all, and the link is ended with a log line naming the id (it would mean two different teams or a hand-edited database). A secondary taking in its first snapshot is the one exception for the team id (D7) |
| Two members not removed with the same handle and different ids | Not merged at all, the link ended, the handle logged. This happens only after a primary was restored from a backup older than a member and someone else then joined with that handle (D19); the operator decides which member stays by removing the other on one server |

After applying, one invariant is restored: every device of a removed member is revoked (at the later of the member's
`removedAt` and the device's `createdAt`, if it was not revoked earlier — a device created after its member was
removed elsewhere is not recorded as revoked before it existed).

**Clocks.** The machines' clocks may disagree, or one may step back. A rename therefore records
`max(now, previous time of that name + 1 ms)`, so a rename made after the server learned of an earlier one always
wins, whatever its clock says. Two renames of the same name made while the servers could not reach each other are
ordered by their clocks; the loser is a name, not access.

**Consequences.** A member who becomes removed, or a device that becomes revoked, through a merge has exactly the
consequences it has when removed or revoked on this server, in the same transaction, using the same code as the
command line's removal (`removeMemberById` with the merged `removedAt`): its pending handoffs expire, every handoff to
the member takes a new sequence number so its sender learns the recipient left, its unused device invites are
cancelled (on the primary), the revoked devices' relay grants are deleted. Connections and tunnels of a device revoked
by a merge are closed by the existing revocation sweep within 10 seconds, and the sweep's `feed.publish()` pushes the
new sequence numbers to senders, as for a change made by the command line.

**Why only the primary creates.** Handles must be unique among active members. If several servers could admit
members, two people could take the same handle while the servers cannot reach each other, and a handle cannot change
after joining. With creation on the primary only, the one way a handle is reused — after its member was removed — is
already ordered: the primary admits the new member only after its own copy says the old one is removed, and a
snapshot that carries both is applied removal first. Everything a secondary may do on its own (rename, leave,
revoke, remove, set the team name) merges without conflict by the rules above.

**Why whole snapshots and not a log of changes.** A team's membership is tens of kilobytes. Sending it whole needs no
cursors, no history and no special first sync, and a server restored from an older backup is brought back up to date
by the next exchange instead of needing a replay. The limit is the 16 MiB frame: about 30,000 members and devices together
when every name and handle has the maximum length (measured: 7,000 members with one device each and the longest
names take 6.4 MiB), far more with ordinary names. Removed members and revoked devices stay in the snapshot, so it
only grows; the limit leaves room for that. A snapshot over the limit is not sent; the server logs it and `peer status`
shows it. Sending it on every link costs the primary n snapshots per change, a few hundred kilobytes for eight
secondaries.

**Inserts go both ways, and what that trusts.** The primary also inserts members and devices it does not know from a
secondary's snapshot, and passes them on to the other secondaries. Refusing them would leave a primary restored from
an older backup without the devices created after it, for good. The cost: whoever controls any secondary, or holds its
`PEER_SECRET` and can reach the primary, can add a device to any member on every server. That is the same trust as
holding that secondary's database (which already lets one act as any device there), and the reason the PRD (§7.8) and
the guide say a team trusts all its machines and their operators alike.

**Removal wins, also against a new device.** If `sam` leaves from their only device on a secondary while the primary
admits a new device for `sam` from a device invite, the merged team has `sam` removed and the new device revoked. This
is the rule that keeps revocation safe; the rare loser asks for a new invite. Because `device.leave` decides from the
server's own copy whether the member leaves too, clients send it to the primary unless the primary cannot be reached
(D16), which closes this window while the primary is up.

### D6. Noticing changes, including the command line's

The command line writes the same database from another process, so the server cannot rely on its own calls to know
the membership changed. Every transaction that changes the membership (join, rename, leave, revoke, remove, team
name, and a merge that changed anything) increments a counter `membership_version` in the `counters` table. The
server compares it, every 5 seconds, with the value it last sent on each link and sends a snapshot on each link where
it moved. This check runs on its own timer, not inside the revocation sweep, which returns early while no client is
connected. A merge that changed nothing does not increment it, so servers do not echo each other.

### D7. The first link and the team id

Migration 5 gives every database a team id (`team_` and 32 hex digits; see below) and a `linked` flag, false, which a
secondary uses; the primary keeps one flag per secondary (D15).

- A **secondary** must start from an empty team: at startup with `PEER_ROLE=secondary`, a database that is not
  linked and has any member stops the server with a message saying a secondary starts from an empty data directory.
  At its first link it sends no snapshot of its own; it takes the primary's first snapshot **as it is** — team id,
  name and name time replacing its own, members and devices inserted — and marks itself linked, in one transaction
  (a crash between them leaves it unlinked, and it adopts again), and only then sends its own snapshot. From then on
  it sends that id in `peer.hello`.
- The **primary** records that a given secondary has linked once that secondary has answered one of its
  `peer.state` requests — at that point the secondary holds the primary's membership and can authenticate its
  devices. It lists that secondary in `servers` only from then on (D9). The first time a given secondary links, the
  primary closes every `/connect` connection with 1001: the devices that reconnected after the primary's restart did
  so before the secondary had dialed (it is in backoff), so their `servers` lacked it, and with long-lived connections
  they would not ask again for days. Closing once per secondary, ever, is the cheapest event that every client, old or
  new, already handles. The primary's team id never changes.

Taking the first snapshot as it is matters for the name: a fresh team is called `Team` with name time 0, and so is
every existing team's name time after migration 5; by the merge rule's tie-break `Team` would beat any name that sorts
below it ("Billing crew", "Office") and rename the primary's team. And sending its own snapshot first would carry a
team id the primary refuses.

**The team id of an existing team** is derived, not random: for a database that already has members, migration 5
takes `team_` and the 32 hex digits of the earliest member's id (by creation time, then id). Restoring a 0.4.0 backup
and upgrading it again — the documented rollback — then gives the same id, and the secondaries do not answer every
`peer.hello` with `PEER_MISMATCH` afterwards. An empty database gets a random id.

This rules out merging two existing teams, which the merge rules cannot do safely (two members could hold the same
handle). `PEER_MISMATCH` catches a secondary pointed at another team's primary.

### D8. A device a server has not heard of

A device created on the primary reaches a secondary within about 5 seconds while its link is up — and not at all
while it is down, or before a new secondary's first exchange. A client answered `AUTH_FAILED` discards its credential
(protocol §4). So on a **secondary**, an unknown device id in `hello` or `relay.accept` is answered with a new code,
`DEVICE_NOT_SYNCED`: retry with backoff, keep the credential. A known device that is revoked, or a wrong secret, is
still `AUTH_FAILED`.

The primary answers an unknown device with `DEVICE_NOT_SYNCED` too, from the moment it starts until **every**
configured secondary has given back what it holds, then `AUTH_FAILED`. A secondary has given back what it holds when
the primary has committed the merge of a snapshot it sent on a link whose `peer.hello` carried a team id (it had linked
before), or when it took in the primary's first snapshot on a link whose `peer.hello` carried `team: null` (it is
fresh and holds nothing the primary lacks). Its own snapshot being answered is not enough: the two are sent at the same
time, and the devices the primary lost travel in the secondary's. One secondary is not enough either: a secondary whose
link was down, or whose turn to exchange had not come, when a device was created does not hold that device, and if it
came back first after a restore it would close the window on a device another secondary could still give back — and a
fresh secondary linking after the restore would even make every client reconnect (D7) at that very moment. While a
configured secondary does not come back, the primary keeps answering unknown devices `DEVICE_NOT_SYNCED`: a device that
is truly not of this team keeps retrying, which costs nothing. Devices are created on the primary, so once it has heard from a secondary an unknown id
is not a device of this team; before that, it may be a primary restored from a backup older than the device, which
the next exchange gives back. An older client that meets `DEVICE_NOT_SYNCED` there stops with a fault instead of
discarding its credential — the safe side — and only in that window and only for a device the primary does not know.

### D9. How clients learn the team's servers

With peers, the answers to `join` and `hello` carry `servers`: `[{ url, fp?, role }]`, the primary first and then
the secondaries in the order of their numbers, `fp` in upper case. The primary builds it: its own entry with
`PUBLIC_URL` and, when it serves a self-signed certificate itself, that certificate's fingerprint (the rule
`invite create` follows); one entry per **linked** secondary with `PEER_n_URL` and `PEER_n_FP` when set. A secondary
that was configured but never came up is not handed to clients. The primary also sends `servers` in each of its
`peer.state` requests, and a secondary answers clients with the latest list it received (kept durably), or, before it
ever received one, with the primary and itself (its own entry with a pin by the same rule as the primary's) — so
every server gives the same list, but clients take it from the
primary (D16). (A secondary's "linked" mark on the primary stays set: a secondary replaced by a new machine on an
empty data directory is listed at once, and answers `DEVICE_NOT_SYNCED` until it has adopted the team. What protects
credentials in every such case is the client rule below, not the flag.) `team` gains `id` on every server, peers or
not.

**Why not the invite link.** Today's desktop refuses a link with a field it does not know, so a new field would break
every installed client, and raising `v` would make them refuse new links altogether. A link also reaches only people
who join later; the members already on the team are the ones who need the secondaries first. Learning them from the
connected server reaches every device at its next `hello`.

**Trust.** The desktop already trusts the server it joined (pinned or by its authority). That server now tells it to
connect to other addresses with other pins and to present the same device credential there. A dishonest operator of
the primary gains nothing from this: it already holds every credential's hash, every handoff, and can act as any
device on its own server. Someone who took over only the primary's configuration could point devices at another host
and collect device secrets — but such a person is already inside the team's server. The PRD's allow-list of what a
server can make a desktop do (§7.1) gains this item; the relay rule "the server cannot make the desktop connect
elsewhere" now holds only for the team's servers: a server named there can offer tunnels like the first, so the PRD
(§7.7) says so. The client checks that every server names the same `team.id` as the primary (D16).

**What a broken secondary must not do.** If a secondary's machine starts it without its configuration, runs an older
version, or loses its data, it answers every device `AUTH_FAILED`. Were clients to discard their credential on that,
one misconfigured machine would make the whole team join again — the opposite of the goal. So only the primary's
`AUTH_FAILED` (or close 4004, which only comes on a connection that had authenticated) discards the credential; a
secondary's `AUTH_FAILED` sets that secondary aside (D16). A revocation made on a secondary reaches the primary
within seconds while their link is up, and from there the credential is discarded.

`servers` is absent without peers. Changing the peer configuration means restarting the primary, which closes every
connection with 1001, and the one change of the list at run time — a secondary appearing at its first link — is
followed by closing every connection once (D7); so clients learn every new list at their next `hello`, and no event
is needed.

### D10. Handoffs stay where they were sent

A handoff lives on the server it was sent to: its offer, acknowledgement, reports and status records are on that
server only, and a client sends `handoff.received` and `handoff.update` to the server that offered it. Each server's
sequence numbers are its own; a client keeps one `handoff.sync` cursor per server.

**The one cross-server case: a lost answer.** A sender whose `handoff.send` answer was lost resends with the same
`clientId` (protocol §11). If that server is now down, waiting for it could take days. So `handoff.incoming` gains
`clientId`, the sender's id for the handoff (already in the sender's status records), and the client rules become:

- The sender may resend through another server with the **same** `clientId` once the first has not answered for a
  while (D16 suggests 60 s).
- The recipient treats offers with the same `from.id` and `clientId` as one handoff: it shows the first, and
  acknowledges the others with `handoff.received` without showing them, so they leave those servers' queues. It
  reports only on the one it showed.
- The sender merges its status records by `clientId` and shows the most advanced status.

`clientId` is a random id the sending client chose; it tells the recipient nothing about the sender.

### D11. Relay grants per server

Grants stay where they were created, as do tunnels. A desktop that holds a connection to every server asks each for
its own grant per phone and gives the phone all of them (D16, D17). Mirroring grants was considered: one grant would
work everywhere, but a grant created on one server would be refused on another until the next exchange, and the phone
discards a grant on `GRANT_INVALID`. Per-server grants have no window like that, and the 16-grant limit stays per
device and per server. A tunnel still opens only to the server that offered it (`relay.incoming` carries no address).

### D12. Who detects failure, and switching back

No server watches another for clients, and there is no health protocol: a client uses whichever server answers. The
desktop holds a connection to every server all the time; new handoffs go to the first server in `servers` whose
connection is authenticated. Because all connections stay up, "switching" is only a choice of where to send, and
switching back needs nothing beyond the primary's connection being up again.

How fast a failure is noticed is set by the clients' existing timeouts, not by this server. With the observed failure
(TCP accepts, TLS never answers): a desktop whose primary connection drops gives up on reconnecting after 20 s per
attempt and meanwhile already sends through the first secondary that is connected; a send on a connection that hangs
is noticed after 15 s, and a connection that stops pinging after 75 s. The phone starts the relay candidates staggered
(D17), so a secondary's relay starts while the primary's is still hanging.

### D13. Rate limits, retention and the operator's view per server

The hourly send limit counts the handoffs a member sent through one server, so a member using all of a team's n+1
servers could send up to n+1 times the limit in an hour. The limit is there to stop a looping agent, which sends
through one client and therefore one server at a time; counting across servers would need the counts on the peer
links and is not worth it. Retention (text deleted on delivery, reports after 30 days, records after 90) applies on
each server to its own handoffs. Each server's operator sees the handoffs that pass through that server and the whole
membership; the self-hosting guide says so.

### D14. Command line

- `peer status`: on the primary, the team id and, for each configured secondary (by number), its address, whether it
  has linked, when the last exchange with it completed and the last error with its time; on a secondary, the primary's
  address, the team id, whether it has linked, the last exchange and the last error. On both, how many handoffs are
  pending on this server (D18). The server keeps these in the database (D15); the command line only reads them.
- `peer secret`: prints 32 random bytes in base64url, to use as one secondary's secret. Needs no database.
- `invite create` on a secondary: refused, "invites are created on the primary".
- `device revoke`, `member remove`, `member rename`, `team name` work on every server. With peers, when the last
  exchange with a server this one links to is more than 2 minutes old (or never happened) — on the primary, any
  configured secondary; on a secondary, the primary — they also print which servers have not heard of the change yet
  and that running the same command there applies it now (on a secondary also: the other secondaries learn it through
  the primary). For a lost laptop that matters: until then its credential still opens those servers. A secondary
  knows only its own link, so a note given there cannot say whether the primary currently reaches the other
  secondaries.

### D15. Storage: migration 5

- `team`: `team_id TEXT NOT NULL` (D7), `name_at INTEGER NOT NULL DEFAULT 0`, `linked INTEGER NOT NULL DEFAULT 0` (a
  secondary's adoption), `servers TEXT` (on a secondary, the latest `servers` list from the primary, JSON).
- `members`: `display_name_at INTEGER NOT NULL DEFAULT 0`; `devices`: `name_at INTEGER NOT NULL DEFAULT 0`. Every
  rename sets the time; existing rows start at 0, so any later rename on any server wins over them.
- `counters`: the row `membership_version`.
- `peer_links`: one row per server this one links to, keyed by its address — `linked` (on the primary: that secondary
  has answered a `peer.state`), `last_exchange_at`, `last_error`, `last_error_at`. Rows of secondaries no longer
  configured are left alone and not shown.

Since a removed member's and a revoked device's rows were always kept, nothing else is needed for the merge.

### D16. What the desktop needs (spekterm, its own change)

- **Membership**: a list of servers (address, pin, role) instead of one, taken from `servers` in the primary's `join`
  and `hello` answers. The primary (the server joined) keeps the pin the desktop holds; every other server's pin
  follows the primary's latest list, so a secondary that changes its certificate is reached again once the operator
  updates its `PEER_n_FP`. Every server must answer with the same `team.id` as the primary, or the desktop stops using
  the one that differs and says so. A desktop never adds a server that did not come from the primary.
- **A connection per server**, each with today's timeouts and backoff, and its own `DEVICE_NOT_SYNCED` handling (retry,
  keep the credential). `AUTH_FAILED` from the primary, or close 4004 from any server, discards the credential;
  `AUTH_FAILED` from a secondary — on `/connect` or on a relay leg — only sets that secondary aside, tells the user,
  and tries it again after a later primary `hello` that still lists it or every 30 minutes, so a repaired secondary
  is back in use before the primary next fails (D9).
- **Leaving**: `device.leave` goes to the primary unless it cannot be reached (D5).
- **Stores keyed per server**: the stamps that today compare the server address must allow any of the team's servers;
  the inbox records which server offered each item and acknowledges and reports there; the Sent list keeps one cursor
  and one reset flag per server and merges records by `clientId`.
- **Sending**: to the first server in order whose connection is authenticated; a send unanswered for 60 s on a server
  that is still down may be resent through the next with the same `clientId` (D10). A server earlier in the order that
  just came back is preferred again once its connection has stayed up for 30 s, so a flapping server does not take
  every send.
- **Relay**: one grant per phone per server; hand the phone all of them, in the server order; accept tunnels from
  whichever server offers them, opening the leg to that server.
- **Settings → Team** shows every server and which are connected.

### D17. What the phone needs (spekterm-android, its own change)

- Keep a list of relay grants per pairing (`[{ url, fp?, grant, secret }]`, in the desktop's order) instead of one.
  This needs a remote-protocol change in spekterm (`docs/remote-protocol.md`, the `relay` field of the `hello` answer
  and of `relay.changed`): a new field carrying the list, keeping the single `relay` for older phones.
- In a round, after the direct candidates, start the relays in order (for example 1 s apart), each with today's
  timeouts; take whichever completes first, as for direct candidates.
- Apply `RelayGate`'s rules per grant: `RELAY_DISABLED` on one server sets that server aside, not the others.

### D18. Compatibility and rollout

- A client that does not know `servers` ignores it and uses the primary only, as today. Handoffs a newer client sends
  through a secondary reach such a member only if they upgrade; until then they wait on the secondary and expire
  after 30 days, and the sender sees `expired`. So the operator adds secondaries after the team runs a spekterm that
  holds every server. The self-hosting guide says so.
- An older server never sends `servers` or `DEVICE_NOT_SYNCED`, and `team.id` is new; a newer client works with it
  as today.
- Adding a secondary: (1) upgrade the primary to 0.5.0 and the clients (once); (2) start the secondary on an empty
  data directory with `PEER_ROLE=secondary`, `PEER_URL`, `PEER_FP` and `PEER_SECRET`; (3) add its `PEER_n_*` to the
  primary and restart the primary. The secondary links; at that first link the primary closes its client connections
  once (D7), and clients learn of the secondary as they reconnect. Adding a third server is the same, with the next
  number.
- Taking a secondary away, in this order: (1) keep it running until `peer status` on it shows no pending handoffs
  (clients still send new ones to the primary while it is up; anything left is delivered as recipients connect, or
  expires within 30 days); (2) remove its `PEER_n_*` from the primary — renumbering the later ones if it was not the
  last — and restart the primary; clients drop it once the primary no longer lists it; (3) stop it. Done the other way
  round, clients stop connecting to it and what it still holds can only expire.

### D19. Risks and what is not solved

- **Handoffs pending on a server that goes down wait for it.** Accepted (D1).
- **While the primary is down, membership changes stay where they were made.** A device revoked on secondary B still
  opens secondary C until the primary is back and passes the change on (D2). The command line says so and running the
  same command on every secondary applies it at once (D14). Joining waits for the primary in any case.
- **A revocation while a server cannot reach the primary** applies only where it was made, as above. An honest client
  stops when the primary refuses it; someone holding a stolen secret can use the other servers until the change
  crosses.
- **A primary restored from an older backup** gets back the members and devices created after the backup at the next
  exchanges with its secondaries, and answers their devices `DEVICE_NOT_SYNCED` until every secondary has given back
  what it holds (D8). If someone joined the
  restored primary with the handle of a member it lost, the servers stop merging and log the handle (D5) until the
  operator removes one of the two; the guide says so.
- **Two devices of one member leave on different servers while those servers cannot reach each other**: each server
  sees another device left and keeps the member; after the exchange the member has no device and is still on the
  team, as when the admin revokes a last device. The admin removes them, or they join a new device with a device
  invite.
- **Whoever controls a secondary, or holds its secret, can add devices on every server** (D5). Accepted: a team trusts
  all its machines alike.
- **The peer links are outbound connections** from the secondaries, an exception to PRD §9. Each secondary makes one,
  to the address the operator configured.
- **The original failure.** Whatever stopped the office server, a watchdog that restarts the server when `/healthz`
  does not answer would have shortened a two-day outage to minutes, with or without more servers. Suggested to the
  maintainer separately; not part of this change.

## Migration Plan

Migration 5 (D15) runs at startup as the earlier ones do; a database of version 4 is upgraded in place and the server
behaves exactly as 0.4.0 until `PEER_ROLE` is set. Rollback to 0.4.0 refuses the database ("newer schema"), as for
every migration: restore the backup taken before upgrading.

## Open Questions

None for the server. The client-side choices in D16 and D17 (the 60 s resend, the 30 s preference delay, the
relay stagger) are suggestions for those changes to settle.
