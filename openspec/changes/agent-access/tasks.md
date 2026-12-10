## 1. Storage, configuration and dependency

- [x] 1.1 Add schema migration 6 to `src/db.ts`, per design D11:
  - add `agent_keys` (with `kind` and a nullable `secret_hash`), `oauth_codes` and `oauth_tokens`;
  - rebuild `handoffs` so that `sender_device_id` is nullable, `sender_agent_id` references `agent_keys`, and a CHECK requires exactly one of the two;
  - keep the existing indexes and add `(sender_agent_id, created_at)`;
  - update the expected schema version in `test/db.test.ts`.

  Verify with unit tests that:
  - a version-5 database (members, devices, handoffs in every status, grants, peer links) is upgraded in place with its rows and `foreign_key_check` intact;
  - a row with both senders, or with neither, is refused;
  - the "newer schema refused" test still passes.
- [x] 1.2 Add `AGENTS` to `src/config.ts`, per the modified "Configuration from the environment" requirement: `on` or `off`, default `off`, and `PUBLIC_URL` required with `on`. Derive the issuer and the MCP address from `PUBLIC_URL`, per design D5. Verify with unit tests for "Agents without a public address", "Invalid agents setting", and the addresses derived from `wss://host` and from `wss://host:8443`.
- [x] 1.3 Add the dependencies:
  - `@modelcontextprotocol/server`, pinned exactly at 2.5.0, as a runtime dependency;
  - `zod`, at the version that SDK requires, as a direct runtime dependency;
  - `@modelcontextprotocol/client`, at the matching version, as a dev dependency.

  Check with `npm ls` that the server package pulls in only `@modelcontextprotocol/core`, `zod` and `@opentelemetry/api`, and that `zod` is deduped to one copy. Check that `npm run typecheck` loads the SDK's types.
- [x] 1.4 Bump the server version to 0.6.0 in `package.json`, `package-lock.json` and `src/version.ts`. Verify that the version test passes.

## 2. Agent keys

- [x] 2.1 Implement agent keys in a new `src/agents.ts`, per design D1, D2, D6 and D7:
  - create: id kind `a`, the key's kind (bearer or OAuth), a random secret, the secret's SHA-256, and the redirect URIs;
  - look up by id and compare the secret's hash in constant time;
  - a key is usable only while it is not revoked and its member has not been removed;
  - revoking clears the secret hash and deletes the key's codes and tokens;
  - `last_used_at` is updated on each use.

  Verify with unit tests for:
  - "Member removed", both when the admin removes the member and when the removal arrives through a peer merge;
  - a revoked key, which is refused;
  - a wrong secret, which is refused;
  - `last_used_at` being updated;
  - the secret never being stored in the database;
  - ids matching the identifier format.
- [x] 2.2 Add `agent create` (bearer by default, `--oauth` with `--redirect-uri`, `--chatgpt`), `agent list` and `agent revoke` to `src/admin.ts`, per the `admin-cli` delta, and update the usage text. Verify with tests for:
  - "Create a key for ChatGPT";
  - "Create a bearer key for Codex";
  - "Redirect URI on a bearer key";
  - "Redirect URI not allowed";
  - "Invalid name";
  - "Unknown member";
  - "Listing does not reveal secrets";
  - "Revoking by id", using an agent key id;
  - `agent create` without `PUBLIC_URL`, which is refused and names it.

  "Revoke while in use" needs `/mcp`, so it is verified in 5.5.

## 3. HTTP routing

- [x] 3.1 Route `/mcp`, `/oauth/*` and the `/.well-known/` documents in `src/server.ts`, per design D4 and the modified "Health check" requirement:
  - all of them answer 404 with `AGENTS=off`, and any unknown path answers 404 with `AGENTS=on`;
  - GET and DELETE on `/mcp` answer 405;
  - a body above 256 KiB answers 413, without reading further;
  - an `Accept` that names none of `application/json`, `application/*` and `*/*` answers 406, and a missing `Accept` is served;
  - an adapter converts between Node's request and response and the standard objects;
  - a placeholder handler answers 401 until 4.2 replaces it.

  Verify with integration tests for "Off by default", "Metadata hidden when off", "Unknown path with agents on", "Stream asked for", a 300 KiB body answered 413, and `Accept: text/event-stream` alone answered 406. Check that `/healthz` and the WebSocket paths behave as before.

## 4. Handing off from an agent

- [x] 4.1 Implement the agent send path in `src/handoffs.ts`, per design D10 and D12:
  - the recipient is the key's member;
  - the stored `clientId` is derived from the key id and the agent's `clientId`, or random in the same form when the agent gives none;
  - the request hash uses the key id in place of `to`;
  - the limits and formats are checked with `handoff.send`'s rules, mapped to the tool's field names;
  - the member's hourly window applies;
  - `sender_agent_id` is set.

  Add `agent` to `handoff.incoming` in `src/delivery.ts`. Verify with integration tests that call the send path directly while a desktop is connected over `/connect`:
  - "An agent's handoff goes to its own member";
  - "Handoff from an agent", where the event's `clientId` and `agent.id` pass spekterm's `SERVER_ID` pattern;
  - "Handoff from a device carries no agent";
  - "Agents and devices share the rate";
  - "Agent key id";
  - a device's `handoff.send` to itself, which still gets `RECIPIENT_IS_SELF`.
