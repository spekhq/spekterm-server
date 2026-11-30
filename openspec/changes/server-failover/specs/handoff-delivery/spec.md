## MODIFIED Requirements

### Requirement: Offering to one device at a time

The server SHALL offer each pending handoff to at most one of the recipient's connections at a time, by
sending it a `handoff.incoming` event with `id`, `clientId` (the id the sender chose in `handoff.send`), `from`
(`id`, `handle`, `displayName`), `payload` (`enc`, `title`, `body`), `sentAt` and `expiresAt`. A connection is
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

### Requirement: Expiry

A handoff that is still `pending` 30 days after it was sent SHALL become `expired` and SHALL no longer be
offered. When a member is removed (by the admin, by leaving from their last device, or by a merge of another
server's membership, `team-servers`), every handoff pending for them on this server SHALL become `expired`. Handoffs
a removed member sent and that are still pending SHALL still be delivered, naming the removed member in `from`. The
server SHALL check for overdue handoffs at least once a minute and whenever it is about to offer or record the
acknowledgement of one.

#### Scenario: Thirty days pass
- **WHEN** a handoff to Sam has been pending for 30 days and Sam's desktop then connects
- **THEN** it is not offered, and an acknowledgement of it is answered `HANDOFF_EXPIRED`

#### Scenario: Recipient removed
- **WHEN** the admin removes `sam` while two handoffs are pending for `sam`
- **THEN** both become `expired`
