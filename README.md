# Mission Control Telemetry Practice

A read-only practice dashboard backed by simulated sensor data. The sensor
values and ranges are fictional; they are not operating limits for hardware.

## Run the mock telemetry server

Use Node 22. In the project folder:

```bash
nvm use 22.23.1
npm install
npm run sensor
```

The server listens at `ws://127.0.0.1:8080/sensors/:id`, where `:id` is an
integer from `1` through `100`. Open another terminal in the same folder to
check all 100 feeds:

```bash
npm run verify:sensors
```

The verification connects 100 clients, checks each sensor's snapshot and
updates, confirms that closing one client leaves the others updating, and
checks that an unknown sensor ID is rejected.

If port 8080 is already in use, start the server with another port and point
the verification script at it:

```bash
SENSOR_PORT=8081 npm run sensor
SENSOR_WS_BASE_URL=ws://127.0.0.1:8081 npm run verify:sensors
```

## Simulate failures

Type these commands in the server terminal:

| Command | Effect |
| --- | --- |
| `p 7` | Pause readings from sensor 7; its socket stays open and receives idle heartbeats. |
| `r 7` | Resume sensor 7. |
| `d 7` | Disconnect only clients subscribed to sensor 7. |
| `q` | Stop the server. |

The server advances all unpaused sensors with one timer. Each sensor has its
own sequence number and latest observation time. A new connection receives a
snapshot for its sensor, then only that sensor's updates. Heartbeats describe
connection health and never refresh a sensor's observation time. The message
contract is in `src/telemetry/types.ts`.

## Frontend

`npm run dev` starts the Vite app. The React dashboard and shared connection
manager are the next implementation step; the current page is still Vite's
starter screen.
