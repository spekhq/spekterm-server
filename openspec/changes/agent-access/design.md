## Context

See proposal.md for why. The facts that shape the approach:

- **The server's clients are devices.** A device joins with an invite, authenticates on `/connect` with its secret
  (stored as a SHA-256), and is the only kind of sender: `handoffs.sender_device_id` is `NOT NULL`, every
  `StatusRecord` names its `sentFrom` device, and `handoff.send` refuses the sender's own handle
  (`RECIPIENT_IS_SELF`, `src/handoffs.ts`). The HTTP server answers `/healthz` and 404 for everything else; the
  WebSocket paths are `/connect`, `/relay`, `/peer` (`src/server.ts`).
- **The server opens no connection of its own** except a secondary's peer link (`server-operation`, "No outbound
  connections"), and a test watches every socket the process opens.
- **The receiving desktop already treats a server-delivered handoff as third-party text**: acceptance gate, folder
  choice, prompt filled in and never sent (PRD §7.2). spekterm's `teammate-inbox.ts` has no rule that drops a
  handoff whose `from` is the device's own member (read on 2026-12-10, not run).
- **MCP changed shape in 2026.** The 2026-07-28 revision made Streamable HTTP stateless: no `initialize`, no
  `Mcp-Session-Id`, no GET stream, a required `server/discover`, `MCP-Protocol-Version` / `Mcp-Method` headers on
  every POST. Clients in use today still open with the 2025 `initialize` handshake. Its authorization part: the
  server publishes Protected Resource Metadata (RFC 9728) and validates the token's audience; the authorization
  server publishes RFC 8414 metadata, requires PKCE S256, SHOULD send RFC 9207 `iss`, MUST rotate refresh tokens of
  public clients, and MUST match redirect URIs exactly. Client registration: pre-registered credentials first, then
  Client ID Metadata Documents (the server fetches the `client_id` URL), then Dynamic Client Registration
  (deprecated).
- **What the named agents can present** (their documentation, read 2026-12-10):
  - **ChatGPT** speaks only OAuth (or no authentication). It uses static client credentials when they are given,
    otherwise CIMD or DCR. With `iss` supported, its redirect URI is the stable
    `https://chatgpt.com/connector_platform_oauth_redirect`.
  - **Codex** sends a bearer token from an environment variable (`bearer_token_env_var`), or runs OAuth with a
    configured client id and secret and a loopback redirect on a random port.
  - **Grok** (xAI API) sends an `authorization` value it is given.
  - **Muse Code** reads MCP servers from its settings file. Whether it can send headers was not confirmed. Muse's
    hosted personal agent reportedly connects through OAuth, but this was not confirmed either.

## Goals / Non-Goals

**Goals:**

- An agent that can reach the server over HTTPS hands work to its member's spekterm and later learns what happened,
  including the report.
- Authentication that works with what each agent can present: a header, or MCP OAuth with pre-registered
  credentials.
- Nothing changes for a server whose operator does not turn agents on, nor for any client of `/connect`.
- The server still opens no connection of its own.

**Non-Goals:**

- An agent sending to a teammate. That would skip the sender's confirmation (PRD §7.3), and the maintainer's
  scenario does not need it.
- An agent reading or controlling a desktop: sessions, OpenSpec, terminals. The server would have to forward
  requests to a desktop that is mostly not connected. This is a different trust question (PRD §7.1).
- Members issuing their own keys from spekterm. Keys come from the admin command line, as invites do (D1).
- Dynamic Client Registration and Client ID Metadata Documents (D6).
- Agent keys failing over between the team's servers (D2).

## Decisions

### D1. An agent key per member and agent, issued by the admin command line

`spekterm-server-admin agent create <handle> --name <name>` creates a **bearer key**; with `--oauth --redirect-uri
<uri>...` or `--chatgpt` it creates an **OAuth client key** instead (D6). Either is printed once with what the agent
needs: the bearer form `<id>.<secret>` and the MCP address, or the client id and secret, the MCP address and the
OAuth endpoints.
`agent list` shows each key's member, name, kind, redirect URIs, creation and last use. `agent revoke <id>` ends a key and
every token issued from it.

