## MODIFIED Requirements

### Requirement: Recipients

The recipient of a handoff a device sends SHALL be a member of the team who has not been removed, other than the
sender. The handle is compared case-insensitively. An unknown or removed handle SHALL be refused with
`RECIPIENT_UNKNOWN`; the sender's own handle SHALL be refused with `RECIPIENT_IS_SELF`. The recipient of a handoff an
agent sends through its key (`agent-access`) SHALL be the key's own member, and only that member.

#### Scenario: Unknown recipient
- **WHEN** a device sends to `nobody`
- **THEN** the server answers `RECIPIENT_UNKNOWN` and stores nothing

#### Scenario: Sending to oneself
- **WHEN** Sam's laptop sends to `sam`
- **THEN** the server answers `RECIPIENT_IS_SELF`

#### Scenario: An agent's handoff goes to its own member
- **WHEN** ChatGPT, holding an agent key of Sam's, calls `hand_off`
- **THEN** the handoff is stored with Sam as both sender and recipient, and is offered to Sam's devices

### Requirement: Hourly rate per member

The server SHALL accept at most `HANDOFF_RATE_PER_HOUR` new handoffs from one member in any 60-minute window,
across all of the member's devices and agent keys: a send at time `t` counts the member's handoffs sent after `t − 60 min`.
A send over the limit SHALL be refused with `RATE_LIMITED`, with `detail.retryAt` (milliseconds since the
epoch): the earliest time at which the same send would be accepted. A resend answered with `duplicate: true`
SHALL NOT count.

#### Scenario: A looping agent
- **WHEN** the rate is 30 and a member's agent sends a 31st handoff within an hour
- **THEN** the server answers `RATE_LIMITED` with `detail.retryAt`, and the recipient's queue holds 30

#### Scenario: Retry at the given time
- **WHEN** a send was refused with `detail.retryAt: T` and the member sends again at exactly `T`
- **THEN** the handoff is accepted

#### Scenario: Limit lowered
- **WHEN** a member sent 30 handoffs in the last hour and the server restarts with a rate of 10
- **THEN** a send is refused, and `detail.retryAt` is when the 21st-newest of those 30 leaves the window

#### Scenario: Agents and devices share the rate
- **WHEN** the rate is 30, Sam's desktop sent 20 handoffs in the last hour and Sam's agent sends 10
- **THEN** the agent's next `hand_off` is refused as rate-limited, and so is the desktop's next `handoff.send`

### Requirement: Offering to one device at a time

The server SHALL offer each pending handoff to at most one of the recipient's connections at a time, by
sending it a `handoff.incoming` event with `id`, `clientId` (the id the sender chose in `handoff.send`, or for an agent's
handoff the id the server stored for it), `from` (`id`, `handle`, `displayName`), `payload` (`enc`, `title`,
`body`), `sentAt`, `expiresAt`, and, only for a handoff an agent sent through its key, `agent` (`id`, `name`): the
key's id and name, also after the key was revoked. A connection is
**ready** once the answer to its successful `join` or `hello` has been sent; events SHALL be sent only to ready
connections. Among a recipient's ready connections the server SHALL choose the one that became ready most recently.
It SHALL offer:

- when the handoff is sent and a connection of the recipient is ready;
- when a connection of the recipient becomes ready: every pending handoff not currently offered to another
  open connection, oldest first;
- when the connection a handoff was offered on closes before it was acknowledged: to the recipient's most
  recently ready connection, if any — except that when it closed because a newer connection of the **same
  device** replaced it, the handoff waits for that newer connection to become ready.

A handoff SHALL NOT be offered twice on the same connection. While the server is shutting down it SHALL offer
nothing. Before offering on a connection, the server SHALL check that its device is still not revoked; if it is,
it SHALL NOT offer there, SHALL close that connection with 4004, and SHALL offer to the member's next ready
connection, if any.

#### Scenario: Recipient connected
- **WHEN** Sam's desktop is connected and Alex sends to `sam`
- **THEN** Sam's desktop receives a `handoff.incoming` event for it within a second

#### Scenario: Sender's id for the handoff
- **WHEN** Alex sends to `sam` with `clientId` `c-42`
- **THEN** the `handoff.incoming` event Sam's desktop receives carries `clientId: "c-42"`

#### Scenario: Recipient offline
- **WHEN** Alex sends to `sam` while no device of Sam's is connected, and Sam's desktop connects an hour later
- **THEN** Sam's desktop receives the `handoff.incoming` event after its `hello` answer

#### Scenario: Two devices connected
- **WHEN** Sam's desktop and laptop are both connected, the laptop became ready last, and Alex sends to `sam`
- **THEN** only the laptop receives the event

#### Scenario: Offered device goes away
- **WHEN** the laptop received the event and its connection closes before acknowledging, while the desktop is
  connected
- **THEN** the desktop receives the event

#### Scenario: Offered device reconnects and replaces its old connection
- **WHEN** the laptop received the event, its connection went half-open, and the laptop connects again while
  the desktop is connected
- **THEN** the event is sent to the laptop's new connection after its `hello` answer, and the desktop does
  not receive it

#### Scenario: Shutdown
- **WHEN** the server shuts down while Sam's laptop holds an offer and the desktop is connected
- **THEN** the desktop is not offered it before the connections close

#### Scenario: Device revoked before the sweep noticed
- **WHEN** the admin command line revoked Sam's laptop, the server has not yet closed its connection, and Alex
  sends to `sam` while Sam's desktop is also connected
- **THEN** the laptop receives no `handoff.incoming` and is closed with 4004, and the desktop receives the event

#### Scenario: Handoff from an agent
- **WHEN** Codex sends a handoff through Sam's agent key named "Codex" and Sam's desktop is connected
- **THEN** the desktop's `handoff.incoming` carries `from.handle: "sam"` and `agent: {id: <the key's id>, name: "Codex"}`

#### Scenario: Handoff from a device carries no agent
- **WHEN** Alex's desktop sends to `sam`
- **THEN** Sam's `handoff.incoming` has no `agent` field
