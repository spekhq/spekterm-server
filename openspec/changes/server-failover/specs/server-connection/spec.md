## MODIFIED Requirements

### Requirement: One WebSocket endpoint

The server SHALL accept WebSocket connections at the path `/connect`, at `/relay` for relay tunnels
(`phone-relay`), and, on a primary with peers, at `/peer` for the peer link (`team-servers`), and SHALL refuse a
WebSocket upgrade on any other path with HTTP 404. Messages on `/connect` SHALL be UTF-8 JSON text frames. A frame
larger than 256 KiB SHALL close the connection with WebSocket close code 1009 and no answer, and SHALL NOT affect any
other connection or the server process. A binary frame on `/connect` SHALL close the connection with close code 1003.

#### Scenario: Wrong path
- **WHEN** a client opens a WebSocket to `/ws`
- **THEN** the upgrade is refused with HTTP 404

#### Scenario: Oversized frame
- **WHEN** an authenticated client sends a 300 KiB text frame while another device is connected
- **THEN** the server closes the first connection with code 1009, and the other device's connection and the
  server keep working

#### Scenario: Relay path
- **WHEN** a client opens a WebSocket to `/relay`
- **THEN** the upgrade is accepted, also when relaying is off

#### Scenario: Peer path without peers
- **WHEN** a client opens a WebSocket to `/peer` on a server without `PEER_ROLE`
- **THEN** the upgrade is refused with HTTP 404

### Requirement: Before authentication

This requirement is about `/connect`; `/relay` has its own single-request rule (`phone-relay`), and so has `/peer`
(`team-servers`).

Before authentication the server SHALL accept only `invite.inspect`, `join` and `hello`; any other known
operation SHALL be answered with `NOT_AUTHENTICATED`. If no `join` or `hello` succeeds within 10 seconds of the
connection opening, the server SHALL close the connection with close code 4001; a successful `invite.inspect`
does not extend this. `invite.inspect` MAY be sent on a connection of its own: the client may close it, or
take the 4001 that follows as normal and not show an error, and send `join` later on a new connection.

Before authentication, every error answer SHALL be followed, one second later, by closing the connection with
close code 4003, and frames that arrive in that second SHALL be ignored. 4003 itself means only "refused";
what the client does next depends on the error code of the answer before it:

| Error before 4003 | Client |
|---|---|
| `AUTH_FAILED` | From a single server or a team's primary: the device is not (or no longer) on the team: discard the credential, do not reconnect with it. From a team's secondary: stop using that secondary and keep the credential (`team-servers`). |
| `DEVICE_NOT_SYNCED` | From a secondary, or from a primary that has not yet taken in its secondaries' membership since it started: it has not learned of this device yet. Keep the credential and retry with backoff. |
| `UNSUPPORTED_VERSION` | Do not reconnect until the client or the server is upgraded. |
| `INVITE_UNKNOWN`, `INVITE_EXPIRED`, `INVITE_USED` | Do not retry this invite; a new one is needed. |
| `HANDLE_TAKEN`, `BAD_PARAMS` | Reconnect only after the user has changed the input. |
| `BAD_FRAME`, `NOT_AUTHENTICATED`, `UNKNOWN_OPERATION` | A client bug: do not retry automatically. |
| `INTERNAL` | Retry with backoff. |

Once a connection is authenticated, `invite.inspect`, `join` or `hello` SHALL be answered with
`ALREADY_AUTHENTICATED` and the connection stays open.

#### Scenario: Silent client
- **WHEN** a client opens a connection and sends nothing for 10 seconds
- **THEN** the server closes it with code 4001

#### Scenario: Operation before authenticating
- **WHEN** a client's first request is `device.leave`
- **THEN** the server answers `NOT_AUTHENTICATED` and closes the connection with code 4003 one second later

#### Scenario: Device revoked while offline
- **WHEN** a device was revoked while it was not connected, and it connects and sends `hello`
- **THEN** it receives `AUTH_FAILED` followed by close 4003, and per the table above it discards its credential
  instead of reconnecting

#### Scenario: Inspect then join later
- **WHEN** a client inspects an invite, the user takes 30 seconds to type a handle, and the inspecting
  connection was closed with 4001 meanwhile
- **THEN** a `join` on a new connection succeeds

#### Scenario: Inspect after authenticating
- **WHEN** an authenticated client sends `invite.inspect`
- **THEN** the server answers `ALREADY_AUTHENTICATED` and the connection stays open

#### Scenario: Frames after a refusal
- **WHEN** a client's `join` is refused and it sends a valid `hello` within the following second
- **THEN** the `hello` is ignored and the connection is closed with 4003