- [x] 4.2 Implement the MCP handler, the three tools and bearer-key authentication in a new `src/mcp.ts`, per design D3, D7, D8 and D9:
  - split each request between the 2025 JSON transport (`Accept` rewritten to name both types) and `createMcpHandler(…, { legacy: 'reject', responseMode: 'json' })`;
  - refuse `subscriptions/listen` before the 2026-07-28 handler;
  - construct each `McpServer` with `capabilities: { tools: { listChanged: false } }`;
  - pass the server's own `logger` to `createMcpHandler` and to every `McpServer`, and set its `onerror` on the 2025 transport and on each server;
  - pass the identity as `authInfo`;
  - declare only types in the input schemas, and check limits and formats in the handlers;
  - set the tool descriptions and annotations;
  - return errors as tool results that carry the code;
  - answer `get_handoff` with `HANDOFF_UNKNOWN` alike for a missing id and for another key's id;
  - accept a bearer key, answer 401 with `WWW-Authenticate` after at least one second, ignore the query string, and check `Origin` (403, with the origin logged only in URL form, cut to 200 characters).

  Verify with integration tests for:
  - "Bearer key", "Wrong secret", "Foreign origin";
  - "Subscription asked for";
  - "Hand off", "Too long", "Bad clientId", "Resend after a lost answer";
  - "Agent cannot see a desktop's handoff by guessing its clientId";
  - "Another key's handoff", "Listing";
  - "Key from another server", on a primary with one linked secondary.
- [x] 4.3 Keep agent handoffs out of the sender's records (`recordsAfter`, which `syncSent` and the feed both use), per the `handoff-status` delta. Verify with integration tests for "Agent's handoff absent from sync", "No status event for an agent's handoff", "Reported like any other" and "The report comes back", and that `latest` still counts the sequence numbers of agent handoffs.

## 5. OAuth

- [x] 5.1 Implement the discovery documents in a new `src/oauth.ts`, per the "Discovery metadata" requirement and design D6. Verify with integration tests for "Behind a reverse proxy", that both protected resource metadata paths answer the same document with `resource` set to the MCP address, and that no registration endpoint is advertised.
- [x] 5.2 Implement `/oauth/authorize`, per the "Authorization endpoint" requirement and design D6:
  - check the client (an OAuth client key) and the redirect URI first; if either is wrong, show an error page and do not redirect;
  - check the rest next, and redirect any error with `error`, `state` and `iss`;
  - apply the loopback port rule;
  - HTML-escape the agent name and the member's display name on the consent page;
  - keep form tokens in memory, single use, bound to the request, for 10 minutes, at most 1,000 at a time;
  - bind the code to the redirect URI exactly as requested;
  - implement Allow and Deny;
  - send the three response headers.

  Verify with integration tests for:
  - "ChatGPT connects", "Unregistered redirect", "Plain challenge";
  - "Loopback on another port", where the code is bound to the URI with its port;
  - "Form token reused";
  - Deny;
  - a bearer key named as `client_id`, which gets an error page;
  - a `resource` naming another server;
  - an agent name containing `<script>`, which is shown as text;
  - the oldest form token being dropped once 1,000 are outstanding.
- [x] 5.3 Implement `/oauth/token`, per the "Token endpoint" requirement:
  - accept both client authentication methods, and only OAuth client keys;
  - answer `invalid_client` after Basic authentication with `WWW-Authenticate: Basic`;
  - send `Cache-Control: no-store` and `Pragma: no-cache` on every answer;
  - exchange a code with PKCE S256, within 60 s, with the exact redirect URI, once only; a second use revokes the code's tokens;
  - rotate refresh tokens, which last 30 days; a reused refresh token revokes its family;
  - bind one-hour access tokens to the resource;
  - use RFC 6749 error bodies.

  Verify with integration tests for:
  - "Exchange a code", including `/mcp` accepting the token;
  - "Wrong verifier", "Refresh rotates", "Stolen refresh token replayed";
  - an expired code;
  - a code redeemed with a redirect URI that differs only in port;
  - `invalid_client` for a wrong secret, and for a bearer key's id and secret;
  - tokens and codes being stored only as hashes.
- [x] 5.4 Accept access tokens on `/mcp`, per the "Authenticating to the MCP endpoint" requirement. Delete expired codes and tokens in the existing maintenance step. Verify with integration tests for "OAuth client secret used as a bearer key", "Token in the query", and an access token issued for another resource being refused. Verify the deletion with a unit test using an injected clock.
- [x] 5.5 Verify "Revoke while in use" with the server running: revoke an OAuth key with `agent revoke` while an agent holds an access token from it, and check that the next `/mcp` request is answered 401.

## 6. Interoperability and shutdown

