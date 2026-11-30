# Mission Control Telemetry Practice

A read-only React dashboard for 100 simulated sensor feeds. All values and
ranges are fictional and are not operating limits for hardware.

## Run locally

Use Node 22. In the project folder, install dependencies once:

```bash
nvm use 22.23.1
npm install
```

Start the simulator in one terminal, then the dashboard in another:

```bash
npm run sensor
```

```bash
npm run dev
```

Open the URL printed by Vite. The dashboard requests sensors `1` through
`100`, opens up to eight connection attempts at a time, and lets you chart
any selection from zero to 100 sensors. Search the sensor list or use
**Select all 100** and **Clear**. The current chart keeps at most 120 readings
per sensor. Its lines use separate value scales so different units can share
the trend view.

The server listens at `ws://127.0.0.1:8080/sensors/:id`. If port 8080 is in
use, point both processes at another port:

```bash
SENSOR_PORT=8081 npm run sensor
VITE_SENSOR_WS_BASE_URL=ws://127.0.0.1:8081 npm run dev
SENSOR_WS_BASE_URL=ws://127.0.0.1:8081 npm run verify:sensors
```

## Simulate failures

Enter these commands in the server terminal:

| Command | Effect |
| --- | --- |
| `p 7` | Pause readings from sensor 7; its socket stays open and sends idle heartbeats. |
| `r 7` | Resume sensor 7. |
| `d 7` | Disconnect only sensor 7's subscribers. |
| `quality 7 bad` | Mark subsequent sensor 7 readings as bad quality. Use `uncertain` or `good` to change it again. |
| `q` | Stop the simulator. |

The dashboard retains the last reading while a feed reconnects. Each new
socket receives a current `snapshot`, then future `update` messages. The
simulator does not retain history, so reconnecting cannot restore missed
readings. Same-epoch sequence gaps appear as **Data missing**; a server
restart changes the epoch and appears as **Continuity unknown**. Chart lines
break at either gap. A heartbeat proves connection liveness without making
an old sensor reading fresh.

If two messages reuse a sequence number with different readings, the hub keeps
the last accepted reading, marks the feed inconsistent, and reconnects for a
new snapshot. This is a stream integrity problem, not a sensor quality flag.
Automatic reconnects use per-sensor exponential backoff with jitter, capped at
30 seconds. The delay resets after 30 seconds of stable live connection.
After a 10-second outage, the row offers **Retry now** for that sensor; the
manual request still uses the shared eight-at-a-time connection limit and a
five-second cooldown. A server policy rejection requires a manual retry.

Reading quality is separate from connection and freshness. Use `quality 7 bad`
or `quality 7 uncertain` in the simulator terminal to exercise the dashboard's
quality indicators, then `quality 7 good` to restore normal readings.
Non-good readings are shown as markers and excluded from continuous trend lines.

The hub and message contract are in `src/telemetry/`. A future history API
will need stored samples before it can backfill gaps.

## Verify

```bash
npm run verify:sensors  # 100 Node WebSocket clients against a running simulator
npm test                # hub unit tests and real simulator integration test
npx playwright install chromium-headless-shell  # one-time browser install
npm run test:e2e        # Chromium: 100 browser sockets and dashboard flows
npm run lint
npm run build
```

The browser test starts its own simulator on port 18080 and a production
preview on port 15173. It checks 100 real browser sockets, selection, stale
readings, targeted reconnect, a server restart, a deliberately dropped
update, sensor quality, manual retry, and the narrow layout.

The tests are intentionally layered: hub unit tests cover sequence rules,
batching, isolated retries, freshness, and bounded history; the integration
test exercises simulator terminal controls; Chromium exercises the visible
dashboard. Backfill and historical-range tests belong with the future history
API. Sustained high-rate load, background-tab recovery, and other browsers
are later performance and compatibility work.

## Interface references

The compact telemetry tree, UTC plot, and status table draw on public
[NASA Open MCT](https://ammos.nasa.gov/openmct/) and
[NASA Launch Services console](https://public.ksc.nasa.gov/lsplaunch/console/)
examples. Sensor grouping and separate connection health follow the public
[ESA Orion console](https://blogs.esa.int/orion/2022/12/05/how-to-fly-orion-command-and-data-handling/)
description. This is an independent practice project.
