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

export function drawFloorFootprints(ctx: CanvasRenderingContext2D, map: GreenhouseMap, objects: GreenhouseObject[]) {
  const scaleX = ctx.canvas.width / map.dimensions.widthM
  const scaleY = ctx.canvas.height / map.dimensions.lengthM
  ctx.save()
  ctx.scale(scaleX, scaleY)
  ctx.setLineDash([6 / scaleX, 4 / scaleX])
  ctx.lineWidth = 1.3 / scaleX
  for (const object of objects) {
    if (isWallMountedType(object.type) || object.type === 'partition' || object.type === 'sensor-node' || object.type === 'text-label') continue
    const { topX, topY, rotation } = objectPlanPose(object, map)
    ctx.save()
    ctx.translate(topX, topY)
    ctx.rotate(rotation * Math.PI / 180)
    ctx.beginPath()
    ctx.roundRect(0, 0, object.widthM, object.lengthM, Math.min(.12, object.lengthM * .15))
    ctx.fillStyle = 'rgba(0,0,0,.2)'
    ctx.strokeStyle = 'rgba(0,0,0,.48)'
    ctx.fill()
    ctx.stroke()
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
}
