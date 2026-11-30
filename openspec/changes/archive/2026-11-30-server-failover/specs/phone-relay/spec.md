## MODIFIED Requirements

### Requirement: Accepting or refusing a tunnel on the desktop

A desktop that received `relay.incoming` SHALL be able to refuse it with `relay.refuse { tunnel }` on `/connect`,
answered `{}` also for a tunnel that is unknown or not its own (which it does not affect). To accept, the desktop
opens `/relay` and sends `relay.accept { protocol, deviceId, deviceSecret, tunnel }`, checked in this order:
protocol version, relaying on, parameters, the device credential (`AUTH_FAILED`; `DEVICE_NOT_SYNCED` for a
device the server does not know where `hello` answers it, `team-servers`), and that the tunnel is pending and was offered to that device
(`TUNNEL_UNKNOWN`). On success the server SHALL answer the desktop `{ protocol }`, then the phone, then splice. A
`/relay` connection SHALL NOT count as the device's `/connect` connection: it SHALL NOT replace it and SHALL NOT be
offered handoffs.

#### Scenario: Refused
- **WHEN** the desktop answers `relay.incoming` with `relay.refuse`
- **THEN** the phone is answered `DESKTOP_REFUSED` and the tunnel is no longer pending

#### Scenario: Another device accepts
- **WHEN** a different device of the same member sends `relay.accept` with a tunnel id offered to the first
  device
- **THEN** it is answered `TUNNEL_UNKNOWN`, and the first device can still accept

#### Scenario: Accepting does not replace the team connection
- **WHEN** the desktop accepts a tunnel while its `/connect` connection is open
- **THEN** the `/connect` connection stays open and keeps receiving handoffs

#### Scenario: Unknown device on a secondary
- **WHEN** a secondary with relaying on receives `relay.accept` with a device id it does not know
- **THEN** it answers `DEVICE_NOT_SYNCED` and closes the leg with 4003 one second later
