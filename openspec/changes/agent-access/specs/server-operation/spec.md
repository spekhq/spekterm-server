## MODIFIED Requirements

### Requirement: Configuration from the environment

The server and the admin command line SHALL read their configuration from environment variables: `PORT`
(default `8080`), `DATA_DIR` (default `/data`), `PUBLIC_URL` (the address clients use, `wss://host` or
`wss://host:port`, with no path; a trailing `/` is dropped; no default; `invite create` needs it, and so does a
server with `PEER_ROLE`), `TLS_CERT` / `TLS_KEY` (paths to a PEM certificate chain and key; both or neither),
`HANDOFF_RATE_PER_HOUR` (the most handoffs one member may send in any hour; a whole number from 1 to 10000;
default `30`), `RELAY` (`on` or `off`; default `off`), `RELAY_MAX_TUNNELS` (the most relay tunnels at once; a
whole number from 1 to 1000; default `32`),
`RELAY_KIB_PER_SECOND` (the most KiB per second each direction of a tunnel carries; a whole number from 0 to
1048576, 0 meaning no cap; default `512`), `AGENTS` (`on` or `off`; default `off`; with `on`, `PUBLIC_URL` is
required, `agent-access`), and for a team with more than one server (`team-servers`): `PEER_ROLE`
(`primary` or `secondary`; unset means a single server); on a secondary, `PEER_URL` (the primary's address, in the
form of `PUBLIC_URL` and different from it), `PEER_FP` (optional: the primary's certificate fingerprint, 64
hexadecimal digits, compared case-insensitively) and `PEER_SECRET` (the secret the primary holds for this secondary,
at least 32 characters, no white space); on a primary, for each secondary `n` numbered from 1 to at most 8 without
gaps, `PEER_n_URL`, `PEER_n_FP` and `PEER_n_SECRET` with the same forms, every `PEER_n_URL` different from the others
and from `PUBLIC_URL`, and every `PEER_n_SECRET` different from the others. A secondary SHALL require `PEER_URL` and
`PEER_SECRET` and refuse `PEER_n_*`; a primary SHALL require `PEER_1_URL` and `PEER_1_SECRET`, require `PEER_n_SECRET`
for every `PEER_n_URL` and the reverse, refuse a `PEER_n_FP` without its `PEER_n_URL`, and refuse `PEER_URL`, `PEER_FP` and `PEER_SECRET`; without `PEER_ROLE` every
`PEER_*` variable SHALL be refused. An invalid value SHALL stop the server at startup with a message
naming the variable. The certificate is read at startup; replacing it takes effect on restart.

#### Scenario: Only one TLS variable
- **WHEN** `TLS_CERT` is set and `TLS_KEY` is not
- **THEN** the server refuses to start and names the missing variable

#### Scenario: Public address with a path
- **WHEN** `PUBLIC_URL` is `wss://example.com/team`
- **THEN** the server refuses to start, saying the address must not carry a path

#### Scenario: Public address not wss
- **WHEN** `PUBLIC_URL` is `http://team.example.com`
- **THEN** the server refuses to start, saying the address must start with `wss://`

#### Scenario: Invalid rate
- **WHEN** `HANDOFF_RATE_PER_HOUR` is `0` or `many`
- **THEN** the server refuses to start and names `HANDOFF_RATE_PER_HOUR`

#### Scenario: Invalid relay setting
- **WHEN** `RELAY` is `yes`, or `RELAY_MAX_TUNNELS` is `0`
- **THEN** the server refuses to start and names the variable

#### Scenario: Peer without a secret
- **WHEN** `PEER_ROLE` is `secondary` and `PEER_SECRET` is not set
- **THEN** the server refuses to start and names `PEER_SECRET`

#### Scenario: Gap in the secondaries
- **WHEN** `PEER_ROLE` is `primary` and `PEER_1_*` and `PEER_3_*` are set but not `PEER_2_*`
- **THEN** the server refuses to start and names `PEER_3_URL`

#### Scenario: Two secondaries with one secret
- **WHEN** `PEER_1_SECRET` equals `PEER_2_SECRET`
- **THEN** the server refuses to start and names `PEER_2_SECRET`

#### Scenario: Ninth secondary
- **WHEN** `PEER_9_URL` is set
- **THEN** the server refuses to start and names `PEER_9_URL`

