# agent-access Specification

## Purpose
Lets an agent outside spekterm (ChatGPT, Codex, Grok and other MCP clients) reach the team's server over MCP with a
key the admin issued to one member, hand work to that member's own spekterm, and learn what happened to it.

## Requirements

### Requirement: Agents are the operator's choice

The server SHALL serve the MCP endpoint, the OAuth endpoints and their metadata only when `AGENTS` is `on`. With
`AGENTS` `off`, a request to any of their paths SHALL be answered 404, exactly as a request to an unknown path.

#### Scenario: Off by default
- **WHEN** the server runs without `AGENTS` and a client POSTs to `/mcp`
- **THEN** the answer is 404

#### Scenario: Metadata hidden when off
- **WHEN** `AGENTS` is `off` and a client requests `/.well-known/oauth-authorization-server`
- **THEN** the answer is 404

### Requirement: Agent keys

An agent key SHALL belong to one member and one named agent, and SHALL be stored with a SHA-256 of its secret only.
A key SHALL be of one of two kinds, fixed when it is created: a **bearer key**, whose secret is presented on `/mcp`
directly and which has no redirect URIs, or an **OAuth client key**, which has at least one redirect URI and whose
secret is accepted only at the token endpoint, never on `/mcp`.
It SHALL be usable only while it is not revoked and its member has not been removed from the team, including a
removal this server learned from another of the team's servers. A key SHALL belong to the server that issued it:
it SHALL NOT be part of the membership the team's servers exchange (`team-servers`), and another server SHALL
refuse it.

#### Scenario: Member removed
- **WHEN** Sam has an agent key and the admin removes Sam from the team
- **THEN** a request to `/mcp` with that key is answered 401

#### Scenario: OAuth client secret used as a bearer key
- **WHEN** a request to `/mcp` carries `Bearer <id>.<secret>` of an OAuth client key
- **THEN** the answer is 401

#### Scenario: Key from another server
- **WHEN** a key issued on the primary is presented to a secondary of the same team
- **THEN** the secondary answers 401

### Requirement: The MCP endpoint

