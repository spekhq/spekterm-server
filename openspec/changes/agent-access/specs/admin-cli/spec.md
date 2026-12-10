## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: Ids that the command line can take

Member, device, invite and agent key ids SHALL never begin with `-`, so that they are never read as command-line options.

#### Scenario: Revoking by id
- **WHEN** the admin copies a device id from `member list` into `device revoke <id>`
- **THEN** the command revokes that device