#### Scenario: Secondary settings on the primary
- **WHEN** `PEER_ROLE` is `primary` and `PEER_URL` is set
- **THEN** the server refuses to start and names `PEER_URL`

#### Scenario: Peer settings without a role
- **WHEN** `PEER_URL` is set and `PEER_ROLE` is not
- **THEN** the server refuses to start and names `PEER_ROLE`

#### Scenario: Peer without a public address
- **WHEN** `PEER_ROLE` is `primary` and `PUBLIC_URL` is not set
- **THEN** the server refuses to start and names `PUBLIC_URL`

#### Scenario: Peer is itself
- **WHEN** on a secondary `PEER_URL` equals `PUBLIC_URL`
- **THEN** the server refuses to start and names `PEER_URL`

#### Scenario: Agents without a public address
- **WHEN** `AGENTS` is `on` and `PUBLIC_URL` is not set
- **THEN** the server refuses to start and names `PUBLIC_URL`

#### Scenario: Invalid agents setting
- **WHEN** `AGENTS` is `yes`
- **THEN** the server refuses to start and names `AGENTS`

### Requirement: Secrets stay out of logs

The server and the admin command line SHALL NOT write credentials, invite codes, agent key secrets, OAuth
authorization codes, access tokens or refresh tokens to logs. The invite link printed by `invite create` is the only
place an invite code appears, and the output of `agent create` the only place an agent key's secret appears.

#### Scenario: Join logged
- **WHEN** a device joins
- **THEN** the log line names the member and device but contains neither the invite code nor the credential

#### Scenario: Agent call logged
- **WHEN** an agent calls `hand_off` with an access token
- **THEN** the log line names the key's id, the tool and the handoff id, and contains neither the token, the key's
  secret, nor the handoff's title or body

### Requirement: No outbound connections

The server SHALL NOT open any network connection of its own (TCP, UDP or DNS lookups), with one exception: each
secondary (`team-servers`) SHALL open its peer link to the host and port of `PEER_URL`, including the DNS lookup of
that host, and nothing else. A primary and a single server only accept connections; both legs of a relay tunnel and
every peer link are connections a primary accepts.

#### Scenario: No socket opened by the server
- **WHEN** a test exercises every operation, a relay tunnel from open to close, every admin command, and with
  `AGENTS=on` an OAuth authorization and token exchange and every MCP tool, while
  observing every client socket the process opens, on a single server and on a primary with two linked secondaries
- **THEN** the server process opened none

#### Scenario: Secondary opens only its peer link
- **WHEN** the same test runs against a secondary
- **THEN** the only sockets the secondary opened go to `PEER_URL`'s host and port

#### Scenario: Running without network egress
- **WHEN** the server runs in a container with outbound traffic blocked
- **THEN** every feature works, except that a secondary cannot reach its primary

### Requirement: Health check

The server SHALL answer `GET /healthz` with HTTP 200 while a query on one of its own tables succeeds, and
with HTTP 503 when it fails. With `AGENTS` on, the paths of `agent-access` (`/mcp`, `/oauth/authorize`, `/oauth/token` and the
`/.well-known/` metadata documents) SHALL be answered as that capability says. Any other plain HTTP request SHALL be
answered with HTTP 404.

#### Scenario: Healthy
- **WHEN** a container health check requests `/healthz` on a running server
- **THEN** it receives HTTP 200

#### Scenario: Unknown path with agents on
- **WHEN** `AGENTS` is `on` and a client requests `/oauth/register`
- **THEN** it receives HTTP 404

### Requirement: Graceful shutdown

On SIGTERM or SIGINT the server SHALL stop accepting connections, close open connections with close code
1001, answer any new HTTP request with 503 and `Connection: close`, let the HTTP requests already being served
finish for at most 5 seconds, and close the database only after they finished or that time ran out, before exiting.

#### Scenario: Container stop
- **WHEN** the container is stopped while devices are connected
- **THEN** each device's connection is closed with code 1001 and the process exits with status 0

#### Scenario: Stopped during an agent's request
- **WHEN** the server is stopped while an agent's `hand_off` request is being served
- **THEN** that request is answered or its connection closed before the database is closed, and the process exits
  with status 0 without an error about a closed database
