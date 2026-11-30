# Telemetry dashboard performance baseline

Measured on November 30, 2026 with the production bundle, the local mock
WebSocket server, and a DOM harness. The dashboard opened 100 sockets in both
cases. Each sensor retained 120 readings before the ten-second sample. Temporary
instrumentation counted `App` and `TelemetryPane` render calls and timed
`buildChart` with `performance.now()`. The instrumentation is not in the app.

| Selected sensors | Chart points | `App` renders / 10 s | Telemetry pane renders / 10 s | Chart build median | Chart build p95 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 3 | 360 | 0 | 10 | 1.42 ms | 1.84 ms |
| 100 | 12,000 | 0 | 10 | 13.59 ms | 17.33 ms |

Selecting all 100 produced 100 reading rows and 100 SVG paths. During steady
updates, the header and sensor sidebar did not rerender. The telemetry pane
rendered once per second, showing that notifications from the 100 sockets were
batched into one frame for the selected sensors. The connection summary does
rerender while sockets are initially opening, as expected.

These timings cover chart model calculation and React render calls. A DOM
harness cannot measure real browser layout, SVG paint, frame rate, or interaction
latency. The 100-sensor chart calculation alone approaches a 16.7 ms frame
budget; a browser performance trace is the next check before deciding whether
to cache parsed timestamps, reduce path work, or move chart computation off the
main thread.