#### Scenario: Failed join
- **WHEN** a join is refused with `HANDLE_TAKEN`
- **THEN** the connection is closed with code 4003 one second later, the invite stays redeemable, and a
  join with another handle on a new connection succeeds

### Requirement: Joining over the connection

`join` SHALL carry `protocol`, the invite `code`, the `deviceName`, and for a new-member invite the `handle` and
`displayName`. On success the result SHALL carry `protocol`, `server` (`name`, `version`), `operations`,
`team` (`id`, `name`), `member` (`id`, `handle`, `displayName`, `deviceCount`), `device` (`id`, `name`), the
credential as `deviceId` and `deviceSecret`, and, on a server with peers, `servers` (`team-servers`), and the
connection SHALL be authenticated as the new device. The credential is given only in this answer. `team.id` is the
team's stable id, the same on every server of a team; it is not a secret.

#### Scenario: Join then use the connection
- **WHEN** a join succeeds
- **THEN** the same connection accepts authenticated operations without a `hello`

#### Scenario: Team id
- **WHEN** a device joins and later authenticates with `hello`
- **THEN** both results carry the same `team.id`, matching `^team_[0-9a-f]{32}$`

### Requirement: Authenticating over the connection

`hello` SHALL carry `protocol`, `deviceId` and `deviceSecret`. For a device that is not revoked and the
matching secret, the result SHALL carry `protocol`, `server`, `operations`, `team`, `member`, `device` and, on a
server with peers, `servers`, as in `join`, without the credential, and the connection SHALL be authenticated as
that device. A missing or non-string `deviceId` or `deviceSecret`, an unknown or revoked device, or a wrong secret
SHALL all be answered with `AUTH_FAILED` — except that a server with peers SHALL answer a device it does not know as
`team-servers` says (`DEVICE_NOT_SYNCED` on a secondary, and on a primary until it has taken in its secondaries'
membership). The server SHALL record the time of the device's last successful
authentication and keep it current, at least once every 90 seconds, while the connection stays open.
`member.deviceCount` is the number of the member's devices that are not revoked, this one included, at the moment of
authentication; it can be stale later, so a client deciding what leaving will do SHALL use `team.members`
(team-directory) right before asking the user.

#### Scenario: Revoked device
- **WHEN** a revoked device sends `hello` with its old credential
- **THEN** the server answers `AUTH_FAILED` and closes with code 4003 one second later

### Requirement: The protocol document is the contract

`docs/protocol.md` SHALL describe the invite link, the transport and certificate pinning, the frames, every
operation the server accepts with its parameters and result, every event the server sends with its data,
every error code with its `detail` fields, every close code with what the client should do on it, how to
recover when a join's answer is lost, the rules a client follows to receive handoffs (requirement "Receiving
rules for clients" of `handoff-delivery`), the rules a client follows to report statuses and keep its Sent
list (requirement "Sending rules for clients" of `handoff-status`), the relay: the `/relay` endpoint, its
operations, splicing, flow control, how a tunnel ends, what the phone and the desktop do on each error and close
code, and what the server sees (`phone-relay`), and more than one server: the `servers` list, which state each server keeps,
`DEVICE_NOT_SYNCED`, the rules a client follows to hold every server (where to send, where to acknowledge and report,
a cursor per server, recognising a handoff resent through another server, discarding the credential), and the
`/peer` links with their operations (`team-servers`), so that a client can be built from it alone.
A test SHALL fail when the operations (of `/connect`, of `/relay` and of `/peer`), the event kinds, the error codes or
the close codes listed in the document differ from those the server defines.

#### Scenario: Undocumented operation
- **WHEN** an operation is added to the server but not to `docs/protocol.md`
- **THEN** the test suite fails, naming the operation

#### Scenario: Undocumented event
- **WHEN** an event kind is added to the server but not to `docs/protocol.md`
- **THEN** the test suite fails, naming the event kind

#### Scenario: Undocumented relay operation
- **WHEN** an operation is added to the `/relay` endpoint but not to the protocol document's relay section
- **THEN** the test suite fails, naming the operation

#### Scenario: Undocumented peer operation
- **WHEN** an operation is added to the `/peer` endpoint but not to the protocol document's section on more than one server
- **THEN** the test suite fails, naming the operation

### Requirement: Identifier format

Member, device, invite, handoff, relay grant, tunnel and team ids SHALL each be 1 to 64 characters of `A`–`Z`,
`a`–`z`, `0`–`9`, `_` and `-`, and SHALL NOT begin with `-`, so that a client can use them as keys. Ids are
case-sensitive. `docs/protocol.md` SHALL state this.

#### Scenario: Ids from the server
- **WHEN** a device joins and receives a handoff
- **THEN** its member id, device id, team id and the handoff id each match `^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$`