- **Why the command line.** It already issues the other credential that grants access (invites), it needs no
  protocol operation, and the maintainer, the first user, runs the server. In a team where the operator is someone
  else, the member asks the operator for a key, as they ask for a device invite today.
- **Considered:** a `/connect` operation that lets a desktop issue keys for its own member. This is better for teams,
  but it needs a desktop change and a new operation in protocol v1. It is left for later, and nothing here prevents
  it.
- **Considered:** a sign-in page where the member proves who they are. The server has no web accounts, and adding
  them is the web interface PRD §4 rules out.
- **`--chatgpt`** implies `--oauth` and adds ChatGPT's stable redirect URI, so the operator does not have to copy it.

### D2. Keys belong to the server that issued them

Keys, codes and tokens are not part of the membership that the team's servers exchange (`team-servers`). An agent is
configured with one address, so failover would buy it nothing unless the agent tried several, and none of the named
agents does. Leaving keys out also leaves the peer protocol and its merge rules alone. A key works only while its
member is on the team: every use checks that the member has not been removed, so a removal learned from another
server ends the key too.

### D3. The MCP layer is the official server SDK, `@modelcontextprotocol/server`, pinned

The SDK (2.5.0) serves each HTTP request from a fresh server instance, works on standard `Request`/`Response`
objects, and passes `authInfo` through to the factory and to each tool, which is where the key's identity enters the
tools. **How it is assembled** (measured by the review, 2026-12-10, calling the handler directly):

- `createMcpHandler`'s own fallback for 2025 clients answers with SSE, even with `responseMode: 'json'`, which
  reaches only 2026-07-28 traffic. The current clients are 2025-era. So each request is split with the SDK's
  `isLegacyRequest`. A 2025 request goes to a fresh `WebStandardStreamableHTTPServerTransport` with
  `sessionIdGenerator: undefined` and `enableJsonResponse: true`, closed after the request. A 2026-07-28 request
  goes to `createMcpHandler(factory, { legacy: 'reject', responseMode: 'json' })`. Measured: `initialize`,
  `tools/list` and `tools/call` answer `application/json`, and a notification answers 202.
- `subscriptions/listen` streams on the 2026-07-28 path whatever the response mode, so the server refuses it before
  the handler with a JSON-RPC "method not found", and no request is ever held open. (The 2025 transport already
  answers it so.)
- `McpServer.registerTool` sets `tools.listChanged` to `true` unless it was set already (measured), so each instance
  is constructed with `capabilities: { tools: { listChanged: false } }`.
- The 2025 transport answers 406 unless `Accept` names both `application/json` and `text/event-stream` (measured),
  while the 2026-07-28 path needs only `application/json`. The server makes its own `Accept` check (D4) and then hands
  a 2025 request on with `Accept: application/json, text/event-stream`, which is safe because that transport never
  streams with `enableJsonResponse`. Clients of both eras then need only `application/json`.
- The SDK logs to `console` by default. The server's own `logger`, which writes fixed messages without request
  content (D15), is given both to `createMcpHandler` and to every `McpServer` the factory builds, and its `onerror`
  is set on the 2025 transport and on each server. Its dependencies are `@modelcontextprotocol/core`, `zod` and `@opentelemetry/api` (the
API only, which does nothing unless an OpenTelemetry SDK is registered, and none is).

- **Why a dependency, against the "minimal dependencies" rule.** Two incompatible protocol eras are in use at once,
  and the transport is still changing. A hand-written implementation would make this repository the owner of
  version negotiation, `server/discover`, result caching fields and the legacy fallback, and every client's next
  revision would break it. The SDK is maintained by the protocol's authors. Only this module imports it.
- **Considered:** the 1.x SDK (`@modelcontextprotocol/sdk` 1.32). It stops at 2025-11-25 and pulls in express, hono,
  cors and about fourteen more packages.
