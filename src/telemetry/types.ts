/** A UTC ISO 8601 timestamp. Validate incoming strings at the WebSocket boundary. */
export type Timestamp = string

export type SensorId = string

export type SensorQuality = 'good' | 'uncertain' | 'bad'

export interface SensorMetadata {
  id: SensorId
  label: string
  unit: string
  expectedIntervalMs: number
}

export interface SensorReading {
  value: number
  observedAt: Timestamp
  quality: SensorQuality
}

/** Full current state for one sensor, sent when its socket connects or resyncs. */
export interface SnapshotMessage {
  type: 'snapshot'
  epoch: string
  sensor: SensorMetadata
  /** Latest sequence number for this sensor within this server epoch. */
  seq: number
  reading: SensorReading
  serverTime: Timestamp
}

/** A new reading for one sensor. Its seq increases by one for each update. */
export interface UpdateMessage {
  type: 'update'
  epoch: string
  sensorId: SensorId
  seq: number
  reading: SensorReading
  serverTime: Timestamp
}

/** Confirms the connection is responsive, not that any sensor has a fresh reading. */
export interface HeartbeatMessage {
  type: 'heartbeat'
  epoch: string
  serverTime: Timestamp
}

export type TelemetryMessage =
  | SnapshotMessage
  | UpdateMessage
  | HeartbeatMessage
