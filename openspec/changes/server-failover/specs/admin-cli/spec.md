## MODIFIED Requirements

### Requirement: Creating invites

`invite create` SHALL create a new-member invite; `invite create --member <handle>` SHALL create a
new-device invite for that member. `--expires <duration>` (for example `12h`, `7d`) SHALL set the lifetime
within the allowed range. The command SHALL print the invite link once, with its expiry time. It SHALL
refuse to run when the server's public address is not configured, because the link could not tell a client
where to connect, and on a secondary (`team-servers`), saying that invites are created on the primary. When the
server serves TLS itself with a **self-signed** certificate, the link SHALL carry
the certificate's fingerprint (SHA-256 of the leaf certificate in DER, 64 upper-case hex digits) so that the
client pins it. With a certificate issued by a certificate authority, the link SHALL NOT carry a fingerprint,
because pinning a certificate that is renewed every few months would lock every device out at renewal.
`--pin` SHALL force the fingerprint into the link whenever the server serves TLS itself, for a certificate
from a private authority that members' systems do not trust (for example one made with mkcert); it SHALL be
refused when the server does not serve TLS itself. A link created on a primary SHALL NOT name the secondaries: a
device learns of them after joining.

#### Scenario: New-member invite
- **WHEN** the public address is `wss://team.example.com` and the admin runs `invite create`
- **THEN** the command prints a `spekterm://join` link whose server address is `wss://team.example.com`
  and an expiry 7 days ahead

#### Scenario: Self-signed certificate
- **WHEN** the server is configured with a self-signed certificate and the admin runs `invite create`
- **THEN** the link carries `fp` equal to the certificate's SHA-256 fingerprint

#### Scenario: Certificate from an authority
- **WHEN** the server is configured with a certificate issued by a certificate authority
- **THEN** the link carries no `fp`

#### Scenario: Private authority
- **WHEN** the server's certificate was issued by a private authority and the admin runs `invite create --pin`
- **THEN** the link carries `fp` equal to the certificate's SHA-256 fingerprint

#### Scenario: Public address missing
- **WHEN** no public address is configured and the admin runs `invite create`
- **THEN** the command explains that the public address must be set and exits non-zero without creating an
  invite

#### Scenario: Invite on a secondary
- **WHEN** the admin runs `invite create` with `PEER_ROLE=secondary`
- **THEN** the command says invites are created on the primary and exits non-zero without creating an invite

## ADDED Requirements

### Requirement: Peer status

`peer status` SHALL print, for a server with `PEER_ROLE`, its role and the team id. On a primary it SHALL print, for
each configured secondary by number, its address, whether it has linked, the time of the last completed exchange with
it (or that there was none) and the last error of its link with its time (or that there was none). On a secondary it
SHALL print the same for its link to the primary, and whether it has linked. On both it SHALL print how many handoffs
are pending on this server, so that the operator can tell when a secondary that is to be taken away has nothing left
to deliver. Without `PEER_ROLE` it SHALL print that the server has no peers and exit with status 0. It SHALL NOT print
any peer secret.

#### Scenario: Linked secondary
- **WHEN** a secondary exchanged with its primary 20 seconds ago and the admin runs `peer status` there
- **THEN** it prints the role `secondary`, the primary's address, the team id, that it has linked, the time of
  that exchange, and the number of handoffs pending on that secondary

#### Scenario: Primary with one secondary never heard from
- **WHEN** a primary has two secondaries configured, secondary 1 exchanged a minute ago and secondary 2 was never
  started, and the admin runs `peer status` on the primary
- **THEN** it prints secondary 1 as linked with the time of that exchange, and secondary 2 as not linked with no
  exchange completed

### Requirement: Generating a peer secret

`peer secret` SHALL print a new random secret of 32 bytes in base64url, suitable for one secondary's secret (its
`PEER_SECRET` and the primary's `PEER_n_SECRET`), and SHALL need neither the data directory nor any other setting.

#### Scenario: Two secrets
- **WHEN** the admin runs `peer secret` twice
- **THEN** it prints two different 43-character base64url strings

### Requirement: Changes other servers have not heard of yet

With `PEER_ROLE` set, when the last completed exchange with a server this one links to is more than 2 minutes old or
none has completed — on a primary, with any configured secondary; on a secondary, with the primary — `device revoke`,
`member remove`, `member rename` and `team name <name>` SHALL still make the change and exit with status 0, and SHALL
also print which of those servers have not heard of it yet, that they learn of it when they next reach this server,
and that running the same command there applies it now. On a secondary, the note SHALL also say that the other
secondaries learn of the change through the primary.

#### Scenario: Revoking while a secondary cannot be reached
- **WHEN** secondary 2's link has been down for an hour and the admin runs `device revoke <id>` on the primary
- **THEN** the device is revoked on the primary, and the command also prints that secondary 2 has not heard of it
  yet and that running the same command there applies it now

#### Scenario: Revoking on a secondary while the primary is down
- **WHEN** the primary has been unreachable for an hour and the admin runs `device revoke <id>` on secondary 1
- **THEN** the device is revoked on secondary 1, and the command also prints that the primary has not heard of it,
  that the other secondaries learn of it through the primary, and that running the same command on each of them
  applies it now

#### Scenario: Links up
- **WHEN** the last exchange with every server this one links to completed 10 seconds ago and the admin runs
  `device revoke <id>`
- **THEN** the command prints no such note
