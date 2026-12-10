# spekterm-server — Product Requirements

> Status: **approved** · 2026-11-03 · revised 2026-11-06 (relay for one's own phone: §2.4, §7.7, §8.5) · revised
> 2026-11-29/30 (more than one server for the same team: §2.5, §7.8, §8.6) · revised 2026-12-10 (agents outside
> spekterm hand work to their member's own spekterm over MCP: §2.6, §7.9, §8.7; under review)
>
> This document says what spekterm-server is and why. How it is built (module layout, storage schema, the
> exact wire format) belongs in `docs/protocol.md` and in the changes that implement it.

## Contents

1. Summary
2. The problem
3. Goals
4. Non-goals
5. Concepts
6. How it is used
7. Trust model
8. The connection between spekterm and the server
9. Operating the server
10. What changes in spekterm
11. Milestones
12. Risks
13. Open questions

---

## 1. Summary

**spekterm-server is a small server that a team runs for itself so that spekterm users can hand work to
each other.** One person's agent writes a handoff addressed to a teammate; the teammate's spekterm shows it
in the inbox at once if it is open, or the next time it connects if it is not. The teammate reads it, picks
which of their own repositories it belongs in, and gets an agent session that is ready to start. The sender
sees what happened to it: delivered, taken, done.

It is **self-hosted** (one container per team), **open source under MIT**, and spekterm's connection to it
is **off until the user turns it on**. It is a mailbox, a team directory and a presence signal. It runs no
agents and has no access to anyone's repositories.

When the operator allows it, it is also an optional **blind relay for a member's own phone**: the phone reaches
its owner's desktop through the server when it cannot reach it directly, with the phone's TLS still ending at
the desktop (§2.4, §8.5). A direct connection stays the default.

A team that cannot afford its server being down may run **more servers** for the same team: all serve at once, each
keeps the handoffs sent through it, and they share only who is on the team, so spekterm keeps working through
whichever answers and nobody joins again (§2.5, §8.6).

When the operator turns it on, it is also an **MCP server for a member's agents outside spekterm** (ChatGPT, Codex,
Grok and others): with a key the admin issued, such an agent hands work to its own member's spekterm, where it
arrives in the inbox like a teammate's handoff, and later reads what happened (§2.6, §8.7).

## 2. The problem

### 2.1 Within one machine, handoff already works

spekterm already lets an agent hand work to another repository on the same machine: the agent writes a
handoff, spekterm opens a session in the target repository with the handoff as its first prompt, the two
sessions remember each other, the child reports when it is done, and the parent learns the outcome from a
receipt. That is the "handoff feel" this product extends.

### 2.2 Across people, a request is a chat message, and chat messages get ignored

When the work belongs to someone else, because they know that codebase and the sender does not, the request
today is a sentence in chat ("could you fix X in billing-service?"). It fails at several points:

| Where it fails | What happens |
|---|---|
| It is not seen | It is buried in chat. |
| It is seen, but starting is costly | The recipient has to rebuild the context: what is needed, why, what the sender's side expects. |
| It is seen once and forgotten | Nothing brings it back. |
| The sender cannot tell which of these happened | There is no status, so the sender cannot follow up. |

A handoff addresses most of these: it arrives in the inbox with a count and a notification, it turns into a
session with the context already written, it stays until it is dealt with, and its status comes back to the
sender.

### 2.3 Why a server

- **Teammates cannot reach each other's desktops.** People work from home, on different networks. spekterm's
  remote access is a listener that needs the client to reach it, which works for one's own phone on a LAN or
  over Tailscale but not between two people's home machines.
- **Existing chat integrations cost too much to set up.** spekterm can already turn Slack mentions into inbox
  items, but each person has to create a Slack app, choose scopes and handle tokens. In practice teammates do
  not do it. It is also read-only, so nothing comes back to the sender.
- **The handoff feel needs both ends to be spekterm.** Receipts, the session lifecycle and the completion
  report live in spekterm. The middle only has to store and forward.

spekterm's PRD earlier ruled out a relay (2026-09-29), but what it ruled out was a **paid, hosted** relay for
the **same person across machines**, which first-party tooling now covers. This server is a different
thing: **free, self-hosted, between different people**, which nothing else covers.

### 2.4 One's own phone, away from the desk

spekterm's remote access connects the phone **directly** to the desktop: the desktop listens on a TLS
WebSocket port, the phone pins the desktop's self-signed certificate, and there is no relay and no push. On the
same network that just works. Away from it, the phone needs a way in: Tailscale (or another VPN) on both ends,
or a port forward on the home or office router. Each of these is a setup step per person that many people do
not take, and a port forward exposes the desktop's listener to the whole internet.

A member of a team already has something the phone can reach from anywhere: the team's server, which the
desktop keeps a connection to and whose certificate the desktop already verifies. Passing the phone's
connection through it needs no new account, no router change and no VPN. Because the server only forwards
bytes and the phone still pins the **desktop's** certificate, the server cannot read or alter what passes (§7.7).

The costs, and why it is still optional and second:

| Cost | Consequence |
|---|---|
| **A different load.** Terminal output and conversation updates stream for as long as the phone watches, unlike handoffs, which are a few kilobytes now and then. The server may be a small machine (one team runs it on a two-core ARM NAS with 500 MB of memory). | The operator turns relaying on (§9), the server bounds tunnels and throughput, and the cost was measured on that NAS, not estimated: about 6 % of one core for a tunnel at 64 KiB/s, 16 % at the default cap of 512 KiB/s, 160 KiB of memory per idle tunnel (§8.5, `docs/self-hosting.md` §7). |
| **One person's traffic on a team machine.** | Only between a member's own phone and that member's own desktop (§7.7). The operator sees when and how much, not what. |
| **The server reaches the desktop's remote-access TLS endpoint.** Today a server can never reach the listener (§7.1). | Only through a tunnel the desktop itself opens to the same server, for a phone it paired and granted; the desktop still authenticates the phone as on a LAN (§7.7). |
| **Two paths to maintain.** | Direct stays the default and the phone prefers it; the relay is tried only alongside it (§8.5). |

The relay does **not** make the phone reachable while spekterm is closed: there is still no push (§4). The
desktop has to be running and connected to the server.

### 2.5 When the server is down

On 2026-11-27 and 2026-11-28 the first team's server accepted connections but never completed TLS. For two days no
handoff crossed between teammates, and the phone relay was dead. With one server per team, the server is a single
point of failure for everything this product does, and replacing it means every member joins again.

More servers on other machines remove that. Of the ways to have them (2026-11-29):

| | What it means | Why not / why |
|---|---|---|
| Network only | The same certificate and a copy of the data behind one address that moves | Someone or something must move the address; a copy always lags; no help from the apps. Set aside: it is a network setup, not a product feature |
| Primary and replica | B copies everything from A and is promoted when A fails | Promotion is either by hand (the outage lasted two days because nobody acted) or automatic, which two machines cannot do safely: neither can tell "the other is down" from "I cannot reach it", and two primaries would split the handoff history |
| **Independent mailboxes, one membership** | All serve all the time; a handoff stays with the server that took it; only members and devices are shared | Nothing to promote, nothing to switch back, nothing lost; the price is that handoffs waiting on the server that failed wait for it, and spekterm holds a connection to each server |

The third is the one in scope (§8.6). It is how mail servers have long worked: every server accepts, and a message
stays with the server that took it. A team may run one primary and several secondaries (2026-11-30), each secondary
linked to the primary only (a star): with a mesh, every secondary would also link to every other, so that a
revocation could cross while the primary is down, at the cost of a configuration and connections that grow with the
square of the number of servers.

### 2.6 Agents outside spekterm

A member does not do all their thinking in spekterm. A plan worked out with ChatGPT in a browser, a review by Codex, a
question answered by Grok: when it turns into work for one of the member's repositories, today the member copies the
conclusion into a spekterm session by hand. These agents all speak MCP to remote servers, and they cannot reach the
member's desktop, which is usually behind a home or office network and often closed. The team's server is the one
address of the member's that is always up, reachable from the internet, and connected to their spekterm whenever it
runs.

So the server offers those agents one thing (2026-12-10): **hand work to your own member's spekterm, and learn what
became of it.** The handoff waits on the server like any other, arrives in the member's inbox, and passes the same
acceptance gate as a teammate's, because the text was written by an agent outside spekterm. The member's session
reports when it is done, and the agent can read that report.

What it deliberately is not: a way for outside agents to send to teammates (that would skip the sender's confirmation,
§7.3), or to read or drive a desktop (§7.1).
## 3. Goals

- **G1 — Hand work to a person, not to a repository.** The sender addresses a teammate. The recipient decides
  which of their repositories the work belongs in. The sender never needs to know the recipient's folders.
- **G2 — It arrives.** While the recipient's spekterm is connected, a handoff appears in its inbox within
  seconds. While it is not, the server holds the handoff and delivers it on the next connection.
- **G3 — The sender sees what happened.** Delivered, taken (accepted into a session), done (with the
  recipient agent's report), or declined, when the recipient chooses to say so.
- **G4 — The sender sees who is on the team, and who is around.** A team directory, and a presence signal
  each member can turn off.
- **G5 — Any spekterm user can have it.** One container, a short setup guide, no third-party accounts or
  tokens. Joining a team is pasting one invite link.
- **G6 — One's own phone reaches one's own desktop from anywhere**, when the operator allows it and the member
  turns it on: through the server, without a VPN or a port forward, with the phone's TLS still ending at the
  desktop (§2.4).
- **G7 — The team keeps working while its server is down**, when the operator runs more than one: handoffs and the
  phone relay go through whichever server answers, and nobody joins again (§2.5, §8.6).
- **G8 — A member's agents outside spekterm can hand work to that member's spekterm**, when the operator allows it,
  and learn the outcome, with nothing on the desktop opened without the member's acceptance (§2.6, §8.7).

## 4. Non-goals

| Not in v1 | Why |
|---|---|
| **Push notifications** (FCM, UnifiedPush) | A self-hosted server cannot send FCM to the official Android app without the app's Firebase credentials, so it would need an official push gateway. Deferred; v1 notifies only through a connected desktop. The relay (§8.5) does not change this: it carries a live connection, so the desktop must be running. |
| **Remote access to someone else's desktop** | The relay connects a member's phone to that member's own desktop only (§7.7). Reaching a teammate's machine is a different trust question. |
| **The relay as the default path, or instead of direct access** | Direct stays the default and needs no server (2026-11-06). The relay is a second path for members of a team whose operator allows it. |
| **An official hosted instance** | Self-hosting keeps each team's handoffs on its own machine and keeps the maintainer out of everyone's data. |
| **Opening a session without the recipient's approval** | A teammate's handoff is third-party text to the recipient (§7.2). |
| **Handoffs to a group or to "whoever is free"** | v1 addresses one person. Groups raise ownership questions ("who took it?") that should be designed on their own. |
| **Attachments, diffs, files** | v1 carries text. The recipient's agent works in the recipient's own checkout. |
| **Federation between servers** | One team per server, or per group of servers that serve the same team (§8.6). Servers of different teams do not talk to each other. |
| **Replicating handoffs between a team's servers, or promoting one** | Each server keeps the handoffs sent through it (§2.5, §8.6). A handoff waiting on a server that is down waits for it. |
| **A web interface for handing off** | spekterm is the client. The server has an admin command line only. The one page it serves is the OAuth consent page an outside agent's sign-in shows (§8.7). |
| **An outside agent sending to a teammate** | It would carry text to another person without the sender confirming it in spekterm (§7.3). Outside agents hand off to their own member only (§2.6). |
| **An outside agent reading or controlling a desktop** | Sessions, terminals and files stay out of the server's reach (§7.1). |

## 5. Concepts

| Concept | Meaning |
|---|---|
| **Team** | The people who share one server, or several (§8.6). It has a stable id. |
| **Member** | A person on the team, with a display name and a handle unique within the team. |
| **Admin** | Whoever can run the server's admin command line: creates invites, removes members (§13.1). |
| **Device** | One spekterm installation signed in as a member. A member may have several (work laptop, home desktop). |
| **Invite** | A single-use link that lets one person join the team. It expires. |
| **Handoff** | A title and a body, written by the sender's agent and confirmed by the sender, addressed to one member. |
| **Status** | Where a handoff is: `pending` (held by the server), `delivered` (reached one of the recipient's devices), `taken` (accepted into a session), `done` (the session's agent reported completion), `declined`, or `expired`. |
| **Report** | The short result the recipient's agent writes when it finishes, sent back to the sender. |
| **Presence** | Whether a member has a connected device, as far as that member allows others to see. |
| **Relay grant** | A credential a desktop asks the server for and gives to one of its paired phones, so that phone can ask the server for a tunnel to that desktop. Belongs to the desktop's device; revocable on its own. |
| **Primary, secondary** | The servers of a team that runs more than one: one primary and up to eight secondaries. Members join on the primary; all serve handoffs and the relay; each secondary keeps a link to the primary to share the membership. |
| **Agent key** | A credential the admin issues for one member and one named outside agent (ChatGPT, Codex…). It lets that agent hand work to that member only, and read what became of the handoffs it sent. Belongs to the server that issued it; revocable on its own. |
| **Tunnel** | One relayed connection: the phone's WebSocket to the server and the desktop's WebSocket to the server, spliced. It carries the phone's TLS to the desktop, which the server cannot read. |

## 6. How it is used

The example: Alex works in `api-server` and needs a change in `billing-service`, which Sam knows well.

### 6.1 Joining

1. An admin runs the server's invite command and sends the link to Sam.
2. Sam opens spekterm → Settings → Team, pastes the link, and chooses a display name.
3. Sam's spekterm connects and appears in the team directory.

### 6.2 Sending

1. Alex tells the agent in `api-server`: "Hand the billing-side change to Sam."
2. The agent knows which teammates it can hand off to (spekterm tells it when the session starts) and writes
   a handoff addressed to Sam, describing **what is needed and why** in terms of Alex's side, not in terms of
   files in `billing-service`, which it cannot see.
3. **spekterm asks Alex before anything leaves the machine**: it shows the recipient, the title and the full
   body, with **Send** and **Discard**. The body is about to go to another person; Alex reads it first.
4. On **Send**, the agent's receipt says the handoff was sent. Alex's spekterm lists it among **Sent** handoffs
   with its status.

### 6.3 Receiving

1. If Sam's spekterm is open, the handoff appears in the inbox within seconds, with a count and a desktop
   notification, exactly like any other inbox item. If it is closed, it appears when Sam next opens it.
2. The item shows **who** sent it, verified by the server, not taken from the text.
3. Sam reads the body, chooses the folder (`billing-service`), and accepts. spekterm opens an agent session
   there with the handoff as its context and the first prompt **filled in but not sent**: Sam presses Enter.
4. Alex's status turns to **taken**.

Sam may also decline, optionally with a sentence of reason. Dismissing the item without declining leaves
Alex's status at **delivered**: a dismissal is not announced unless Sam chooses to say so.

### 6.4 Coming back

1. When Sam's agent finishes, it writes its report, as a handed-off agent does on one machine today.
2. Sam's spekterm sends the report to the server; Alex's status turns to **done** and Alex gets a
   notification with the summary.
3. If Alex's spekterm is closed, the status and the report wait on the server.

### 6.5 Following up

Alex's **Sent** list shows every handoff with its status and how long it has been there. A handoff that is
still **delivered** after a while is Alex's cue to talk to Sam. spekterm does not nag Sam on Alex's behalf.

## 7. Trust model

### 7.1 What the server is trusted with

The server is run by the team, for the team. It is trusted to **store and forward** and to **vouch for who
sent what**. It therefore sees:

- the team directory and presence,
- each handoff's sender, recipient, times and status,
- **each handoff's title, body and report**, in v1: there is no end-to-end encryption (§13.1). The setup
  guide says so, so that every member knows the operator can read them,
- with agents on (§8.7), which outside agents each member uses and when, and the same text of the handoffs they send.

It is **not** trusted to make anyone's spekterm do anything else. The only effects a server can cause on a
desktop are: an item appears in the inbox, a sent handoff's status changes, the directory and presence
change, when the member turned the relay on, the desktop opens a tunnel back to the same server for one
of its own grants (§7.7), the team's primary server names the team's other servers, to which the desktop then
connects with the same credential (§7.8), and the device stops using a credential that the primary server refuses or
that any server ends as revoked (§7.8). That list is an allow-list in the protocol (§8.2), and spekterm rejects
anything outside it. In particular, a server can never open a session, type into a terminal, read a file, or reach the
remote-access listener on its own (§7.7 for the relay, which the desktop opens itself).

### 7.2 The recipient: a teammate's handoff is third-party text

On one machine, a handoff opens without asking because the user's own agent wrote it. Across people, the
body was written by someone else's agent, so for the recipient it is third-party text, like a Slack mention:

- It goes through the inbox's **acceptance gate**: the recipient reads the full body before accepting.
- The recipient **chooses the folder**.
- The first prompt is **filled in, never sent**.
- The text is normalized as the inbox does today. Its **length limit is the same as a same-machine
  handoff's** (currently 20,000 characters, the amount the receiving agent can read in one go), not the
  inbox's 4,000-character limit for other third-party text such as Slack. A handoff is the same kind of
  thing whether it crosses a repository or a person, so the sender's agent works with one limit, and a
  body that fits on one machine is never refused for going to a teammate. The cost is that the recipient
  may have a longer text to read before accepting; the 4,000 limit for other sources does not change.
  The server enforces the same limit, so an oversized body is refused at send time, not at delivery.
- The **sender's identity** is a verified field supplied by the server, never parsed from the text.

### 7.3 The sender: nothing leaves without the user seeing it

A handoff to a teammate carries context from the sender's work (paths, snippets, plans) to another person.
The agent can write it, but **spekterm sends it only after the user confirms** it on the desktop. There is no
setting that sends automatically in v1.

### 7.4 Credentials

- Each device has its own credential, issued when it joins, stored **only as a hash** on the server and
  revocable on its own.
- On the desktop the credential lives in spekterm's secrets file (mode 0600, as its Slack token). spekterm never
  hands it to a terminal or an agent, but any program running as the same user can read that file, agents'
  shell commands included (§13.1).
- Invites are single use and expire (default 7 days).
- An agent key (§7.9) is stored only as a hash, shown once when the admin creates it, and revocable on its own. A key
  meant for OAuth is accepted only to obtain short-lived tokens, never as a bearer credential by itself.

### 7.5 Transport

- **TLS only.** The server is expected behind a normal TLS terminator (for example a reverse proxy with an
  ACME certificate). spekterm refuses an address that is not `wss`.
- An invite may carry the certificate's fingerprint. If it does, spekterm pins it, which lets a team run with
  a self-signed certificate on a private network.

### 7.6 Abuse within a team

The team is small and its members are known, so v1 relies on admin removal, plus per-member rate limits
(handoffs per hour) so that a looping agent cannot flood a teammate's inbox.

### 7.7 The relay

- **Blind.** The server splices bytes between the phone's and the desktop's WebSockets and never terminates
  the phone's TLS to the desktop. The phone pins the **desktop's** certificate inside the tunnel exactly as on a
  LAN, and the desktop authenticates the phone with its per-device credential exactly as on a LAN (spekterm's
  remote protocol). Pairing stays direct: a relayed connection cannot use a pairing code. The server can delay,
  drop or cut a tunnel; it cannot read or alter one.
- **What the server sees**: which member's which desktop is reached through which grant, when, from which
  address, for how long, and how many bytes each way.
- **Only one's own phone to one's own desktop.** A grant is issued to a desktop device over that device's
  authenticated connection, and a tunnel opened with it reaches only that device. The desktop hands the grant
  only to phones it has paired, over their authenticated connection. Removing the member, revoking the device,
  or the device leaving ends its grants and tunnels.
- **The server cannot make the desktop connect elsewhere** than to the team's servers: the one it joined, and the
  other servers that one names when the team runs more than one (§7.8). The request for a tunnel carries no address: the
  desktop opens the tunnel to the same server, with the same certificate check, as its team connection, and only
  for a grant it holds.
- **What a dishonest operator can do with it** is reach the desktop's remote-access TLS endpoint, as anyone on
  the desktop's LAN can when remote access is on. It still needs a phone's credential to get any further. A member who does not accept that leaves the relay off; it is off until they turn it on.
- **A grant is a credential.** Whoever holds one can ask for tunnels to that desktop (and still has to pass the
  desktop's own authentication). The server stores only a hash; the desktop revokes a phone's grant when it
  unpairs that phone.

### 7.8 More than one server

- **What crosses between them** is the membership only: the team, its members and devices, with the hashes of the
  device credentials, so one credential works on every server. Never handoff text, reports, invites or relay grants.
- **Each operator sees** the whole membership and the handoffs that pass through their own server. A team that runs
  several servers trusts every operator as it trusts one today.
- **The desktop connects only to servers a trusted server named.** The other servers' addresses and pins come from
  the server the device joined (the primary), over its checked connection, and each only once it has linked to the
  primary; nothing else can add a server. A dishonest operator of the primary gains nothing new by naming more: it
  already holds every credential's hash and can act as any device on its own server. Every named server can offer
  tunnels like the first (§7.7).
- **Each server can add devices on the others.** The membership is merged both ways, so whoever controls a secondary,
  or holds its secret, can add a device to any member on every server. A team trusts all its machines alike.
- **A broken secondary cannot cost the team its credentials.** spekterm discards a credential only when the primary
  refuses it or a server ends a connection because the device was revoked; a secondary that lost its configuration
  or its data is set aside instead.
- **A revocation reaches the other servers** within seconds while they reach the primary, and when they next do
  otherwise; the command line says which servers have not heard of it yet, and running the same command there applies
  it at once. While the primary is down, a revocation made on one secondary does not reach the others until it is
  back. spekterm stops using a server that refuses the credential, and discards the credential only when the primary
  refuses it or a server ends a connection because the device was revoked.
- **Each secondary makes one outbound connection**, to the primary, which the operator configured (§9).

### 7.9 Agents outside spekterm

- **Only to its own member.** An agent key sends to the member it was issued for, never to anyone else (§4).
- **The member accepts on arrival, not before sending.** No confirmation on the desktop precedes the send
  (2026-12-10): the member asked their agent for it. Some agents also ask before a write, which is not relied on. On
  arrival the text is third-party, like a teammate's (§7.2): read in full, folder chosen, prompt filled in and never
  sent. The server marks the item with the key it came through, so spekterm can say "from your agent ChatGPT".
- **The agent sees only what it sent.** The status of each handoff it sent and, once done, the report. The report is
  returned because the member's own session wrote it for the member's own agent; between people it stays third-party
  (§13.1).
- **A stolen key** can put items into one member's inbox, at that member's hourly rate, and read the reports of the
  handoffs that key sent. It cannot read anything else, send to anyone else or reach a desktop. Unlike a stolen device
  secret (§13.1), it can read a report the member's own session wrote, so a persuasive handoff that the member accepts
  as their own agent's could bring something back. The inbox's "from your agent" label (§10) and reading before
  accepting are what stand in the way. The admin revokes a key on its own.
- **No new outbound connection.** OAuth clients are registered by the admin with the key; the server never fetches a
  client's metadata.

## 8. The connection between spekterm and the server

### 8.1 Shape

spekterm opens **one outbound WebSocket over TLS** to the server while the feature is on and keeps it open,
reconnecting with backoff. Everything flows over it: the server pushes new handoffs, status changes,
directory and presence; spekterm sends handoffs, acknowledgements, status changes and reports.

This is spekterm's first long-lived outbound connection that it opens on its own. It is off by default, it
goes only to the address the user entered, and spekterm's documentation of its network behavior says so.

### 8.2 Messages (outline)

The exact format lives in `docs/protocol.md`, with a test that holds the document and the server's accepted
operations to the same list, as spekterm does for its remote protocol.

| Direction | Message | Purpose |
|---|---|---|
| desktop → server | `hello` | Authenticate the device, negotiate the protocol version. |
| desktop → server | `handoff.send` | Send a confirmed handoff to a member. |
| desktop → server | `handoff.received` | Acknowledge that an item is safely in the inbox (moves it to `delivered`). |
| desktop → server | `handoff.update` | `taken`, `declined` (with an optional reason), `done` (with the report). |
| desktop → server | `handoff.sync` | Resume the sender's list from the last seen change; then receive `handoff.status`. |
| desktop → server | `presence.set` | Visible or hidden. |
| server → desktop | `handoff.incoming` | A handoff for this member. |
| server → desktop | `handoff.status` | A status change on a handoff this member sent. |
| server → desktop | `team.directory` | Members, display names, presence. |

### 8.3 Delivery guarantees

- A handoff is held until **one** of the recipient's devices acknowledges it, then removed from the other
  devices' queues. It is delivered into one inbox, not into every machine the recipient owns.
- Every message carries an id; both sides drop duplicates, so a reconnect never makes a second inbox item or
  a second notification.
- A handoff not delivered within the retention period (default 30 days) becomes `expired`, and the sender is
  told.

### 8.4 Reserved for later

The protocol keeps room for **end-to-end encryption**: a handoff's title, body and report travel as one payload
with an encryption marker, which v1 always sets to "not encrypted". Adding encryption later is a new marker
value, not a new message format.

The room it kept for **additional channel types** on the same connection was for the phone relay. The relay
uses it for its control messages only; the relayed bytes travel on connections of their own (§8.5).

### 8.5 The phone relay

The exact format lives in `docs/protocol.md`; the design is in the `phone-relay` change.

- **Control on the team connection, bytes on their own connections.** The desktop asks for grants and is told
  of a waiting phone over its existing team connection. Each tunnel is two new WebSockets to the server, one
  from the phone and one that the desktop opens for it, carrying binary frames only. The team connection stays a
  text protocol for handoffs, a busy terminal never delays a handoff, and each tunnel has its own flow control.
- **Opt-in at both ends.** The operator turns relaying on (§9); the member turns it on in spekterm for their
  desktop, which then gives each paired phone a grant.
- **The phone prefers direct.** It tries the desktop's own addresses first and the relay alongside them,
  slightly later, so that on the same network the direct path wins.
- **Bounded.** The server caps tunnels in total and per desktop, how often a grant may open one, and the
  throughput of each; the defaults are set from measurements on a small ARM machine.
- **No resumption.** A tunnel ends when either side's connection ends, when the server restarts, or when its
  grant or device is revoked. The phone reconnects as it does after any drop; spekterm's remote protocol already
  resumes a terminal and a conversation after reconnecting.
- **Still no outbound connections.** Both legs of a tunnel connect to the server.

### 8.6 More than one server

The exact format lives in `docs/protocol.md`; the design is in the `server-failover` change.

- **All serve at once.** spekterm holds a connection to each. New handoffs go to the primary while it answers,
  otherwise to the next server in the team's order; there is no switch to make and none to undo.
- **A handoff stays with the server that took it**: delivery, acknowledgement, reports and the sender's status all
  happen there. A handoff waiting on a server that went down waits for it; new ones go through another.
- **Members join on the primary.** Leaving, renaming and revocation work on every server and reach the others through
  the primary.
- **Existing members do nothing.** When a secondary first links, the primary has every desktop reconnect, and each
  learns the secondary's address and pin and starts using it; the invite link does not change.
- **The relay** gets a grant on each server; the phone tries the primary's relay, then each secondary's.
- **The operator adds secondaries** after the team runs a spekterm that knows about more than one server; an older
  spekterm keeps using the primary only.

### 8.7 The MCP endpoint

The exact surface lives in `docs/agents.md`; the design is in the `agent-access` change.

- **On the same port**, at `/mcp`, with the OAuth endpoints and their metadata beside it, all derived from the
  server's public address. Off until the operator turns it on (§9).
- **Two ways in.** An agent that can send a header uses the key as a bearer token. One that only signs in through MCP's
  OAuth (ChatGPT) is given the key as a pre-registered client and goes through a consent page.
- **Three tools**: hand off, get one handoff's status and report, list the latest it sent.
- **The desktop changes nothing to receive them.** An agent's handoff is an ordinary inbox item from the member;
  `handoff.incoming` adds which key sent it. It is not in the member's Sent list, because the member is its recipient.
- **Hosted agents need a certificate from a public authority** and an address on the internet; a team on a private
  network with a pinned certificate serves only agents that can be told to trust it.

## 9. Operating the server

- **One container**, one data directory (SQLite), one port. Node 22, matching spekterm's toolchain.
- **Admin command line** inside the container: create an invite, list members and devices, remove a member,
  revoke a device.
- **Retention.** A handoff's title and body are deleted when it is delivered or expires; a decline reason or
  report 30 days after it was written; the record the sender's list needs 90 days after its last change. The
  periods are fixed.
- **Backups** are a copy of the data directory.
- **Upgrades.** The server states the protocol versions it speaks; spekterm says plainly when its version and
  the server's do not meet, instead of failing silently.
- **No outbound connections** from the server. It accepts connections and makes none; both legs of a relay
  tunnel connect to it. The one exception: each of a team's secondary servers keeps one connection to its
  primary (§8.6), to the address the operator configured.
- **More servers are optional** and off until the operator configures the primary and each secondary for each other.
  A secondary starts from an empty data directory and takes the team from the primary.
- **Relaying is off until the operator turns it on**, because it is a different load from handoffs and carries
  members' own traffic (§2.4). Its limits (tunnels in total and per desktop, throughput per tunnel) are settings
  with defaults measured on a small ARM machine. The log shows each tunnel's duration and byte counts, never
  its content.
- **Agents are off until the operator turns them on** (`AGENTS`), and need the server's public address. The admin
  command line creates, lists and revokes agent keys; a key is printed once.

## 10. What changes in spekterm

These are done in the spekterm repository, in their own OpenSpec changes, after this PRD is approved. Listed
here so the boundary is clear.

- **Settings → Team**: join with an invite link, the server address, this device's name, presence visibility,
  leave the team.
- **Handoff to a person**: the outbox accepts a teammate as a target. The agent's introduction points to a
  teammates file (the rules and the list live in the file), so the introduction's fixed size budget (the CLI
  keeps only a preview past 10,000 characters) grows by a line, not by the team.
- **Send confirmation** (§7.3) and agent receipts for the new outcomes (waiting for confirmation, sent,
  discarded, refused).
- **Inbox**: a new source, "teammate", going through the existing acceptance gate, folder choice and filled
  prompt, with the same-machine handoff's body limit instead of the third-party one (§7.2). Decline with an
  optional reason.
- **Sent list**: the sender's handoffs to teammates and their status; a notification on **done**.
- **Report back**: when a session that came from a teammate's handoff reports completion, the report goes to
  the server.
- **spekterm's own PRD** (§7.6 and §10) is revised: the relay ruled out on 2026-09-29 was a paid, hosted,
  same-person relay; a free, self-hosted relay between people is now in scope.
- **Network documentation**: the website's "Data and network" page and spekterm's network-surface test
  account for the new outbound connection.

A paired phone needs no change to see these items: they are ordinary inbox items, which remote access
already lists.

For the relay (§8.5), in spekterm:

- **Settings → Team**: "Reach this desktop from the phone through the team server", off by default, shown only
  when the server offers relaying and remote access is on.
- **Grants**: one per paired phone, asked for when the setting is turned on or a phone is paired, given to the
  phone over its authenticated remote connection, revoked when the phone is unpaired, the setting is turned off
  or the device leaves the team.
- **Tunnels**: on the server's request, open a tunnel to the same server with the team connection's certificate
  check, for a grant the desktop holds, and hand its byte stream to the remote-access listener as one more
  incoming connection. The listener's rules (credential checks, failure throttling, connection limits) apply as
  on a LAN, with throttling keyed by grant instead of address.
- **spekterm's own PRD and documentation**: its remote access no longer says "no relay"; the network-surface
  test and the website's "Data and network" page say that, with the setting on, the desktop opens a tunnel to
  the team server when one of its phones asks.

For more than one server (§8.6), in spekterm:

- **The membership holds a list of servers**, learned from the primary, and the desktop keeps a connection to each.
- **Inbox, Sent list and outbox per server**: an item is acknowledged and reported to the server that delivered it;
  the Sent list keeps a position per server and shows a handoff resent through another server once.
- **Settings → Team** shows every server and which are connected.
- **The relay** asks each server for its own grant per phone and gives the phone all of them.

For agents outside spekterm (§8.7), in spekterm:

- **Inbox**: an item whose `handoff.incoming` names an agent shows "from your agent <name>" instead of the member's
  own name; it stays third-party text. Nothing else is needed: an older spekterm shows it as from the member.

In spekterm-android:

- **Two paths**: with a grant from its desktop, the phone tries the relay alongside the desktop's own addresses,
  later than them, and shows which path it is on.
- **Two certificate checks**: the server's (pinned when the team's invite pinned it, otherwise the system's
  trust store) for the outer connection, and the desktop's pin, unchanged, for the TLS inside the tunnel.
- **More than one server**: keep a grant per server and try the primary's relay, then each secondary's (§8.6).

## 11. Milestones

| | Delivers |
|---|---|
| **M0** | `docs/protocol.md`; server skeleton with teams, invites, devices, the connection and the admin command line. |
| **M1** | Send and receive: a handoff confirmed on one desktop arrives in another desktop's inbox, now or on the next connection. |
| **M2** | The way back: `taken`, `declined`, `done` with the report; the sender's list and notification. |
| **M3** | Directory and presence. |
| **M4** | The phone relay (§8.5): grants, tunnels and limits on the server; the desktop and the phone in their own repositories. |
| **M5** | More than one server (§8.6): the peer links and shared membership on the server; holding every server in the desktop and the phone, in their own repositories. |
| **M6** | Agents outside spekterm (§8.7): agent keys, the MCP endpoint and OAuth on the server; the inbox's "from your agent" label in spekterm. |

M1 alone already addresses "it was not seen". M2 is what addresses "the sender cannot tell".

## 12. Risks

| Risk | Mitigation |
|---|---|
| **Requests are still ignored.** A tool cannot make someone care. | Lower the cost of starting (a ready session) and make the state visible to the sender; the social part stays social. |
| **Nobody runs the server.** Self-hosting is a hurdle for small teams. | One container, a guide that fits on a page, sensible defaults, no external dependencies. |
| **Presence feels like surveillance.** | Each member can hide; presence means only "a device is connected". |
| **The agent introduction outgrows its budget.** | Teammates are not listed in the introduction; it points to a teammates file, so its size does not grow with the team. |
| **Version skew** between desktops and the server. | Versioned protocol, explicit "incompatible" state in spekterm. |
| **The handoff body reveals more than the sender meant.** | The sender confirms the full text before it is sent (§7.3). |
| **Relayed streams overload a small server** and slow handoffs for the team. | Off until the operator turns it on; tunnels and throughput capped, with defaults measured on a two-core ARM NAS; handoffs stay on their own connections. |
| **A team's only server goes down** and nothing crosses until someone fixes it. | Optional additional servers (§8.6). |
| **A revocation does not reach a server that cannot reach the primary, or, while the primary is down, the other secondaries.** | The command line names the servers that have not heard of it and the same command can be run there; spekterm stops using a server that refuses the credential, and discards it only when the primary refuses it (§7.8). |
| **An agent key leaks** from an agent's configuration. | It reaches one member's inbox, at their rate, through the acceptance gate, and reads only its own handoffs' reports; the admin revokes it (§7.9). |
| **Hosted agents change how they connect** (MCP's transport and sign-in were revised in 2026). | The MCP layer is the protocol authors' SDK, pinned and tested in both protocol eras; the agents tried are listed in `docs/agents.md`. |
| **The relay widens the desktop's exposure.** | Blind relay, desktop's certificate pinned inside the tunnel, the desktop's own authentication unchanged, off until the member turns it on (§7.7). |

## 13. Open questions

None at present.

### 13.1 Decided (2026-11-03)

- **One team per server** in v1, as drafted.
- **A dismissal tells the sender nothing**; only a decline does (§6.3).
- **`done` follows the recipient agent's report** and does not need the recipient to confirm, as on one
  machine today.
- **A handoff is delivered to one of the recipient's devices** (§8.3), accepted as a trade-off: it may land
  on a machine the recipient is not using at the moment.
- **A teammate handoff has the same body limit as a same-machine handoff** (§7.2).
- **No end-to-end encryption in v1**; the protocol reserves room for it (§8.4). The operator is the team
  itself and bodies are deleted after retention, so the threat is small. Encryption that actually holds
  against a dishonest server needs key verification between people and handling for each member's several
  devices (adding, revoking), which is about a milestone of its own; without verification it would only look
  safe. It would also stop the server from checking the body limit (§7.2). Revisit if teams want to run the
  server on a machine they do not trust, or to share one server between teams.
- **The admin is whoever runs the admin command line** in v1. There is no admin operation over the
  connection, so no member carries an admin flag; access to the container is the control. A later version
  that adds admin operations to spekterm adds the flag then (server-foundation, design D9).
- **Leaving from a member's last device leaves the team**: the member is removed, the handle freed and their
  device invites cancelled, so "leave the team" in Settings (§10) means what it says and no member without
  devices keeps receiving handoffs. The admin revoking a device does not remove the member, so a lost
  machine can be replaced with a device invite (server-foundation, design D10).
- **The device secret stays in spekterm's secrets file** (0600), not the OS keyring (2026-11-03). Accepted
  consequence: an agent's shell command can read it and, with it, connect as the user and send handoffs
  without the desktop's confirmation (§7.3); the hourly rate (§7.6) and revoking the device are the limits.
- **The sending agent learns the status, not the report** (M2, 2026-11-03; was open question 1). The sending
  session sees `taken`, `declined`, `done` and `expired` through its relations file, as it sees a same-machine
  child's state. The report and the decline reason are written by another person or their agent, so they are
  third-party text to the sender's agent: spekterm shows them to the user in the Sent list and does not put them
  into the agent's context on its own; the user can pass them on (§7.2) (handoff-return, design D10).
- **Titles are not kept for the sender's other devices** (M2, 2026-11-03). The server deletes title and body on
  delivery, so a sent handoff appears without its title on the sender's other devices or after reinstalling; the
  sending device keeps its own copy. Keeping titles would make them the one piece of text the server holds for
  90 days (handoff-return, design D9).
- **Repository**: `spekhq/spekterm-server` on GitHub, public (2026-11-04; was open question 2).
- **The phone relay is in scope, as a second path** (2026-11-06; was a v1 non-goal). Direct access stays the
  default; for a member of a team whose operator allows it, the relay is an optional second path to their own
  desktop (§2.4, §8.5). It does not replace direct access and does not add push.
- **Failover is in the protocol, with independent mailboxes and one membership** (2026-11-29). A team may run more
  than one server; the apps know them all. Of the architectures weighed (§2.5), network-only failover was set aside as
  a network setup rather than a product feature, and primary-plus-replica because promotion is either slow by hand or
  unsafe automatically with two machines. All servers serve at once, each keeps its own handoffs, and only the
  membership is shared (§8.6).
- **Any number of servers, in a star** (2026-11-30): one primary and up to eight secondaries, each secondary linked to
  the primary only. A mesh was weighed and set aside (§2.5).
- **Outside agents hand work to their own member, over MCP on the team server** (2026-12-10). The first scenario is an
  agent such as ChatGPT handing work to its member's own spekterm; sending to teammates is not in scope (§2.6, §4).
- **No confirmation on the desktop before an outside agent's handoff is sent** (2026-12-10); the inbox's acceptance
  gate on arrival is the confirmation (§7.9).
