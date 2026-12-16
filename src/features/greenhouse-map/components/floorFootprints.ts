import { isWallMountedType } from '../geometry'
import type { GreenhouseMap, GreenhouseObject } from '../model'

export function objectPlanPose(object: GreenhouseObject, map: GreenhouseMap) {
  const polygonal = map.shape.type === 'polygon'
  const angle = polygonal ? object.rotationDeg * Math.PI / 180 : 0
  return {
    polygonal, angle,
    topX: object.xM - object.lengthM * Math.sin(angle),
    topY: map.dimensions.lengthM - object.yM - object.lengthM * Math.cos(angle),
    rotation: polygonal ? -object.rotationDeg : object.rotationDeg,
  }
}

export type FloorLine =
  | { kind: 'equipment'; points: number[] }
  | { kind: 'contour' | 'uncertain'; points: number[]; label: string }

export function drawFloorFootprints(ctx: CanvasRenderingContext2D, map: GreenhouseMap, objects: GreenhouseObject[]) {
  const scaleX = ctx.canvas.width / map.dimensions.widthM
  const scaleY = ctx.canvas.height / map.dimensions.lengthM
  const lines: FloorLine[] = []
  ctx.save()
  ctx.scale(scaleX, scaleY)
  for (const object of objects) {
    if (isWallMountedType(object.type) || object.type === 'partition' || object.type === 'sensor-node' || object.type === 'text-label') continue
    const { topX, topY, rotation } = objectPlanPose(object, map)
    ctx.save()
    ctx.translate(topX, topY)
    const angle = rotation * Math.PI / 180
    ctx.rotate(angle)
    ctx.beginPath()
    const w = object.widthM, h = object.lengthM
    const radius = Math.min(.12, h * .15, w / 2)
    ctx.roundRect(0, 0, w, h, radius)
    const points: number[] = []
    const corners = [[w-radius, radius], [w-radius, h-radius], [radius, h-radius], [radius, radius]]
    corners.forEach(([cx, cy], corner) => {
      for (let step = 0; step <= 4; step++) {
        const a = (corner - 1 + step / 4) * Math.PI / 2
        const x = cx + radius * Math.cos(a), y = cy + radius * Math.sin(a)
        points.push(topX + x * Math.cos(angle) - y * Math.sin(angle), topY + x * Math.sin(angle) + y * Math.cos(angle))
      }
    })
    lines.push({ kind: 'equipment', points })
    ctx.fillStyle = 'rgba(32,43,51,.07)'
    ctx.fill()
    if (object.type === 'fan') {
      ctx.fillStyle = 'rgba(118,90,54,.68)'
      ctx.font = `${object.lengthM * .65}px sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      ctx.fillText('✣', object.widthM / 2, object.lengthM / 2)
    }
    ctx.restore()
  }
  ctx.restore()
  return lines
}
