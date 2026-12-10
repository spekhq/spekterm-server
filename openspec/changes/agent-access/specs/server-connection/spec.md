## ADDED Requirements

### Requirement: The agents document is the contract of the MCP surface

`docs/agents.md` SHALL describe the MCP endpoint and its protocol versions, both ways to authenticate, the OAuth
endpoints, flows and metadata, every tool with its input, output and errors, the limits, and how to connect each
agent the server was tried with, so that an agent can be configured from it alone. A test SHALL fail when the tools
or the tool error codes listed in the document differ from those the server defines. `docs/protocol.md` SHALL
describe the `agent` field of `handoff.incoming`, and that an agent's handoffs are not in the sender's records.

#### Scenario: Undocumented tool
- **WHEN** a tool is added to the MCP endpoint but not to `docs/agents.md`
- **THEN** the test suite fails, naming the tool

#### Scenario: Undocumented tool error
- **WHEN** a tool can return an error code that `docs/agents.md` does not list
- **THEN** the test suite fails, naming the code

## MODIFIED Requirements

### Requirement: Identifier format

Member, device, invite, handoff, relay grant, tunnel, team and agent key ids SHALL each be 1 to 64 characters of `A`–`Z`,
`a`–`z`, `0`–`9`, `_` and `-`, and SHALL NOT begin with `-`, so that a client can use them as keys. Ids are
case-sensitive. `docs/protocol.md` SHALL state this.

#### Scenario: Ids from the server
- **WHEN** a device joins and receives a handoff
- **THEN** its member id, device id, team id and the handoff id each match `^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$`

#### Scenario: Agent key id
- **WHEN** a desktop receives a `handoff.incoming` sent through an agent key
- **THEN** its `agent.id` and its `clientId` each match `^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$`
