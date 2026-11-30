## Why

On 2026-11-27 and 2026-11-28 the team's only server (self-hosted on a small NAS, with a pinned certificate)
accepted TCP but never answered TLS. For two days nothing crossed between teammates and the phone's relay to the
desktop was dead. A team that cares about this has no way today to run more than one server: a device belongs to one
server, its credential and every handoff live in that server's database, and changing the server means joining
again with a new invite.

The maintainer asked for failover in the protocol rather than in the network (2026-11-29): the apps know the team's
servers, use the primary normally and another when it has a problem, and nobody joins again. A network-only setup
(shared certificate, replicated database, a floating address) was weighed and set aside. Of the two protocol-level
architectures then weighed, a primary that replicates its whole database to a standby that is promoted, and
**independent mailboxes that share one membership**, the maintainer chose the second (2026-11-29), and then asked for
any number of servers rather than two, linked in a **star** around the primary (2026-11-30). Design D1 and D2 give the
comparisons.

## What Changes

- **One primary, up to eight secondaries, one team.** An operator can run more servers for the same team. One
  server is the **primary**, the others **secondaries**; all serve clients at the same time. Each keeps its own
  handoffs, sequence numbers, rate limits and relay grants. Only the **membership** is shared: the team, its members
  and their devices with the hashes of their credentials, so a device's one credential works on every server.
- **Peer links in a star.** Each secondary keeps one WebSocket open to the primary's new `/peer` path, authenticated
  by a secret of its own and checked like any client's connection (pinned or system trust). Over it the primary and
  that secondary exchange their membership state whole and merge it by fixed rules (design D5): ids are created only
  on the primary, removals and revocations win, names follow the latest change. A change made on one secondary
  reaches the others through the primary. This is the one exception to "the server makes no outbound connections":
  each secondary dials its primary and nothing else.
- **Where membership changes happen.** Joining (invites) only on the primary; secondaries refuse `invite create`.
  Renaming, leaving, revoking a device and removing a member work on every server and reach the others when they next
  exchange (within seconds while the links are up).
- **Clients learn the other servers from the primary.** The answers to `join` and `hello` gain `servers`: the team's
  servers in order (primary first, then the linked secondaries) with their pins, and `team` gains a stable `id`. A
  device that already joined learns a new secondary at its next `hello` to the primary — the primary closes its client
  connections once when a secondary first links, so that comes at once; nobody joins again and the invite link does
  not change (today's desktop refuses a link with unknown fields).
- **A device a server has not heard of yet** is answered with the new pre-authentication error
  `DEVICE_NOT_SYNCED` instead of `AUTH_FAILED` — always on a secondary, and on the primary until every secondary has
  given back the membership it holds after the primary starts — so a device that joined seconds ago, a secondary still on its first
  exchange, or a primary restored from an older backup never makes a client throw its credential away. Clients
  discard their credential only when the primary refuses it, so a secondary that lost its configuration cannot cost
  the team its credentials.
- **A handoff stays on the server it was sent to**, with everything that follows it (delivery, acknowledgement,
  reports, its sender's status records). `handoff.incoming` gains the sender's `clientId`, so a recipient recognises
  the same handoff resent through another server after a lost answer.
- **Configuration**: `PEER_ROLE`; on a secondary `PEER_URL`, `PEER_FP`, `PEER_SECRET` (the primary); on the primary
  `PEER_n_URL`, `PEER_n_FP`, `PEER_n_SECRET` for each secondary `n` from 1 to 8. `PUBLIC_URL` becomes required with
  them. Unset, the server is a single server exactly as today.
- **Admin command line**: `peer status` (role, team id, each link's state, last exchange and last error, and the
  handoffs pending on this server), `peer secret` (prints a new random secret), `invite create` refused on a
  secondary, and a note naming the servers that have not heard of a revocation, removal or rename yet.
- **Protocol stays version 1**: every change is additive (a new path, new error codes, new optional result and
  event fields). `docs/protocol.md` gains a section on more than one server, with the client rules for holding them.
  Server version 0.5.0.
- **PRD** revised with this change's artifacts: more than one server moves into scope (§1, §2.5, G7, §4, §5, §7.1,
  §7.7, §7.8, §8.6, §9, §10, §11 M5, §12, §13.1).
- **Not in this repository**: holding a connection to every server, merging their inboxes and Sent lists, and
  choosing where to send (spekterm); trying every server's relay (spekterm-android). Design D16 and D17 state what
  each needs; each gets its own change there once this design is agreed.

## Capabilities

### New Capabilities

- `team-servers`: roles and the star, the peer links and their handshake, which state is shared and which stays on
  each server, the merge rules and their consequences, change detection, the first link, `DEVICE_NOT_SYNCED`, the
  `servers` list, the client rules, and what is logged.

### Modified Capabilities

- `server-connection`: `/peer` joins the accepted paths; `join` and `hello` results carry `team.id` and, with peers,
  `servers`; `DEVICE_NOT_SYNCED` before authentication and which `AUTH_FAILED` discards a credential; team ids follow
  the identifier format; the protocol document covers more than one server.
- `team-membership`: the team has an id; with peers, the primary and its secondaries serve one team; joining happens
  on the primary.
- `handoff-delivery`: `handoff.incoming` carries `clientId`; a removal learned from another server expires pending
  handoffs.
- `handoff-status`: a removal learned from another server gives handoffs new sequence numbers.
- `phone-relay`: `relay.accept` answers an unknown device with `DEVICE_NOT_SYNCED` where `hello` does.
- `server-operation`: the `PEER_*` settings; "no outbound connections" gains each secondary's one connection.
- `admin-cli`: `peer status`, `peer secret`, `invite create` on a secondary, notes while other servers have not heard
  of a change.

## Impact

- `src/db.ts` (migration 5: team id, change times for names, a membership change counter, the secondary's adoption
  and last server list, one state row per peer link), new `src/peer.ts` (both ends of the links, snapshot, merge),
  `src/server.ts` (`/peer` upgrade path with its own size limit, dialing on a secondary, shutdown), `src/team.ts`
  (counter bumps, rename times, the local consequences of a merged removal or revocation, `DEVICE_NOT_SYNCED`),
  `src/protocol.ts` / `src/errors.ts` (results, event field, error codes), `src/handoffs.ts` / `src/delivery.ts`
  (`clientId` in the event), `src/tunnels.ts`, `src/config.ts`, `src/admin.ts`.
- Tests: unit tests for the merge rules (including a property test); integration tests with a primary and two
  secondaries as separate processes on their own data directories (links, exchanges, a revocation crossing through the
  primary, links down and back, first link, refusals); `test/protocol-doc.test.ts` extended to `/peer`; the
  no-outbound test records socket destinations and allows exactly each secondary's connection to `PEER_URL`.
- Docs: `docs/protocol.md`, `docs/self-hosting.md` (running more than one server), `docs/PRD.md`, `README.md`.
- No new runtime dependency (`ws` is already a WebSocket client as well as a server).
- Clients: an older spekterm ignores `servers` and keeps using the primary only. Handoffs sent through a secondary
  reach a member only once their spekterm holds every server, so an operator adds secondaries after the team has
  upgraded (design D18).