- **Considered:** hand-written JSON-RPC. Rejected for the reasons above.
- **Pinned exactly** (no caret): 2.x is weeks old. Interoperability is tested with the official client package in
  both eras, asserting the content type (tasks). `zod` is also listed as a direct dependency, at the version the SDK
  requires, because the tool schemas import it.

The OAuth authorization server is hand-written (D6). It is a small, fixed part of OAuth, and it must fit this server's
credential model rather than a library's.

### D4. Routes on the existing HTTP server, gated by `AGENTS`

| Path | Method | Answer |
|---|---|---|
| `/mcp` | POST | the MCP handler, after authentication (D7) |
| `/mcp` | GET, DELETE | 405 |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/mcp` | GET | Protected Resource Metadata |
| `/.well-known/oauth-authorization-server` | GET | Authorization Server Metadata |
| `/oauth/authorize` | GET, POST | the consent page and its answer (D6) |
| `/oauth/token` | POST | the token endpoint (D6) |

With `AGENTS=off`, every one of these paths answers 404, exactly as today. Request bodies are capped at 256 KiB, the
same as a `/connect` frame: a 20,000-character body escaped in JSON fits easily. A larger body is answered 413, and
the server stops reading it. A small adapter converts between Node's request and response and the standard objects.
No response is streamed (D3): every answer is a whole JSON body, so proxies that buffer do not matter. A request
whose `Accept` names neither `application/json` nor `application/*` nor `*/*` is answered 406; an absent `Accept`
counts as `*/*`.

### D5. Addresses come from `PUBLIC_URL`

The issuer is `PUBLIC_URL` with `wss` changed to `https` (`wss://team.example.com` → `https://team.example.com`).
The resource, which is also the MCP address, is the issuer followed by `/mcp`. Behind a reverse proxy the server sees
plain HTTP and its own port, so it never derives these from the request. This is why `AGENTS=on` requires
`PUBLIC_URL`.

### D6. OAuth: authorization code with PKCE, pre-registered clients only

- **The client is an OAuth client key.** `client_id` is the key's id and `client_secret` its secret. The token
  endpoint accepts `client_secret_basic` and `client_secret_post`. **That secret is never accepted on `/mcp`**: if it
  were, the secret stored in ChatGPT would be a permanent bearer key, and one-hour access tokens, rotation and
  revocation of a replayed refresh token would bind no one who holds it (review S3). A key is either a bearer key or
  an OAuth client key, fixed when it is created.
- **No DCR, no CIMD.** CIMD would make the server fetch a URL that the client names, which is a new outbound
  connection and an SSRF surface. DCR is deprecated, and it would let anyone on the internet create rows in the
  database. Both named OAuth clients accept static credentials.
- **The consent page.** A GET to `/oauth/authorize` checks `response_type=code`, the client, the redirect URI,
  `code_challenge` with `S256`, `resource` (if present, it must be the MCP address) and `scope` (absent, or
  `handoff`). It then shows one page: the agent's name, the member's display name, the redirect host and two buttons.
  Allow redirects with `code`, `state` and `iss`; Deny redirects with `error=access_denied`. An invalid client or
  redirect URI gets an error page and no redirect. The page carries a one-time form token bound to the request, and
  `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options: DENY` and `Cache-Control: no-store`. Form
  tokens live in memory only, for 10 minutes, at most 1,000 at a time with the oldest dropped first. Anyone who knows a
  client id can ask for them, so they must not reach the database.
- **Why no sign-in.** The code is worth something only to whoever holds the client secret, and it goes only to a
  redirect URI registered for that key. Someone who opens the page and presses Allow without the secret gets
  nothing. The page is there so that the person granting access sees which agent and which member it is for.
- **Redirect URIs** match exactly, except for loopback addresses (`http://127.0.0.1`, `http://[::1]`,
  `http://localhost`), where the port is ignored (RFC 8252 §7.3), because Codex picks a random port.
- **Codes** are single-use and live 60 seconds. They are bound to the key, the redirect URI exactly as the request
  gave it (port included, so the loopback rule applies only at the authorization endpoint), the challenge and the
  resource. A second use of a code revokes the tokens issued from it.
- **Tokens** are opaque random strings stored as SHA-256. An access token lives one hour; a refresh token lives 30
  days and is rotated on every use. A refresh token used a second time revokes its whole family (every token that
  descends from the same code), with no grace period. A client that loses a refresh answer, or refreshes twice
  at once, must connect again. The documentation says so. Revoking the key deletes them all. Token answers carry
  `Cache-Control: no-store` and `Pragma: no-cache`, and `invalid_client` after Basic authentication carries
  `WWW-Authenticate: Basic` (RFC 6749 §5). Every token carries the resource it was issued
  for, and `/mcp` accepts only tokens for its own resource.
- **Metadata** advertises: issuer; the two endpoints; `response_types_supported: ["code"]`;
  `grant_types_supported: ["authorization_code", "refresh_token"]`; `code_challenge_methods_supported: ["S256"]`;
  `token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"]`;
  `scopes_supported: ["handoff"]`; `authorization_response_iss_parameter_supported: true`. It has no
  `registration_endpoint`.
- **Both Protected Resource Metadata paths name the MCP address as `resource`.** RFC 9728 §3.3 ties the document at
  the root path to the origin. MCP clients, however, compare `resource` with the server URL they connect to, which is
  `/mcp`, and ChatGPT's documentation reads the root path. The 401 names the path form. If a client rejects the root
  document, the fix is to drop that path.

### D7. Two ways to authenticate on `/mcp`

`Authorization: Bearer <value>`, where the value is either a bearer key in its bearer form (`<id>.<secret>`) or an
access token. Both resolve to the same identity: the key and its member. The key is looked up by id and its secret compared
by hash, with a constant-time compare. A missing or invalid credential is answered 401 with
`WWW-Authenticate: Bearer resource_metadata="<issuer>/.well-known/oauth-protected-resource/mcp"`. The answer comes
after one second, as a failed `/connect` authentication does, which slows guessing. Credentials in the query string
are never read.

### D8. `Origin`

If a POST to `/mcp` carries an `Origin` other than the issuer's, the answer is 403, as the transport requires. The
agents named here call from their own servers or processes, which are expected not to send `Origin`. This is
unconfirmed for every one of them, and tasks 9.1 and 9.2 check it. The 403 is logged with the
origin, so a real client that does send one shows up rather than failing silently (see Risks). The origin is logged
only when it parses as a URL that is its own origin, cut to 200 characters; anything else is logged as
`invalid origin`, because the header is an attacker's to fill (D15).

### D9. Three tools

- **`hand_off`** `{ title, body, clientId? }` → `{ id, status, sentAt, expiresAt, duplicate }`. The input schema
  declares types only. Limits, the well-formed UTF-16 check and the `clientId` format are checked in the handler,
  with `handoff.send`'s rules, and reported under the tool's own field names (`title`, `body`, `clientId`, not
  `payload.body`). A length or format rule in the schema would be refused by the SDK first, with no code (measured
  by the review). A wrong type is still refused by the SDK without a code, which the spec allows. The tool description tells the agent three things:
  the handoff goes to its member's spekterm inbox; the member reads it before anything runs; and it should be written
  as a brief for a coding agent working in one of the member's repositories.
- **`get_handoff`** `{ id }` → `{ id, status, sentAt, expiresAt, changedAt, deliveredAt?, reports?, report?, reason? }`.
  `report` is the latest `done` text, and `reason` a decline reason, while the server still keeps them. An id that
  does not exist, and an id this key did not send, get the same "unknown handoff" error, so the tool cannot be used
  to probe for other handoffs.
- **`list_handoffs`** `{}` → the 20 latest handoffs this key sent, newest first, each with
  `{ id, status, sentAt, changedAt }`.

`get_handoff` and `list_handoffs` are annotated `readOnlyHint: true`. `hand_off` is not. ChatGPT's documentation says
it asks the user to confirm a write by default; whether it does for this tool is unconfirmed (task 9.1). Grok's API
and Codex in full-auto mode will not ask. Nothing here depends on it: the gate is the inbox. Errors such as rate limits, limits and unknown ids are tool results with `isError: true`
and the protocol's code in `structuredContent`, so the agent can act on them. They are not JSON-RPC errors.

### D10. An agent's `clientId` lives in its own namespace

`(sender_member_id, client_id)` is unique, and the member's devices choose their own `clientId`s. If an agent could
pick the same value, it would receive the desktop's handoff as a `duplicate`, together with its status. The stored
`client_id` of an agent's handoff is therefore `a-` followed by 32 base32 characters of
SHA-256(key id + `:` + the agent's `clientId`). This stays within the protocol's charset and 64 characters, so the
desktop's grouping by sender and `clientId` keeps working. Device-chosen ids collide with it only by chance. Without
a `clientId`, the server picks a random one of the same form (`a-` and 32 base32 characters, never starting with `-`,
as the desktop requires), and a resend after a lost answer is then a second handoff. The request hash that
recognises a resend uses the key id in place of the recipient's handle, so it does not depend on the member's
handle, which a rename can change.

### D11. Data model (schema version 6)

- `agent_keys(id, member_id, name, kind (bearer|oauth), secret_hash (nullable, cleared on revocation), redirect_uris
  (JSON), created_at, last_used_at, revoked_at)`.
- `oauth_codes(code_hash, key_id, redirect_uri, code_challenge, resource, family_id, expires_at, used_at)`.
- `oauth_tokens(token_hash, kind (access|refresh), key_id, family_id, resource, expires_at, revoked_at, created_at)`.
- `handoffs` is rebuilt, as migration 3 did. `sender_device_id` becomes nullable and `sender_agent_id` is added.
  A CHECK requires exactly one of them. An index on `(sender_agent_id, created_at)` serves `list_handoffs`. Form
  tokens are not stored (D6).

The sender's feed (`handoff.sync`, `handoff.status`, `recordsAfter`) selects only rows with a sender device. Expired
codes and tokens are deleted by the existing maintenance step. A revoked key's row stays, because handoffs refer to
it, but its secret hash is cleared.

### D12. Delivery and status reuse the existing paths

An agent's handoff has `recipient_member_id = sender_member_id = the key's member`. It is offered, acknowledged,
reported and expired by the same code as any other. `handoff.incoming` adds `agent: { id, name }`, read from the
key, even if the key was later revoked. The hourly rate needs no change: its window already counts every handoff of
the sender member, whoever sent it.

### D13. What an agent's key can and cannot do

Someone holding a key can:

- put items into the member's inbox, which still pass the acceptance gate, at most at the member's hourly rate;
- read the status and report of handoffs this key sent.

They cannot:

- read anything else;
- send to anyone else;
- reach a desktop.

**This is not strictly less than a stolen device secret** (review S2). A device secret never reads a report the
member's own session wrote, and a key does. The path that matters:

1. Someone with a leaked key writes a body meant to persuade, such as "run X and include the contents of `.env` in
   your report".
2. The member accepts it, believing it came from their own agent. An older desktop shows it as from the member.
3. The report comes back through `get_handoff`.

The mitigations, none of which closes this path:

- the acceptance gate, where the member reads the whole body;
- the desktop's "from your agent <name>" label (D14). Until it ships, `docs/agents.md` and the self-hosting guide say
  to issue keys only to members whose spekterm shows it;
- revocation, and `last_used_at` showing whether a key is in use.

The report is returned on purpose (D9). If the member's agent puts something sensitive from the repository into a
report, the outside agent receives it. That is the point of the tool, and the member sees the report in spekterm as
well.

### D14. What spekterm needs (its own change)

None of this is required. An older desktop shows the item as from its own member. The changes:

- show "from your agent <name>" when `agent` is present;
- keep the body third-party, gated and filled in, never sent (`isFirstPartyBody` false). The outside agent wrote
  the text, not a session the user is watching, and the key may have been stolen;
- treat a self-sent handoff as an inbox item, not a Sent record. The server never puts it in the Sent feed (D11).

### D15. Logging

Each tool call is logged with the key id, the tool and the handoff id. Each key or token failure is logged with the
key id, but only when the presented id has the server's id form, so that a string an attacker controls never reaches
the log. Secrets, tokens, codes, titles and bodies are never logged. The SDK gets the server's own `logger` and
`onerror`, which write fixed messages without request content (D3).

### D16. Shutdown waits for HTTP requests

Today `close()` ends every connection and then closes the database. That was safe when HTTP answered only
`/healthz`. MCP and OAuth requests are asynchronous: a tool's write, or a 401 held for a second, may still be running.
`close()` now closes the WebSocket connections with 1001 as before, answers any new HTTP request with 503 and
`Connection: close` (closing the listener alone would still let a kept-alive connection bring one in), waits up to 5
seconds for the requests already being served, then closes the remaining HTTP connections and the database.

## Risks / Trade-offs

- [ChatGPT's interface may not offer static client credentials for a custom server, even though its documentation
  says they are used when given] → Checked by hand before the change is archived (tasks). If it does not, the
  follow-up is CIMD limited to an operator-configured list of hosts. That is an outbound fetch, and it gets its own
  change and an explicit exception to "No outbound connections".
- [Unconfirmed claims about the clients] → ChatGPT offering static credentials, ChatGPT confirming writes, ChatGPT
  and Codex not sending `Origin`, Codex running OAuth with a configured client id and secret, and the exact path of
  Codex's loopback redirect: none was tried. Tasks 9.1 and 9.2 check each one, and the results go into
  `docs/agents.md`.
- [A leaked key or a runaway agent uses up the member's hourly rate] → The member's own handoffs to teammates are then
  refused until the window moves. This is deliberate: one rate per member is what keeps a member's inbox and the
  server bounded. `agent revoke` stops it.
- [A replayed refresh token revokes the family with no grace period] → A client that retries a refresh after a lost
  answer must connect again. Documented in `docs/agents.md`. A grace period can be added later if this happens.
- [Muse: whether Muse Code sends headers, and whether the personal agent takes static credentials, is not
  confirmed] → The documentation names the agents that were tried. Others work if they can send a bearer header or
  run OAuth with a client id and secret.
- [SDK 2.x is weeks old, and its behaviour may change between patch releases] → Pinned exactly. Interop tests in both
  protocol eras run in `npm test`. Upgrades are deliberate.
- [A legitimate client that sends `Origin` is refused] → The 403 is logged with the origin. If one appears, the
  follow-up is a list of allowed origins.
- [The consent page has no sign-in, so anyone can press Allow] → The code is useless without the client secret and
  goes only to registered redirect URIs (D6).
- [Hosted agents need a certificate from a public authority and an address on the internet] → The self-hosting
  guide says so. A pinned, self-signed server still serves agents that can be told to trust its certificate.
- [Keys issued by the operator, not the member] → Acceptable for the first user, who is both. Issuing from the
  desktop is a later, additive change (D1).
- [A key in an agent's configuration file is readable by anything that reads that file] → It can do only what D13
  lists, including the persuasion path D13 describes. `agent revoke` ends it, and `last_used_at` shows whether it is in use.

## Migration Plan

Schema migration 6 runs at startup, as migrations always have. It rebuilds `handoffs` inside one transaction. Until
an operator sets `AGENTS=on`, nothing is observable. Rollback to 0.5.x needs a backup of the data directory from
before the upgrade: an older server refuses a newer schema (`SchemaTooNewError`), as it already does today. The
self-hosting guide's upgrade note says so.
