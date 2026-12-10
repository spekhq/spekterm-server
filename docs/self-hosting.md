# Running spekterm-server

One container, one data directory, one port. The server accepts connections and makes none of its own.

**Before you start: whoever runs the server can read everything that passes through it**, including the text of
every handoff between teammates while it waits to be delivered. There is no end-to-end encryption. Run it on a
machine the whole team trusts.

## 1. Build and run

```sh
git clone https://github.com/spekhq/spekterm-server.git
cd spekterm-server
docker build -t spekterm-server .
docker volume create spekterm-data
docker run -d --name spekterm-server --restart unless-stopped \
  -v spekterm-data:/data -p 8080:8080 \
  -e PUBLIC_URL=wss://team.example.com \
  spekterm-server
```

| Variable | Meaning |
|---|---|
| `PUBLIC_URL` | The address teammates connect to: `wss://host` or `wss://host:port`, no path. Needed to create invites. |
| `PORT` | The port inside the container. Default `8080`. |
| `DATA_DIR` | Where the database lives. Default `/data` (the volume). |
| `TLS_CERT`, `TLS_KEY` | PEM certificate chain and key, if the server serves TLS itself (section 2b). Both or neither. |
| `HANDOFF_RATE_PER_HOUR` | The most handoffs one member may send in any hour, across their devices. Default `30` (1–10000). Stops a looping agent from flooding a teammate. |
| `RELAY` | `on` to relay members' phones to their own desktops (section 7). Default `off`. |
| `RELAY_MAX_TUNNELS` | The most relay tunnels at once. Default `32` (1–1000). |
| `RELAY_KIB_PER_SECOND` | The most KiB per second each direction of a tunnel carries. Default `512` (0–1048576; `0` means no cap). |
| `AGENTS` | `on` to let agents outside spekterm (ChatGPT, Codex, Grok, …) hand work to their own member's spekterm over MCP (section 9). Default `off`. Needs `PUBLIC_URL`. |
| `PEER_ROLE` | `primary` or `secondary`, for a team that runs more than one server (section 8). Unset: a single server. |
| `PEER_URL`, `PEER_FP`, `PEER_SECRET` | On a secondary: the primary's address, its certificate's fingerprint (optional; when it is self-signed or from a private authority) and the secret the primary holds for this secondary. |
| `PEER_1_URL`, `PEER_1_FP`, `PEER_1_SECRET`, … `PEER_8_…` | On a primary: each secondary's address, fingerprint (optional) and secret, numbered from 1 without gaps. |

spekterm only connects over `wss://`, so the server needs TLS one way or the other.

## 1b. Without Docker

For a machine that cannot run containers, such as a NAS model without a container package (Synology's ARM "j"
models have no Container Manager): run it on Node directly. It needs Node 22.22 or later and nothing else; the
one dependency is plain JavaScript and the database is Node's built-in SQLite, so ARM is fine.

```sh
git clone https://github.com/spekhq/spekterm-server.git
cd spekterm-server
npm ci --omit=dev
mkdir -p ~/spekterm-data && chmod 700 ~/spekterm-data
PUBLIC_URL=wss://team.lan:8443 PORT=8443 DATA_DIR=~/spekterm-data \
  TLS_CERT=~/spekterm-certs/tls.crt TLS_KEY=~/spekterm-certs/tls.key npm start
```