- [x] 6.1 Test interoperability with `@modelcontextprotocol/client` against a running server over HTTPS:
  - once speaking 2026-07-28, and once opening with the 2025 `initialize` handshake;
  - once with a bearer key, and once through the full OAuth flow, driving the consent page's Allow with a plain HTTP request;
  - in each run, list the tools and call each one.

  Verify with integration tests for "Current protocol", "Earlier protocol" and "Earlier protocol accepting JSON only", asserting that:
  - every answer's `Content-Type` is `application/json`, or the status is 202 for a notification;
  - `tools.listChanged` is not `true`;
  - no answer carries `Mcp-Session-Id`.
- [x] 6.2 Make shutdown wait for HTTP requests in flight, per design D16 and the modified "Graceful shutdown" requirement:
  - close WebSockets with 1001;
  - answer new HTTP requests with 503 and `Connection: close`;
  - wait up to 5 s for requests in flight, then close the remaining connections and the database.

  Verify with integration tests for "Stopped during an agent's request" and for a new request on a kept-alive connection during shutdown (answered 503), and check that "Container stop" still passes.

## 7. Logging and the no-outbound rule

- [x] 7.1 Log tool calls and authentication failures, per design D15 and the modified "Secrets stay out of logs" requirement. Verify by extending the log hygiene test across:
  - key creation, an OAuth flow, a token refresh and every tool;
  - the SDK's error paths: malformed JSON, a handler that throws, an oversized body;
  - an authentication failure whose presented id is not in the id form;
  - an `Origin` that is not a URL, and one longer than 200 characters.

  Check that no key secret, code, access token, refresh token, title, body, non-id-form id or non-URL origin appears in the output of the server or of the admin command line, and that the key id does.
- [x] 7.2 Extend the no-outbound test, per the modified "No outbound connections" requirement, so that it also runs with `AGENTS=on` through an OAuth authorization, a token exchange and every tool. Verify that it still records no socket opened by the server.

## 8. Documentation

- [ ] 8.1 Write `docs/agents.md`, per the "The agents document is the contract of the MCP surface" requirement. Cover:
  - the endpoint, the protocol versions and the `Accept` rule;
  - the two key kinds;
  - bearer and OAuth authentication;
  - the OAuth endpoints and metadata;
  - that a reused refresh token gets no grace period;
  - each tool, with its input, output and errors;
  - the limits;
  - what an agent can and cannot see;
  - the warning to issue keys only to members whose spekterm shows the agent label (design D13);
  - how to connect each agent:
    - ChatGPT and Codex, from tasks 9.1 and 9.2;
    - Grok's API and Claude Code, from their documentation, marked as untried;
    - Muse, only if 9.3 confirmed it, and otherwise named as untried.

  Verify each statement against the `agent-access` spec.
- [x] 8.2 Add a test in the style of `test/protocol-doc.test.ts` that reads the tools and tool error codes listed in `docs/agents.md` and compares them with the server's. Verify that it fails when a tool or a code is removed from the document, and passes on the finished document.
- [x] 8.3 Update `docs/protocol.md`:
  - the status note: server 0.6.0, still within version 1;
  - the identifier rule: agent key ids;
  - section 8: what the server sees of agents' handoffs and keys;
  - section 10: `handoff.incoming` gains `agent`;
  - section 12: an agent's handoffs are not in the sender's records.

  Verify against the modified `handoff-delivery`, `handoff-status` and `server-connection` requirements, and check that `npm test` passes.
- [x] 8.4 Update `docs/self-hosting.md`:
  - the `AGENTS` setting;
  - creating each kind of key;
  - that a reverse proxy must forward `/mcp`, `/oauth/` and `/.well-known/oauth-*`, as well as the WebSocket paths;
  - that hosted agents need a certificate from a public authority;
  - the warning from design D13;
  - that rolling back to 0.5.x needs a backup made before the upgrade.

  Add one paragraph on agents to `README.md`. Verify by following the guide's steps against a local server with `AGENTS=on`.

## 9. Trying the named agents

These need a server reachable from the internet with `AGENTS=on`. The maintainer's server is reachable, so they run
after it is upgraded. Record each outcome in `docs/agents.md`.

- [ ] 9.1 Connect ChatGPT with a `--chatgpt` key as static OAuth credentials. Hand off a task to your own spekterm, accept it, let the agent report, and read the report back with `get_handoff`. Record:
  - whether ChatGPT offered static credentials;
  - whether it asked for confirmation before `hand_off`;
  - the `Accept` its requests carried, and whether they carried `Origin` (from the server's log).
- [ ] 9.2 Connect Codex twice, handing off once each time:
  - once with `bearer_token_env_var` and a bearer key;
  - once with `codex mcp login`, a configured client id and secret, and an `--oauth` key whose redirect URI is Codex's loopback callback.

  Record the callback's exact path, and the `Accept` and `Origin` its requests carried.
- [ ] 9.3 Try Muse Code with a header in its settings, and record whether it connects.

## 10. Verification

- [x] 10.1 Run `npm test` and `npm run typecheck`. Both must pass.
