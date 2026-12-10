## Why

A member works with agents that do not run inside spekterm: ChatGPT in a browser, Codex, Grok through its API,
Meta's Muse. When such an agent reaches a point where the work belongs in one of the member's repositories, the
member copies its conclusion by hand into a spekterm session. Every one of these agents can use a remote MCP server,
and the team's server is already the member's one always-on, internet-reachable endpoint that their spekterm keeps a
connection to. The maintainer asked (2026-12-10) for these agents to connect to spekterm-server over MCP, with one
scenario first: **an outside agent hands work to its member's own spekterm**, and nothing is confirmed on the desktop
before it is sent (the inbox's acceptance gate on arrival is the confirmation).

## What Changes

- **An MCP endpoint at `/mcp`**, served on the same port as `/connect`, off until the operator sets `AGENTS=on`. It
  speaks MCP's Streamable HTTP transport in both the stateless 2026-07-28 revision and the 2025 revisions current
  clients still use, through the official server SDK.
- **Agent keys.** The admin command line creates a key for one member and one named agent (`agent create`), lists
  and revokes them. A key is either a bearer key or an OAuth client key, never both. A key is shown once and stored as a hash. It belongs to the server that issued it: it is not part
  of the membership the team's servers share. Removing the member ends it.
- **Two ways to present a key.** An agent that can send a header (Codex, Grok's API, Claude Code; Muse Code unconfirmed) sends
  a bearer key as a bearer token. An agent that only speaks MCP's OAuth (ChatGPT) is given an OAuth client key's id
  and secret as a **pre-registered OAuth client**, whose secret is accepted only at the token endpoint: the server implements the authorization-code flow with PKCE, RFC 9207's `iss`,
  short-lived access tokens and rotating refresh tokens, and redirects only to the redirect URIs registered for that
  key. There is no dynamic client registration and no client metadata fetch, so the server still opens no connection
  of its own.
- **Three tools**: `hand_off` (title and body, to the key's own member), `get_handoff` (the status of one it sent,
  with the report once done) and `list_handoffs` (the latest it sent). An agent key sees only the handoffs it sent.
- **A handoff to oneself, from an agent only.** `handoff.send` keeps refusing the sender's own handle; a handoff
  through `/mcp` always goes to the key's member and is delivered, acknowledged, reported and expired like any other.
  It counts toward the member's hourly rate. `handoff.incoming` gains an optional `agent` (`id`, `name`) naming the key
  it came through; its `from` is the member.
- **The Sent list stays the desktops' list.** A handoff sent through an agent key is not in `handoff.sync` or
  `handoff.status`: no device sent it, and the member's desktop is its recipient.
- **The report reaches the agent.** `get_handoff` returns the `done` report (and a decline reason) to the agent that
  sent it: the member's own session wrote it for the member's own agent, so it is not third-party text as it is
  between people.
- **Configuration**: `AGENTS` (`on`/`off`, default `off`); with it on, `PUBLIC_URL` is required, and the MCP and OAuth
  addresses are derived from it (`wss://host` → `https://host/mcp`).
- **Dependency**: `@modelcontextprotocol/server` (and its `zod`), pinned. Design D3 gives the reason.
- **Protocol stays version 1**: the only change on `/connect` is the optional `agent` field of `handoff.incoming`.
  The MCP surface is documented in a new `docs/agents.md`, held to the server by a test as `docs/protocol.md` is.
  Server version 0.6.0.
- **PRD** revised with this change's artifacts: agents outside spekterm move into scope (§1, §2.6, G8, §4, §5, §7.9,
  §8.7, §9, §10, §11 M6, §12, §13.1).
- **Not in this repository**: the desktop showing "from your agent ChatGPT" on such an inbox item (spekterm, its own
  change; an older desktop shows it as from the member). Design D14 states what it needs.

## Capabilities

### New Capabilities

- `agent-access`: agent keys, the `/mcp` endpoint and its transport, the bearer and OAuth ways to authenticate, the
  OAuth endpoints and metadata, the three tools and what an agent may see, limits, and what is logged.

### Modified Capabilities

- `handoff-delivery`: a handoff to the sender's own member is allowed when it comes through an agent key;
  `handoff.incoming` carries `agent`; an agent's handoff counts toward the hourly rate.
- `handoff-status`: an agent's handoffs are not in the sender's Sent list (`handoff.sync`, `handoff.status`, the
  status record): those requirements now speak of handoffs the member's devices sent.
- `admin-cli`: `agent create`, `agent list`, `agent revoke`; agent key ids never begin with `-`.
- `server-operation`: the `AGENTS` setting; the health check's "any other path is 404" makes room for the agent
  paths; shutdown waits for HTTP requests in flight; secrets of agent keys and tokens stay out of logs; the
  no-outbound test covers the agent flows.
- `server-connection`: agent key ids follow the identifier format; `docs/agents.md` is the contract of the MCP
  surface, and the protocol document covers `handoff.incoming`'s `agent`.

## Impact

- **Code**: new `src/agents.ts` (keys, tokens), `src/oauth.ts` (authorization server), `src/mcp.ts` (the endpoint and
  tools); `src/server.ts` routes the new paths; `src/handoffs.ts` gains the agent send path and keeps agent sends out
  of the sender's feed; `src/delivery.ts` adds `agent` to the event; `src/admin.ts` the `agent` commands;
  `src/config.ts` `AGENTS`; a database migration (agent keys, OAuth codes and tokens; a handoff's sender device
  becomes optional and gains a sender agent).
- **Clients**: none must change to receive. A desktop that predates this shows an agent's handoff as from its own
  member, which makes a leaked key's persuasive text more convincing (design D13); the documentation says to issue
  keys to members whose spekterm shows the agent label.
- **Operators**: nothing changes until `AGENTS=on`. ChatGPT and other hosted agents need the server reachable from the
  internet with a certificate from a public authority (`docs/self-hosting.md` §2a); a pinned, self-signed server
  serves only agents that can be told to trust it.
- **Dependencies**: one new runtime dependency (design D3).