- **The data directory holds every waiting handoff's text**: keep it, and the TLS key, readable only by the
  user that runs the server. (The `chmod 644` in section 2b is for the container's user only.)
- **Admin commands** run with the same environment variables as the server: `DATA_DIR` finds the database,
  `PUBLIC_URL` and `TLS_CERT` go into invites. Where this guide says
  `docker exec spekterm-server spekterm-server-admin …`, run `npm run admin -- …` (or `bin/spekterm-server-admin …`)
  in the checkout instead. A small script that sets the variables and runs the command saves mistakes.
- **Nothing restarts it for you.** Use the system's service manager (a systemd unit with `Restart=always`), or on
  a NAS a boot-time task that starts a loop restarting the server when it exits. `SIGTERM` stops it cleanly.
- **Health check**: `curl -k https://127.0.0.1:8443/healthz` answers 200 (there is no container health check).
- **Backups and upgrades** as in section 6, with "stop the process, copy the data directory" and
  "`git pull`, `npm ci --omit=dev`, restart" in place of the container steps.
- On a NAS, the system already uses ports such as 80, 443, 5000 and 5001: pick another one. Synology's Node.js
  package may not put `npm` on the path; run `node <node dir>/../lib/node_modules/npm/bin/npm-cli.js` instead.

## 2a. Behind a reverse proxy (recommended)

Let the proxy hold a certificate from a public authority (for example Caddy or Traefik with ACME) and forward
WebSocket traffic to the container's port. Caddy, for instance:

```
team.example.com {
  reverse_proxy 127.0.0.1:8080
}
```

The proxy must forward `/connect` (and `/relay`, if you turn relaying on, and `/peer` on a primary with secondaries,
section 8) as a WebSocket upgrade and, with agents on (section 9), `/mcp`, `/oauth/` and `/.well-known/oauth-*` as
plain HTTPS, and keep idle
connections open for at least a minute (the server pings every 30 seconds). Caddy's `reverse_proxy` above
forwards every path, both included. Invites carry no certificate fingerprint; spekterm checks the certificate
against the system's trust store.

## 2b. TLS served by the server, with a self-signed certificate

For a private network without a public name. Make a long-lived certificate, because replacing it means every
device has to join again:

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
  -keyout tls.key -out tls.crt -subj /CN=team.lan -addext subjectAltName=DNS:team.lan
chmod 644 tls.crt tls.key   # the server runs as uid 1000 and must be able to read both
docker run -d --name spekterm-server --restart unless-stopped \
  -v spekterm-data:/data -v "$PWD":/certs:ro -p 8443:8080 \
  -e TLS_CERT=/certs/tls.crt -e TLS_KEY=/certs/tls.key -e PUBLIC_URL=wss://team.lan:8443 spekterm-server
```

Invites then carry the certificate's fingerprint (`fp`), and spekterm trusts exactly that certificate. With a
certificate from a **private authority** (mkcert, step-ca) that teammates' systems do not trust, create invites
with `--pin` to pin it the same way.

A pinned certificate is checked by its fingerprint alone, not by name, so `PUBLIC_URL` may be an IP address (a
fixed one: the address is in every invite and in every device). It is the one address every device uses, in
the office and away from it. If teammates also connect from inside the same network, check that the address
works from there too: some routers do not pass a connection to their own public address back inside.

The certificate is read at startup: **restart the container after replacing it.** Replacing a pinned
certificate locks every device out; each member needs a new invite.

## 3. The first invite

```sh
docker exec spekterm-server spekterm-server-admin team name "Billing crew"
docker exec spekterm-server spekterm-server-admin invite create
```

Send the printed `spekterm://join?…` link to the person joining, privately: it is single use, expires after 7
days (`--expires 12h` … `30d`), and anyone holding it can join. They paste it into spekterm → Settings → Team.

## 4. Day to day

| Command (`docker exec spekterm-server spekterm-server-admin …`) | Does |
|---|---|
| `invite create --member sam` | Invite for a new device of `sam` (a second machine, a replaced laptop). |
| `invite list`, `invite cancel <id>` | See and cancel open invites. Codes are never shown again. |
| `member list` | Members, their devices and when each was last seen. |
| `member rename sam "Sam W."` | Fix a display name. |
| `device revoke <device-id>` | Revoke one device (lost or replaced machine). Its connection closes within 10 seconds. The member stays. |
| `member remove sam` | Remove a member and all of their devices. |

A member who chooses "leave" in spekterm on their only device is removed as if by `member remove`. To come back
they need a new member invite.

**A device whose join answer was lost** (the connection dropped while joining): the invite is used up and the
device never got its credential. Find the device in `member list` (recent "joined", no later "last seen"),
`device revoke` it, and send a new invite (`--member` if the member exists).

## 5. What the server keeps

A handoff's title and body stay in the database only while it waits for the recipient: at most 30 days, or
until the recipient is removed. Once it is delivered or expires they are deleted, and within a minute they are
gone from the files in the data directory (deleted space is zeroed and the write-ahead log truncated; a backup
copy you took earlier still has them). What stays is who sent what to whom and when, its status, and an unsalted
hash of the request used to recognise a resend.

When the recipient declines with a reason or their agent reports back, that text is kept for **30 days** after it
was written, so the sender's devices can fetch it, and is then deleted the same way; an unsalted hash of it stays to
recognise a resent report. A handoff's whole record is deleted **90 days** after its last change. These periods
are fixed. Restoring an older backup can make a device miss status changes made after that backup.

## 6. Backups and upgrades

The whole state is the SQLite database in the volume. To back up, stop the container and copy the volume's
contents. A newer server upgrades the database at startup; an older server refuses to start on a database a
newer one has written, and leaves it unchanged, so you can go back by restoring the backup.

**Upgrading to 0.6.0** changes the database (agent keys, and handoffs that an agent sent) whether or not you turn
agents on. Going back to 0.5.x afterwards needs the backup you took **before** the upgrade: take one.

The server tells spekterm which protocol versions it speaks; spekterm says so plainly when the two do not
match.

## 7. Relaying phones

spekterm's remote access connects a phone directly to its owner's desktop. Away from the desktop's network that
needs a VPN or a port forward. With `RELAY=on`, the server can stand in: the phone and the desktop each connect
to the server, and the server passes the bytes between them.

- **Off until you turn it on**, and each member also has to turn it on in spekterm for their desktop.
- **Blind.** What crosses is the phone's TLS to the desktop, pinned to the desktop's certificate. You cannot read
  or change it. You see which desktop is reached through which grant, when, from where, for how long and how many
  bytes; the log shows tunnel and grant ids, durations and byte counts.
- **Only a member's own phone to that member's own desktop.** The desktop gives each of its paired phones a grant;
  `member list` shows them under the desktop. Revoking the device or removing the member ends them.
- **No push.** The desktop has to be running and connected for its phone to reach it.
- **Load.** Unlike handoffs, a watched terminal streams continuously. Measured on a Synology DS218j (two ARMv7
  cores, 500 MB of memory, Node 22), in the server process:

  | Load | CPU of one core |
  |---|---|
  | 20 idle tunnels (about 160 KiB of memory each) | 0.2 % |
  | 1 tunnel, 64 KiB/s in 1 KiB messages | 6 % |
  | 1 tunnel, 512 KiB/s in 1 KiB messages (the default cap) | 13–16 % |
  | 2 tunnels at the default cap | 26 % |
  | 1 tunnel to a phone on a slow link (kernel socket memory, an upper bound) | 4 %, under 4 MiB |
  | A real phone watching a busy terminal for 16 minutes over a cellular network (about 0.9 KiB/s crossed) | 0.2 % on average |

  The defaults (32 tunnels, 512 KiB/s per tunnel and direction) come from these numbers. On a machine without
  AES instructions (many ARM boards), ChaCha20 is cheaper; the server prefers it when it serves TLS itself. Behind
  a reverse proxy, prefer `TLS_CHACHA20_POLY1305_SHA256` there if your proxy allows it.
- **On other hardware**, measure before changing the limits:

  ```sh
  openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 \
    -keyout /tmp/bench.key -out /tmp/bench.crt -subj /CN=bench
  node scripts/relay-bench.mjs node_modules/ws /tmp/bench.crt /tmp/bench.key          # default cipher
  node scripts/relay-bench.mjs node_modules/ws /tmp/bench.crt /tmp/bench.key chacha   # ChaCha20 preferred
  ```

  It runs on 127.0.0.1 only, for a few minutes, and prints the server process's CPU and memory per scenario.

## 8. Running more than one server

If your team cannot afford its server being down, run more: one **primary** (the server you have) and up to eight
**secondaries** on other machines. spekterm keeps a connection to each and sends through whichever answers; nobody
joins again.

**What it does.** Every server serves at once. A handoff stays on the server it was sent through, with everything that
follows it. Only who is on the team is shared: the team, its members and their devices (with the hash of each device's
secret). Each secondary keeps one connection open to the primary — the only connection a server ever opens — and a
change made on one secondary reaches the others through the primary within seconds.

**What it does not do.**

- A handoff waiting on a server that goes down waits for it to come back. New handoffs go through another server.
- While the primary is down, nobody can join, and a change made on one secondary (a revoked laptop, say) does not
  reach the other secondaries. Run the same command on each secondary to apply it everywhere at once.
- Each server's operator sees the whole membership and the handoffs that pass through their server. Whoever
  controls a secondary, or holds its secret, can add devices to every server: trust each machine as you trust the
  primary.

**Before you start**, everyone on the team needs a spekterm that knows about more than one server. An older one keeps
using the primary only and never receives what is sent through a secondary (it expires after 30 days).

**Adding a secondary**

1. Upgrade the primary to 0.5.0 or later.
2. Make a secret for the secondary: `spekterm-server-admin peer secret`. Each secondary gets its own.
3. On the new machine, start the server on an **empty** data directory — never a copy of another server's data or
   settings — with its own `PUBLIC_URL` and certificate, and:

   ```
   PEER_ROLE=secondary
   PEER_URL=wss://<the primary's address>
   PEER_FP=<the primary's certificate fingerprint, when it is pinned>
   PEER_SECRET=<the secret from step 2>
   ```

   It must be able to reach the primary, and teammates must be able to reach it, as they reach the primary.
4. On the primary, add the next number and restart it:

   ```
   PEER_ROLE=primary
   PEER_1_URL=wss://<the secondary's address>
   PEER_1_FP=<the secondary's certificate fingerprint, when it is pinned>
   PEER_1_SECRET=<the same secret>
   ```

The secondary takes the team from the primary. The first time it links, the primary closes every spekterm connection
once; each reconnects within seconds and starts using the secondary too.

**Checking.** `spekterm-server-admin peer status` shows the role, the team, each link (linked or not, the last
exchange, the last error) and how many handoffs wait on this server. After `device revoke`, `member remove`,
`member rename` or `team name`, the command line says which servers have not heard of the change yet.

**Taking a secondary away**, in this order:

1. Keep it running until `peer status` on it shows no pending handoffs.
2. Remove its `PEER_n_*` from the primary (renumber the later ones so there is no gap) and restart the primary.
   spekterm stops using it.
3. Stop it.

Done the other way round, what it still holds can only expire.

**Restoring a server from a backup.** Start it as usual. A restored primary gets back the members and devices added
after the backup from its secondaries, and until every secondary has given back what it holds it tells unknown
devices to try again later instead of refusing them. If someone joined the restored primary with the handle of a
member it lost, the servers stop sharing and log the handle; remove one of the two members on either server and they
continue.

## 9. Agents outside spekterm

With `AGENTS=on`, an agent that does not run inside spekterm — ChatGPT, Codex, Grok, Claude Code — can hand work to
its user's own spekterm over MCP, and later read how it went. It can send only to the member its key was issued
for, and nothing runs until that member accepts the handoff in their inbox. `docs/agents.md` is the whole contract;
this section is what an operator does.

1. **Reachable over HTTPS.** Set `AGENTS=on` (it needs `PUBLIC_URL`) and restart. The MCP address is `PUBLIC_URL`
   with `wss` replaced by `https`, followed by `/mcp` (`https://team.example.com/mcp`); the server logs it at
   startup. A reverse proxy must forward `/mcp`, `/oauth/` and `/.well-known/oauth-*` as well as the WebSocket paths
   (section 2a; Caddy's `reverse_proxy` forwards everything). Agents hosted on the internet (ChatGPT, Grok) need
   the server reachable from the internet with a certificate from a public authority; a server with a self-signed
   certificate (section 2b) serves only agents that can be told to trust it.
2. **Create a key** for one member and one agent. The secret is printed once; give it to the member for their
   agent and keep no copy.

   | Command | For |
   |---|---|
   | `agent create sam --name Codex` | An agent that can send a header (Codex, Grok's API, Claude Code): a **bearer key**, printed as `<id>.<secret>`. |
   | `agent create sam --name ChatGPT --chatgpt` | ChatGPT: an **OAuth client**, with ChatGPT's redirect URI registered. Printed: client id, client secret and the OAuth endpoints. |
   | `agent create sam --name "Codex login" --oauth --redirect-uri http://127.0.0.1/callback` | Another OAuth client; repeat `--redirect-uri` for more. `https`, or `http` on a loopback address (any port matches). |
   | `agent list` | Keys, their member, kind, redirect URIs, and when each was last used. Never secrets. |
   | `agent revoke <agent-key-id>` | Ends a key and every token issued from it, on the agent's next request. |

3. **Tell the member** how to connect their agent (`docs/agents.md` §7).

**Before issuing keys**, make sure the member's spekterm shows an agent's handoff as "from your agent …": an older
spekterm shows it as from the member themselves, which makes a stolen key's persuasive text more convincing. A key
can put items into its member's inbox, at their hourly rate (shared with their own handoffs), and read the reports
of the handoffs it sent — nothing else. Revoke a key that leaked; removing the member ends their keys too.

**What you see.** Agent keys and the handoffs sent through them are in the database like any other, and the log
names each key's id with every tool call and refused credential, never a secret, token or handoff text. A key
belongs to this server: in a team of more than one server (section 8), create keys on each server the agent should
use; they are not shared.

