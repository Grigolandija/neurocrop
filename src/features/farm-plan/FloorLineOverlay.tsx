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

type Point = { x: number; y: number }
const LABEL_LIMIT = 3
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const coordinates = ({ x, y }: Point) => x.toFixed(2) + ',' + y.toFixed(2)

function linePath(points: Point[], closed: boolean, rounded = false) {
  if (!points.length) return ''
  let path = 'M' + coordinates(points[0])
  for (let i = 1; i < points.length; i++) {
    const point = points[i], next = points[i + 1]
    if (!rounded || !next) {
      path += 'L' + coordinates(point)
      continue
    }
    // Round only the visible joint, staying within a fraction of a screen pixel.
    const previous = points[i - 1]
    const incoming = distance(point, previous), outgoing = distance(point, next)
    const radius = Math.min(.75, incoming * .2, outgoing * .2)
    if (radius < .05) {
      path += 'L' + coordinates(point)
      continue
    }
    const toward = (other: Point, length: number) => {
      const ratio = radius / length
      return { x: point.x + (other.x - point.x) * ratio, y: point.y + (other.y - point.y) * ratio }
    }
    path += 'L' + coordinates(toward(previous, incoming)) + 'Q' + coordinates(point) + ' ' + coordinates(toward(next, outgoing))
  }
  return closed ? path + 'Z' : path
}

function labelFits(point: Point, margin: number, boundary: Point[]) {
  let inside = false
  for (let i = 0, j = boundary.length - 1; i < boundary.length; j = i++) {
    const a = boundary[i], b = boundary[j]
    const dx = b.x - a.x, dy = b.y - a.y
    const lengthSq = dx * dx + dy * dy
    if (lengthSq === 0) continue
    const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq))
    if (distance(point, { x: a.x + dx * t, y: a.y + dy * t }) < margin) return false
    if ((a.y > point.y) !== (b.y > point.y) && point.x < a.x + dx * (point.y - a.y) / dy) inside = !inside
  }
  return inside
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
        boundary, lines, paths, labels: group.querySelectorAll('text') }
    })
    let last: FloorFrame | null = null
    const draw: DrawFloorLines = ({matrix: m, width, height}) => {
      if (last && last.width === width && last.height === height && m.every((v,i) => v === last!.matrix[i])) return
      last = {matrix: m.slice(), width, height}
      for (const room of groups) {
        const project = (points: number[]): Point[] => {
          const projected: Point[] = []
          for (let i = 0; i < points.length; i += 2) {
            const x = room.x + points[i], z = room.z + points[i + 1]
            const w = m[3] * x + m[7] * .01 + m[11] * z + m[15]
            if (w <= 0) return []
            const sx = (1 + (m[0]*x + m[4]*.01 + m[8]*z + m[12])/w) * width / 2
            const sy = (1 - (m[1]*x + m[5]*.01 + m[9]*z + m[13])/w) * height / 2
            projected.push({ x: sx, y: sy })
          }
          return projected
        }
        const boundary = project(room.boundary)
        room.paths[0].setAttribute('d', linePath(boundary, true))
        const data = {contour:'', uncertain:'', equipment:''}
        const candidates: Array<Point & { label: string; length: number }> = []
        for (const line of room.lines) {
          const points = project(line.points)
          const equipment = line.kind === 'equipment'
          data[line.kind] += linePath(points, equipment, !equipment)
          if (line.kind !== 'contour' || points.length < 2) continue
          const length = points.slice(1).reduce((sum, point, index) => sum + distance(point, points[index]), 0)
          if (length < 90) continue
          const middle = Math.floor(points.length / 2)
          const point = points[middle]
          const margin = 6 + line.label.length * 3.5
          if (point.x < margin || point.x > width - margin || point.y < 10 || point.y > height - 10) continue
          if (labelFits(point, margin, boundary)) candidates.push({ ...point, length, label: line.label })
        }
        room.paths[1].setAttribute('d', data.equipment)
        room.paths[2].setAttribute('d', data.contour)
        room.paths[3].setAttribute('d', data.uncertain)
        const placed: typeof candidates = []
        for (const candidate of candidates.sort((a, b) => b.length - a.length)) {
          if (placed.some(label => label.label === candidate.label || distance(label, candidate) < 70)) continue
          placed.push(candidate)
          if (placed.length === LABEL_LIMIT) break
        }
        room.labels.forEach((element, index) => {
          const label = placed[index]
          element.textContent = label?.label ?? ''
          if (!label) return
          element.setAttribute('x', label.x.toFixed(1))
          element.setAttribute('y', label.y.toFixed(1))
        })
      }
    }
    onReady(draw)
    return () => onReady(null)
  }, [rooms, dimensions, onReady])
  return <svg ref={svg} aria-hidden="true" className="nc-floor-lines">
    {rooms.map(({area}, i) => <g key={area.id} data-line-area={area.id}>
      <defs><clipPath id={prefix + i}><path /></clipPath></defs>
      <g clipPath={'url(#' + prefix + i + ')'} fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path className="nc-footprint-line" />
        <path className="nc-floor-contour" />
        <path className="nc-floor-contour nc-floor-uncertain" />
        {Array.from({ length: LABEL_LIMIT }, (_, index) => <text key={index} className="nc-floor-contour-label" />)}
      </g>
    </g>)}
  </svg>
}
