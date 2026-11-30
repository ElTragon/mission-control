import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { telemetryHub } from './TelemetryHub.ts'
import type { ConnectionSummary, SensorView } from './TelemetryHub.ts'
import type { SensorId } from './types.ts'

const subscribeSummary = (listener: () => void) => telemetryHub.subscribeSummary(listener)
const getSummary = () => telemetryHub.getConnectionSummary()

export function useConnectionSummary(): ConnectionSummary {
  return useSyncExternalStore(subscribeSummary, getSummary)
}

/** Only the component selecting an updated sensor is notified. */
export function useTelemetrySelection(ids: readonly SensorId[]): readonly SensorView[] {
  const key = [...new Set(ids)].join(',')
  const selectedIds = useMemo(() => key ? key.split(',') : [], [key])

  const subscribe = useCallback((listener: () => void) => {
    let frame = 0
    const notify = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        listener()
      })
    }
    const unsubscribe = telemetryHub.subscribeMany(selectedIds, notify)
    return () => {
      unsubscribe()
      if (frame) cancelAnimationFrame(frame)
    }
  }, [selectedIds])

  const getVersion = useCallback(() => selectedIds
    .map((id) => `${id}:${telemetryHub.getVersion(id)}`)
    .join('|'), [selectedIds])

  const version = useSyncExternalStore(subscribe, getVersion)
  return useMemo(() => version ? selectedIds.map((id): SensorView =>
    telemetryHub.getSensorSnapshot(id)) : [], [selectedIds, version])
}
