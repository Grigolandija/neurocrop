import { useId, useState, type RefObject } from 'react'
import { MapSensorDetails } from '../greenhouse-map/components/MapSensorDetails'
import type { FloorHeatmap } from '../greenhouse-map/components/GreenhouseCanvas'

type Elements = Map<string, HTMLDivElement>

export function FloorSensorMarkers({ floor, origin, elements, areaId }: {
  floor: Pick<FloorHeatmap, 'sensors' | 'metric' | 'soilEcDepthCm' | 'freshnessReferenceMs' | 'language'>
  areaId: string
  origin: { minX: number; minY: number }
  elements: RefObject<Elements>
}) {
  const [activeId, setActiveId] = useState<string | null>(null)
  const tooltipId = useId()
  return floor.sensors.map(sensor => {
    const key = JSON.stringify([areaId, sensor.id])
    const active = activeId === sensor.id
    return <div key={sensor.id} className="nc-floor-sensor" data-area-id={areaId} data-active={active}
      data-x={origin.minX + sensor.xM} data-y={origin.minY + sensor.yM}
      ref={el => { if (el) elements.current.set(key, el); else elements.current.delete(key) }}>
      <button type="button" className="nc-floor-sensor-target" data-status={sensor.status} aria-label={sensor.name}
        aria-describedby={active ? tooltipId : undefined}
        onPointerEnter={() => setActiveId(sensor.id)} onPointerLeave={() => setActiveId(null)}
        onFocus={() => setActiveId(sensor.id)} onBlur={() => setActiveId(null)}
        onClick={() => setActiveId(sensor.id)} onKeyDown={event => { if (event.key === 'Escape') setActiveId(null) }} />
      {active && <div id={tooltipId} className="gh-sensor-tooltip" role="tooltip"><MapSensorDetails {...floor} sensor={sensor} /></div>}
    </div>
  })
}
