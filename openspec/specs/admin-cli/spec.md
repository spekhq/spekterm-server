# admin-cli Specification

## Purpose
Defines the administrator's command line, the only management interface of the server in v1: the team
name, invites, members and devices.

## Requirements

### Requirement: Admin command line

The server SHALL provide a command line, `spekterm-server-admin`, that works on the server's data directory
and can be run while the server is running. Every command SHALL exit with status 0 on success and non-zero
with a one-line message on standard error on failure. Whoever can run this command is the team's admin; v1
offers no admin operations over the connection.

#### Scenario: Unknown member
- **WHEN** the admin runs `spekterm-server-admin member remove nobody`
- **THEN** it prints that no member `nobody` exists and exits non-zero

#### Scenario: Running alongside the server
- **WHEN** the server is running and the admin creates an invite
- **THEN** the invite is redeemable at once without restarting the server

### Requirement: Team name

`team name` SHALL print the team name, and `team name <name>` SHALL set it, under the naming rules of team
membership.

#### Scenario: Setting the name
- **WHEN** the admin runs `spekterm-server-admin team name "Billing crew"`
- **THEN** devices that authenticate afterwards are told the team name "Billing crew"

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

### Requirement: Listing and cancelling invites

`invite list` SHALL list invites that are still redeemable (not used, not cancelled, not expired) with an
id, kind, member (for device invites), creation time and expiry, but never the code. `invite cancel <id>` SHALL make that invite unredeemable.

#### Scenario: Cancelled invite
- **WHEN** the admin cancels an invite and someone then redeems its code
- **THEN** the join is refused with `INVITE_UNKNOWN`

### Requirement: Listing members and devices

`member list` SHALL list each member who has not been removed, with handle and display name, and under each
member the devices that are not revoked with device id, name, join time and last-seen time, and under each
device its relay grants with grant id, name, creation time and last-used time. Grant secrets are never shown.

#### Scenario: Member with two devices
- **WHEN** `sam` has a home desktop and a work laptop
- **THEN** `member list` shows `sam` with both devices and when each was last seen

#### Scenario: Desktop with a phone grant
- **WHEN** `sam`'s home desktop created a grant named "Pixel 8" that opened a tunnel yesterday
- **THEN** `member list` shows the grant under that desktop with its id, name, creation time and yesterday as its
  last use

### Requirement: Renaming a member

`member rename <handle> <display name>` SHALL change the member's display name, under the naming rules of
team membership, keeping the member id and handle.

#### Scenario: Fixing a typo
- **WHEN** the admin runs `member rename sam "Sam W."`
- **THEN** the member `sam` keeps its id and devices, and devices that authenticate afterwards see the
  display name "Sam W."

### Requirement: Ids that the command line can take

Member, device, invite and agent key ids SHALL never begin with `-`, so that they are never read as command-line options.

#### Scenario: Revoking by id
- **WHEN** the admin copies a device id from `member list` into `device revoke <id>`
- **THEN** the command revokes that device

### Requirement: Removing members and revoking devices

`member remove <handle>` SHALL remove the member and `device revoke <device-id>` SHALL revoke the device,
with the effects that team membership defines.

#### Scenario: Revoking a device
- **WHEN** the admin runs `device revoke <id>` for a connected device
- **THEN** the command succeeds and the device's connection closes within 10 seconds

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

### Requirement: Agent keys

The admin command line SHALL manage agent keys (`agent-access`):

- `agent create <handle> --name <name>` SHALL create a bearer key for that member, who must be on the team, and print
  once: the key's id, its secret, its bearer form `<id>.<secret>` and the MCP address.
- `agent create <handle> --name <name> --oauth (--redirect-uri <uri>)... ` and
  `agent create <handle> --name <name> --chatgpt [--redirect-uri <uri>]...` SHALL create an OAuth client key and print
  once: the key's id as the client id, its secret as the client secret, the MCP address, the authorization and token
  endpoints, and the redirect URIs registered for it. `--chatgpt` SHALL imply `--oauth` and add
  `https://chatgpt.com/connector_platform_oauth_redirect`. An OAuth client key SHALL have at least one redirect URI;
  `--redirect-uri` without `--oauth` or `--chatgpt` SHALL be refused.
- `--name` follows the rules for names (`team-membership`). Each `--redirect-uri` SHALL be an absolute `https` URI,
  or an `http` URI on `127.0.0.1`, `[::1]` or `localhost`, without a fragment. `agent create` SHALL refuse to run
  when `PUBLIC_URL` is not set, naming it.
- `agent list` SHALL print each key that is not revoked: its id, member handle, name, kind, redirect URIs, when it was
  created and when it was last used. It SHALL NOT print secrets.
- `agent revoke <id>` SHALL revoke the key, and SHALL end every authorization code and token issued from it, with
  effect on the next request that uses them.

#### Scenario: Create a key for ChatGPT
- **WHEN** the admin runs `agent create sam --name ChatGPT --chatgpt` with `PUBLIC_URL=wss://team.example.com`
- **THEN** it prints a new client id and secret, `https://team.example.com/mcp`,
  `https://team.example.com/oauth/authorize`, `https://team.example.com/oauth/token`, and
  `https://chatgpt.com/connector_platform_oauth_redirect` as the key's redirect URI

#### Scenario: Create a bearer key for Codex
- **WHEN** the admin runs `agent create sam --name Codex`
- **THEN** it prints a new id, its secret, the bearer form `<id>.<secret>` and the MCP address, and no OAuth endpoints

#### Scenario: Redirect URI on a bearer key
- **WHEN** the admin runs `agent create sam --name X --redirect-uri https://example.com/cb`
- **THEN** it refuses, saying a redirect URI needs `--oauth` or `--chatgpt`

#### Scenario: Invalid name
- **WHEN** the admin runs `agent create sam --name ""`
- **THEN** it refuses and names `--name`

#### Scenario: Unknown member
- **WHEN** the admin runs `agent create nobody --name Codex`
- **THEN** it prints that no member `nobody` exists and exits non-zero

#### Scenario: Redirect URI not allowed
- **WHEN** the admin runs `agent create sam --name X --oauth --redirect-uri http://example.com/cb`
- **THEN** it refuses, saying a redirect URI must be `https` or a loopback `http` address

#### Scenario: Listing does not reveal secrets
- **WHEN** the admin runs `agent list` after creating a key
- **THEN** the key's id, member, name and redirect URIs are listed, and its secret is not

#### Scenario: Revoke while in use
- **WHEN** an agent holds an access token issued from a key and the admin runs `agent revoke` on that key while the
  server is running
- **THEN** the agent's next request to `/mcp` with that token is answered 401