The server SHALL accept MCP requests by POST at `/mcp` using the Streamable HTTP transport, both in the 2026-07-28
revision (stateless, `server/discover`, no session) and from clients that open with the 2025 `initialize`
handshake. Every answer SHALL be a complete `application/json` body or `202 Accepted` for a notification, never a
stream, in both eras. It SHALL NOT issue `Mcp-Session-Id`. It SHALL NOT announce that its tool list changes, and SHALL
answer a `subscriptions/listen` request with a JSON-RPC "method not found" error at once, keeping no request open. A
request whose `Accept` header names none of `application/json`, `application/*` and `*/*` SHALL be answered 406; a
request without `Accept` SHALL be served, in both eras. A GET or DELETE at `/mcp` SHALL be answered 405. A request body larger
than 256 KiB SHALL be answered 413. A request whose `Origin` header is present and differs from the server's own
origin (the scheme `https` with `PUBLIC_URL`'s host and port) SHALL be answered 403 and logged, with the origin only
when it parses as a URL equal to its own origin, cut to 200 characters.

#### Scenario: Current protocol
- **WHEN** an authenticated client sends `server/discover` with protocol version `2026-07-28`
- **THEN** the answer lists the server's tools capability, with `listChanged` not `true`, and the supported protocol
  versions

#### Scenario: Earlier protocol
- **WHEN** an authenticated client opens with `initialize` at protocol version `2025-06-18`, then lists and calls tools
- **THEN** each request is answered with `Content-Type: application/json`, the notification with 202, the
  `initialize` answer's `tools.listChanged` is not `true`, and no `Mcp-Session-Id` is returned

#### Scenario: Earlier protocol accepting JSON only
- **WHEN** an authenticated client opens with `initialize` at protocol version `2025-06-18` and `Accept: application/json`
- **THEN** it is answered 200 with `Content-Type: application/json`

#### Scenario: Subscription asked for
- **WHEN** an authenticated client sends `subscriptions/listen`
- **THEN** it receives a JSON-RPC error with code -32601 in an `application/json` answer, and no stream is opened

#### Scenario: Stream asked for
- **WHEN** a client sends GET `/mcp`
- **THEN** the answer is 405

#### Scenario: Foreign origin
- **WHEN** a request to `/mcp` carries `Origin: https://evil.example`
- **THEN** the answer is 403 and nothing is called

### Requirement: Authenticating to the MCP endpoint

A request to `/mcp` SHALL carry `Authorization: Bearer <value>`, where the value is either a bearer key in its bearer
form `<id>.<secret>`, or an access token issued for the MCP address (`<issuer>/mcp`) and not expired or revoked. Both
SHALL identify the key and its member. A request without a valid value SHALL be answered 401 with
`WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource/mcp"`, no sooner than one
second after it arrived. A credential in the query string SHALL be ignored. Each successful use SHALL update the key's
last use.

#### Scenario: Bearer key
- **WHEN** Codex sends `tools/list` with `Authorization: Bearer <id>.<secret>` of a valid key
- **THEN** the tools are listed

#### Scenario: Wrong secret
- **WHEN** a request carries a key's id with a wrong secret
- **THEN** the answer is 401 with the `WWW-Authenticate` header, after at least one second

#### Scenario: Token in the query
- **WHEN** a request carries a valid access token only as `?access_token=…`
- **THEN** the answer is 401

### Requirement: Discovery metadata

With `AGENTS` on, the server SHALL answer GET `/.well-known/oauth-protected-resource/mcp` and
`/.well-known/oauth-protected-resource` with Protected Resource Metadata (RFC 9728): `resource` the MCP address,
`authorization_servers` the issuer, `scopes_supported` `["handoff"]`, `bearer_methods_supported` `["header"]`. It
SHALL answer GET `/.well-known/oauth-authorization-server` with Authorization Server Metadata (RFC 8414): `issuer`,
`authorization_endpoint` (`<issuer>/oauth/authorize`), `token_endpoint` (`<issuer>/oauth/token`),
`response_types_supported` `["code"]`, `grant_types_supported` `["authorization_code", "refresh_token"]`,
`code_challenge_methods_supported` `["S256"]`, `token_endpoint_auth_methods_supported`
`["client_secret_basic", "client_secret_post"]`, `scopes_supported` `["handoff"]` and
`authorization_response_iss_parameter_supported` `true`, and SHALL NOT advertise a registration endpoint. The issuer
SHALL be `PUBLIC_URL` with `wss` replaced by `https`, whatever address the request arrived on.

#### Scenario: Behind a reverse proxy
- **WHEN** `PUBLIC_URL` is `wss://team.example.com`, the server listens on plain HTTP port 8080 behind a proxy, and a
  client requests the authorization server metadata
- **THEN** `issuer` is `https://team.example.com` and `token_endpoint` is `https://team.example.com/oauth/token`

### Requirement: Authorization endpoint

A GET to `/oauth/authorize` SHALL require `response_type=code`, a `client_id` naming a usable OAuth client key, a
`redirect_uri` registered for that key, a `code_challenge` with `code_challenge_method=S256`, a `resource` that is absent or equals
the MCP address, and a `scope` that is absent or `handoff`. A registered loopback redirect URI (`http` on
`127.0.0.1`, `[::1]` or `localhost`) SHALL match a request that differs from it only in its port; every other
redirect URI SHALL match exactly. When the client or the redirect URI is invalid, the server SHALL answer with an
error page and SHALL NOT redirect. When anything else is invalid, it SHALL redirect with the OAuth error, `state` and
`iss`. Otherwise it SHALL answer with a page naming the key's agent, its member's display name and the redirect URI's
host, with an Allow and a Deny button that POST a single-use form token bound to the request. Allow SHALL redirect
with a new authorization code bound to the redirect URI exactly as the request gave it (with its port), `state` and
`iss` (the issuer); Deny SHALL redirect with `error=access_denied`, `state` and `iss`. Form tokens SHALL be held in
memory only, expire after 10 minutes, and at most 1,000 SHALL be outstanding, the oldest dropped first. Its pages SHALL be sent with `Content-Security-Policy: frame-ancestors 'none'`,
`X-Frame-Options: DENY` and `Cache-Control: no-store`.

#### Scenario: ChatGPT connects
- **WHEN** ChatGPT opens `/oauth/authorize` with Sam's ChatGPT key as `client_id`, its registered redirect URI, an
  S256 challenge and `resource=https://team.example.com/mcp`, and the user presses Allow
- **THEN** the browser is redirected to the redirect URI with `code`, the same `state` and
  `iss=https://team.example.com`

#### Scenario: Unregistered redirect
- **WHEN** a request names a valid key and a redirect URI not registered for it
- **THEN** the server shows an error page and does not redirect

#### Scenario: Plain challenge
- **WHEN** a request uses `code_challenge_method=plain`
- **THEN** the browser is redirected with `error=invalid_request`

#### Scenario: Loopback on another port
- **WHEN** a key registered `http://127.0.0.1/callback` and Codex asks with `http://127.0.0.1:53121/callback`
- **THEN** the consent page is shown

#### Scenario: Form token reused
- **WHEN** the Allow form is submitted a second time with the same form token
- **THEN** no second code is issued

### Requirement: Token endpoint

A POST to `/oauth/token` SHALL authenticate the client by `client_secret_basic` or `client_secret_post` as a usable
OAuth client key, and SHALL answer RFC 6749 errors as JSON with HTTP 400, or 401 for `invalid_client` (with
`WWW-Authenticate: Basic` when the client tried Basic authentication). Every answer SHALL carry
`Cache-Control: no-store` and `Pragma: no-cache`.

- `grant_type=authorization_code` SHALL require a code issued to this key, not expired (60 seconds) and not used
  before, the same `redirect_uri` the code was issued for, port included, a `code_verifier` whose S256 matches the challenge, and a `resource` that is absent
  or equals the code's. It SHALL answer `access_token`, `token_type: "Bearer"`, `expires_in` (3600),
  `refresh_token` and `scope: "handoff"`. A second use of a code SHALL be refused with `invalid_grant` and SHALL revoke
  every token issued from it.
- `grant_type=refresh_token` SHALL require a refresh token issued to this key, not expired (30 days after it was
  issued) and not used before, and SHALL answer a new access token and a new refresh token. A refresh token used a
  second time SHALL be refused with `invalid_grant` and SHALL revoke every token descending from the same code, with
no grace period.

Access tokens, refresh tokens and codes SHALL be stored only as SHA-256 hashes.

#### Scenario: Exchange a code
- **WHEN** ChatGPT posts the code, its verifier and its redirect URI with the key's id and secret
- **THEN** it receives an access token valid for an hour and a refresh token, with `Cache-Control: no-store`, and
  `/mcp` accepts the access token

#### Scenario: Wrong verifier
- **WHEN** the code is posted with a verifier that does not match
- **THEN** the answer is `invalid_grant` and no token is issued

#### Scenario: Refresh rotates
- **WHEN** ChatGPT uses a refresh token
- **THEN** it receives a new pair, and the old refresh token is refused afterwards

#### Scenario: Stolen refresh token replayed
- **WHEN** a refresh token that was already used is presented again
- **THEN** the answer is `invalid_grant`, and the access and refresh tokens issued from the same code stop working

### Requirement: Handing off from an agent

The tool `hand_off` SHALL take `title` (at most 200 UTF-16 code units), `body` (at most 20,000) and an optional
`clientId` (1–64 of `A`–`Z`, `a`–`z`, `0`–`9`, `_`, `-`), and SHALL send a handoff from the key's member to that same
member, with the limits, well-formed text check and hourly rate of `handoff-delivery`. The limits, the well-formed
check and the `clientId` format SHALL be checked by the tool itself, so that each refusal carries its code and the
tool's own field name (`title`, `body`, `clientId`); an argument of the wrong type MAY instead be refused by the
protocol's input validation, without a code. It SHALL answer `id`,
`status`, `sentAt`, `expiresAt` and `duplicate`. A call repeating an earlier call's `clientId` through the same key
with the same title and body SHALL answer that handoff with `duplicate: true`; with a different title or body it SHALL
be refused with `HANDOFF_ID_REUSED`. The same `clientId` from a different key, or chosen by one of the member's
devices, SHALL NOT refer to the same handoff. Without `clientId`, every call SHALL send a new handoff. Refusals SHALL
be tool results marked as errors carrying the code (`BAD_PARAMS` with the field and limit, `RATE_LIMITED` with
`retryAt`, `HANDOFF_ID_REUSED`).

#### Scenario: Hand off
- **WHEN** ChatGPT calls `hand_off` with a title and a 5,000-character body through Sam's key
- **THEN** the answer carries a new `id` and `status: "pending"`, and Sam's connected desktop receives it as
  `handoff.incoming` with `agent` naming the key

#### Scenario: Too long
- **WHEN** the body has 20,001 UTF-16 code units
- **THEN** the tool result is an error with `BAD_PARAMS`, field `body` and limit 20000, and nothing is stored

#### Scenario: Bad clientId
- **WHEN** `clientId` is `-x`
- **THEN** the tool result is an error with `BAD_PARAMS` and field `clientId`

#### Scenario: Resend after a lost answer
- **WHEN** Codex calls `hand_off` twice with `clientId` `fix-42` and the same text
- **THEN** both answers carry the same `id`, the second with `duplicate: true`

#### Scenario: Agent cannot see a desktop's handoff by guessing its clientId
- **WHEN** Sam's desktop sent a handoff with `clientId` `c1`, and Sam's agent calls `hand_off` with `clientId` `c1`
- **THEN** a new handoff is sent, and the answer reveals nothing about the desktop's

### Requirement: What an agent sees

The tool `get_handoff` SHALL take an `id` and answer, for a handoff sent through the same key: `id`, `status`,
`sentAt`, `expiresAt`, `changedAt`, `deliveredAt` once delivered, `reports` when `done`, `report` (the latest report)
when `done`, and `reason` when `declined` with a reason, while the server still keeps that text (`handoff-status`).
For an id that does not exist or was sent through another key or by a device, it SHALL answer the same error,
`HANDOFF_UNKNOWN`. The tool `list_handoffs` SHALL answer the 20 most recent handoffs sent through the same key, newest
first, each with `id`, `status`, `sentAt` and `changedAt`. Neither SHALL return a handoff's title or body.
`get_handoff` and `list_handoffs` SHALL be marked read-only in their tool annotations, and `hand_off` SHALL NOT.

#### Scenario: The report comes back
- **WHEN** Sam's desktop reports `done` with report R for a handoff Sam's ChatGPT key sent, and ChatGPT calls
  `get_handoff` with its id
- **THEN** the answer carries `status: "done"`, `reports: 1` and `report` R

#### Scenario: Another key's handoff
- **WHEN** Sam's Codex key calls `get_handoff` with the id of a handoff sent through Sam's ChatGPT key
- **THEN** the answer is the error `HANDOFF_UNKNOWN`, the same as for an id that does not exist

#### Scenario: Listing
- **WHEN** a key sent 25 handoffs and calls `list_handoffs`
- **THEN** the 20 most recent are listed, newest first, without titles
