import { useId, useLayoutEffect, useRef } from 'react'
import type { FloorLine } from '../greenhouse-map/components/floorFootprints'
import { zoneBounds } from '../living-greenhouse/siteDemoModel'
import type { FarmPlanDocument } from './farmPlanData'

export type FloorFrame = { matrix: Float32Array; width: number; height: number }
export type DrawFloorLines = (frame: FloorFrame) => void
type Area = FarmPlanDocument['areas'][number]
export type FloorLineRoom = { area: Area; lengthM: number; lines: FloorLine[] }
type Props = {
  rooms: FloorLineRoom[]
  dimensions: FarmPlanDocument['dimensions']
  onReady: (draw: DrawFloorLines | null) => void
}

// Apply the floor texture's UV convention before perspective projection. SVG strokes
// are then measured in screen pixels, independent of atlas resolution and zoom.
export function FloorLineOverlay({ rooms, dimensions, onReady }: Props) {
  const prefix = useId()
  const svg = useRef<SVGSVGElement>(null)
  useLayoutEffect(() => {
    const groups = rooms.map(({ area, lengthM, lines }, index) => {
      const bounds = zoneBounds(area)
      const group = svg.current!.children[index]
      const paths = group.querySelectorAll('path')
      const boundary = area.polygon.flatMap(p => [p.xM - bounds.minX, bounds.minY + lengthM - p.yM])
      return { x: bounds.minX - dimensions.widthM / 2, z: dimensions.lengthM / 2 - bounds.minY - lengthM,
        boundary, lines, paths }
    })
    let last: FloorFrame | null = null
    const draw: DrawFloorLines = ({matrix: m, width, height}) => {
      if (last && last.width === width && last.height === height && m.every((v,i) => v === last!.matrix[i])) return
      last = {matrix: m.slice(), width, height}
      for (const room of groups) {
        const pathFor = (points: number[], closed: boolean) => {
          let path = ''
          for (let i = 0; i < points.length; i += 2) {
            const x = room.x + points[i], z = room.z + points[i + 1]
            const w = m[3] * x + m[7] * .01 + m[11] * z + m[15]
            if (w <= 0) return ''
            const sx = (1 + (m[0]*x + m[4]*.01 + m[8]*z + m[12])/w) * width / 2
            const sy = (1 - (m[1]*x + m[5]*.01 + m[9]*z + m[13])/w) * height / 2
            path += (i ? 'L' : 'M') + sx.toFixed(2) + ',' + sy.toFixed(2)
          }
          return closed ? path + 'Z' : path
        }
        room.paths[0].setAttribute('d', pathFor(room.boundary, true))
        const data = {contour:'', uncertain:'', equipment:''}
        for (const line of room.lines) data[line.kind] += pathFor(line.points, line.kind === 'equipment')
        room.paths[1].setAttribute('d', data.contour)
        room.paths[2].setAttribute('d', data.uncertain)
        room.paths[3].setAttribute('d', data.equipment)
      }
    }
    onReady(draw)
    return () => onReady(null)
  }, [rooms, dimensions, onReady])
  return <svg ref={svg} aria-hidden="true" className="nc-floor-lines">
    {rooms.map(({area}, i) => <g key={area.id} data-line-area={area.id}>
      <defs><clipPath id={prefix + i}><path /></clipPath></defs>
      <g clipPath={'url(#' + prefix + i + ')'} fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path className="nc-floor-contour" />
        <path className="nc-floor-contour nc-floor-uncertain" />
        <path className="nc-footprint-line" />
      </g>
    </g>)}
  </svg>
}
