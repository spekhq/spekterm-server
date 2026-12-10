# spekterm-server

A small server that a team runs for itself so that [spekterm](https://github.com/spekhq/spekterm) users can
hand work to each other. It is a mailbox, a team directory and a presence signal. It runs no agents and has
no access to anyone's repositories.

When its operator turns it on (off by default), it can also relay a member's own phone to that member's own
desktop, for spekterm's remote access away from the desktop's network. The relay is blind: the phone's TLS ends
at the desktop, not at the server.

A team that cannot afford its server being down can also run more than one (optional, off until the operator
configures it): a primary and up to eight secondaries that all serve at once and share only who is on the team, so
spekterm keeps working through whichever answers without anyone joining again.

Also off until its operator turns it on, agents outside spekterm (ChatGPT, Codex, Grok, Claude Code) can connect
to it over MCP with a key the admin issued, and hand work to their own user's spekterm inbox, where it waits for the
user to accept it. An agent can send only to its own user and read back only how its own handoffs went.

- What it is and why: [`docs/PRD.md`](docs/PRD.md)
- How agents connect to it: [`docs/agents.md`](docs/agents.md)
- Running it: [`docs/self-hosting.md`](docs/self-hosting.md)
- The wire protocol spekterm speaks to it: [`docs/protocol.md`](docs/protocol.md)

## Development

Node 22.22 or later. The server is TypeScript run directly by Node (no build step).

```sh
npm install
npm test
npm run typecheck
DATA_DIR=./data PUBLIC_URL=wss://localhost:8080 npm start
DATA_DIR=./data PUBLIC_URL=wss://localhost:8080 npm run admin -- invite create
```

## License

MIT
