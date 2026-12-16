import { test, expect, type Page } from '@playwright/test'

import { graphicsOptions } from './support/graphics'

test.use(graphicsOptions)

async function expectVolumeChangesPixels(page: Page) {
  // This must be a context option: an ignored test option lets the camera intro
  // change the baseline while the software renderer is taking its first frame.
  expect(await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(true)
  const canvas=page.locator('.nsd-scene canvas')
  const mode=page.locator('.nsd-segments')
  const capture=async()=>{
    await expect(page.locator('.nsd-render-error')).toHaveCount(0)
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
    await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
    return canvas.screenshot({animations:'disabled',style:'.nsd-pins, .nsd-scene-info, .nsd-legend, .nsd-camera { visibility: hidden !important; }'})
  }
  const compare=async(before:Buffer,after:Buffer)=>page.evaluate(async images=>{
    const decode=async(data:string)=>{
      const img=new Image();img.src=`data:image/png;base64,${data}`;await img.decode()
      const c=document.createElement('canvas');c.width=img.width;c.height=img.height
      const ctx=c.getContext('2d')!;ctx.drawImage(img,0,0)
      return {pixels:ctx.getImageData(0,0,c.width,c.height).data,width:c.width,height:c.height}
    }
    const [a,b]=await Promise.all(images.map(decode))
    let modelPixels=0,changed=0,totalError=0
    // The most frequent color is the empty scene background. A corner pixel
    // can include an antialiased rounded border at fractional CSS coordinates.
    const colors=new Map<number,number>();let dominant=0,largest=0
    for(let i=0;i<a.pixels.length;i+=16){
      const rgb=(a.pixels[i]<<16)|(a.pixels[i+1]<<8)|a.pixels[i+2]
      const count=(colors.get(rgb)||0)+1;colors.set(rgb,count)
      if(count>largest){dominant=rgb;largest=count}
    }
    const background=[dominant>>16,(dominant>>8)&255,dominant&255]
    for(let i=0;i<a.pixels.length;i+=4){
      const model=Math.abs(a.pixels[i]-background[0])+Math.abs(a.pixels[i+1]-background[1])+Math.abs(a.pixels[i+2]-background[2])>30
      if(!model)continue
      modelPixels++
      const error=Math.abs(a.pixels[i]-b.pixels[i])+Math.abs(a.pixels[i+1]-b.pixels[i+1])+Math.abs(a.pixels[i+2]-b.pixels[i+2])
      totalError+=error
      if(error>15)changed++
    }
    return {background:Array.from(background),backgroundBrightness:background[0]+background[1]+background[2],modelFraction:modelPixels/(a.width*a.height),changedFraction:changed/Math.max(1,modelPixels),meanColorError:totalError/(Math.max(1,modelPixels)*765),modelPixels,changed,width:a.width,height:a.height}
  },[before.toString('base64'),after.toString('base64')])

  await mode.getByRole('button',{name:'Taškai',exact:true}).click()
  const points=await capture()
  const baseline=await compare(points,points)
  // A light canvas must contain actual geometry, not an empty compositor placeholder.
  expect(baseline.backgroundBrightness).toBeGreaterThan(650)
  expect(baseline.modelFraction).toBeGreaterThan(.03)
  await mode.getByRole('button',{name:'Mikroklimatas',exact:true}).click()
  let volume=points,metrics=baseline
  await expect.poll(async()=>{
    volume=await capture();metrics=await compare(points,volume)
    return metrics.changedFraction
  },{message:'The climate field must visibly change the rendered greenhouse, not just its labels',timeout:10000}).toBeGreaterThan(.01)
  await mode.getByRole('button',{name:'Taškai',exact:true}).click()
  let restored=baseline
  // Repeated GPU captures can vary at geometry edges. Removing the field must
  // eliminate at least 75% of its color difference.
  await expect.poll(async()=>{restored=await compare(points,await capture());return restored.meanColorError/metrics.meanColorError},{message:'Removing the field must remove its visible color contribution',timeout:10000}).toBeLessThan(.25)
  await test.info().attach('rendered-climate-check',{body:JSON.stringify({engine:await page.locator('.nsd-explanation small').innerText(),...metrics,restoredColorError:restored.meanColorError},null,2),contentType:'application/json'})
}

// Normal workspace button transitions must never interpolate a projected XYZ
// marker. Compare its visible center with the current camera projection while
// a real pointer drag is moving the scene, rather than after it has settled.
async function expectMarkersFollowOrbit(page: Page) {
  expect(await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(false)
  // Wait for projected coordinates to change after each real pointer move.
  // A requestAnimationFrame callback alone does not guarantee a GPU redraw.
  const sample=()=>page.locator('.nc-living-canvas').evaluate(host=>{
    const bounds=host.getBoundingClientRect()
    return [...host.querySelectorAll<HTMLElement>('.nc-living-pin')].flatMap(pin=>{
      const target=pin.style.transform.match(/translate\(([-\d.e+]+)px,\s*([-\d.e+]+)px\)/)
      if(!target || getComputedStyle(pin).visibility==='hidden')return []
      const x=Number(target[1]),y=Number(target[2]),box=pin.getBoundingClientRect()
      return [{id:pin.getAttribute('aria-label')!,x,y,error:Math.hypot(box.left+box.width/2-bounds.left-x,box.top+box.height/2-bounds.top-y),transition:getComputedStyle(pin).transitionProperty}]
    })
  })
  await expect(page.locator('.nc-living-pin').first()).toBeVisible()
  const initial=new Map((await sample()).map(pin=>[pin.id,pin]))
  const canvas=page.locator('.nc-living-canvas > canvas')
  await expect(canvas).toBeVisible()
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  // The host also contains interactive overlays. Start on the actual canvas,
  // inside the visible viewport, rather than assuming a host offset hits it.
  const start=await canvas.evaluate(element=>{
    const box=element.getBoundingClientRect()
    for(const yRatio of [.5,.4,.6])for(const xRatio of [.25,.4,.55]){
      const x=box.left+box.width*xRatio,y=box.top+box.height*yRatio
      if(x>0 && x+170<innerWidth && y>55 && y<innerHeight && document.elementFromPoint(x,y)===element)return {x,y}
    }
    throw new Error('No unobstructed canvas point is visible for orbiting')
  })
  await page.mouse.move(start.x,start.y)
  await page.mouse.down()
  const samples:Awaited<ReturnType<typeof sample>>[]=[]
  try {
    for(let step=1;step<=5;step++){
      await page.mouse.move(start.x+step*32,start.y-step*9)
      const previous=new Map((samples.at(-1) || [...initial.values()]).map(pin=>[pin.id,pin]))
      let projected:Awaited<ReturnType<typeof sample>>=[]
      await expect.poll(async()=>{
        projected=await sample()
        return projected.some(pin=>{const old=previous.get(pin.id);return old && Math.hypot(pin.x-old.x,pin.y-old.y)>.5})
      },{message:'Dragging must update the projected sensor positions',timeout:10000,intervals:[50,100,250]}).toBe(true)
      samples.push(projected)
    }
  } catch(reason) {
    const diagnostic=await canvas.evaluate(element=>({canvas:element.getBoundingClientRect().toJSON(),captured:element.hasPointerCapture(1),renderer:element.closest('[data-renderer]')?.getAttribute('data-renderer'),visibility:document.visibilityState}))
    throw new Error(`Orbit tracking failed: ${JSON.stringify({start,diagnostic,initial:[...initial.values()],current:await sample()})}`,{cause:reason})
  } finally {
    await page.mouse.up()
    await page.emulateMedia({reducedMotion:'reduce'})
  }
  const points=samples.flat()
  const metrics={frames:samples.length,maxError:Math.max(...points.map(p=>p.error)),travel:Math.max(...points.map(p=>{const first=initial.get(p.id);return first ? Math.hypot(p.x-first.x,p.y-first.y) : 0}))}
  await test.info().attach('sensor-orbit-tracking',{body:JSON.stringify(metrics,null,2),contentType:'application/json'})
  expect(initial.size).toBeGreaterThan(0)
  expect(points.length).toBeGreaterThan(0)
  expect(points.every(p=>p.transition==='none')).toBe(true)
  expect(metrics.frames).toBeGreaterThan(2)
  expect(metrics.travel).toBeGreaterThan(30)
  expect(metrics.maxError,JSON.stringify(metrics)).toBeLessThan(1)
}

test('3D demonstration renders, selects sensors and plays synthetic intervals without requesting private data', async ({ page }) => {
  test.setTimeout(process.platform === 'linux' ? 60_000 : 30_000)
  const errors: string[] = [], requests: string[] = []
  page.on('pageerror', e=>errors.push(e.message))
  page.on('request', r=>{ if (/\/areas|\/readings|\/nodes|\/auth\/me/.test(r.url())) requests.push(r.url()) })
  await page.setViewportSize({width:1600,height:1050})
  await page.clock.setFixedTime(new Date('2026-10-20T12:00:00Z'))
  await page.goto('/greenhouse-live/demo')
  await expect(page.locator('.nsd-notice')).toContainText('Pavyzdinis planas ir sintetiniai matavimai')
  await expect(page.locator('.nsd-explanation small')).toHaveText('WebGPU',{timeout:20000})
  await expect(page.locator('.nsd-render-error')).toHaveCount(0)
  await expect(page.locator('.nsd-pin')).toHaveCount(6)
  await expect(page.locator('.nsd-scene-info')).toContainText('6 sensoriai · 0,6–2,7 m aukštyje')
  await expect(page.getByRole('button',{name:'Mikroklimatas',exact:true})).toHaveAttribute('aria-pressed','true')
  await expectVolumeChangesPixels(page)
  const firstPoint=page.locator('.nsd-pin').filter({hasText:'0,6 m'})
  const nextPoint=page.locator('.nsd-pin').filter({hasText:'1,1 m'})
  await expect(page.locator('.nsd-pin > span:visible')).toHaveCount(6)
  await page.getByTitle('Matavimų etiketės',{exact:true}).click()
  await expect(page.locator('.nsd-pin > span:visible')).toHaveCount(1)
  await nextPoint.click()
  await expect(nextPoint).toHaveClass(/is-selected/)
  await expect(firstPoint).not.toHaveClass(/is-selected/)
  const inspector=page.getByRole('complementary',{name:'Pasirinkto objekto duomenys'})
  await expect(inspector.getByRole('heading',{name:'NSN-000006',exact:true})).toBeVisible()
  await expect(inspector.locator('.nsd-properties').first()).toContainText('1,1 m')
  await nextPoint.focus()
  await page.keyboard.press('Tab')
  await expect(page.locator('.nsd-pin').nth(2)).toBeFocused()
  await expect(page.getByRole('combobox',{name:'Aukštis nuo grindų'})).toHaveCount(0)
  await page.getByRole('button',{name:'+ Pridėti sensoriaus patikrą',exact:true}).click()
  const navigation=page.getByRole('navigation',{name:'Demonstracijos navigacija'})
  await navigation.getByRole('button',{name:/^Veiksmai/}).click()
  await expect(inspector).toContainText('Patikrinti NSN-000006')
  await inspector.getByRole('button',{name:'Pažymėti atlikta ✓'}).click()
  await expect(inspector).toContainText('Pasirinkite sensorių ir pridėkite jo patikrą')
  await navigation.getByRole('button',{name:'Matavimai',exact:true}).click()
  await expect(inspector.locator('.nsd-result')).toHaveCount(6)
  await navigation.getByRole('button',{name:'Ataskaita',exact:true}).click()
  await expect(inspector).toContainText('negalima atskirai nustatyti vertikalaus temperatūros gradiento')
  await page.getByRole('combobox',{name:'Rodiklis',exact:true}).selectOption('co2')
  await expect(page.locator('.nsd-legend')).toContainText('CO₂ · ppm')
  await page.getByRole('combobox',{name:'Rodiklis',exact:true}).selectOption('air-temperature')
  const timeline=page.getByRole('slider',{name:'Pavyzdinės paros laikas'})
  await timeline.fill('20')
  const before=await page.locator('.nsd-time-value b').innerText()
  await page.getByRole('button',{name:'Paleisti istoriją',exact:true}).click()
  await expect(page.locator('.nsd-time-value b')).not.toHaveText(before)
  await page.getByRole('button',{name:'Sustabdyti istoriją',exact:true}).click()
  await page.getByRole('button',{name:'Dabar',exact:true}).click()
  await expect(timeline).toHaveValue('96')
  await page.getByRole('button',{name:'Vaizdas iš viršaus',exact:true}).click()
  // Increasing saved plan Y must move upward, and increasing X to the right.
  const pin=(id:string)=>page.locator('.nsd-pin').and(page.getByRole('button',{name:new RegExp(`^NSN-${id},`)}))
  await expect.poll(async()=>((await pin('000006').boundingBox())?.y || 0)-((await pin('000003').boundingBox())?.y || 0)).toBeLessThan(-20)
  expect((await pin('000002').boundingBox())!.x).toBeGreaterThan((await pin('000003').boundingBox())!.x)
  await page.getByRole('button',{name:'Pradinis vaizdas',exact:true}).click()
  await page.setViewportSize({width:1024,height:900})
  await expect(inspector).toBeVisible()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(requests).toEqual([])
  expect(errors).toEqual([])
})

test('WebGL fallback renders the spatial demo when WebGPU is unavailable', async ({ page }) => {
  await page.addInitScript(()=>Object.defineProperty(navigator,'gpu',{value:undefined,configurable:true}))
  await page.clock.setFixedTime(new Date('2026-10-20T12:00:00Z'))
  await page.goto('/greenhouse-live/demo')
  await expect(page.locator('.nsd-explanation small')).toHaveText('WebGL',{timeout:20000})
  await expect(page.locator('.nsd-render-error')).toHaveCount(0)
  await expect(page.locator('.nsd-pin').first()).toBeVisible()
  await expectVolumeChangesPixels(page)
})

test('unavailable graphics explains the failure and leaves demo readings and history accessible', async ({ page }) => {
  await page.addInitScript(()=>{
    Object.defineProperty(navigator,'gpu',{value:undefined,configurable:true})
    const original=HTMLCanvasElement.prototype.getContext
    HTMLCanvasElement.prototype.getContext = function(this: HTMLCanvasElement, type: string, options?: unknown) {
      if (type==='webgl2') return null
      return original.call(this,type,options)
    } as typeof original
  })
  await page.clock.setFixedTime(new Date('2026-10-20T12:00:00Z'))
  await page.goto('/greenhouse-live/demo')
  await expect(page.getByRole('alert')).toContainText('Nepavyko paleisti 3D')
  await expect(page.locator('.nsd-loading')).toHaveCount(0)
  const navigation=page.getByRole('navigation',{name:'Demonstracijos navigacija'})
  await navigation.getByRole('button',{name:'Matavimai',exact:true}).click()
  await expect(page.locator('.nsd-result')).toHaveCount(6)
  await page.getByRole('slider',{name:'Pavyzdinės paros laikas'}).fill('20')
  await expect(page.locator('.nsd-scene-info')).toContainText('ISTORIJA')
  await page.locator('.nsd-result').nth(1).click()
  await expect(page.locator('.nsd-inspector h2')).toHaveText('NSN-000006')
  await expect(page.locator('.nsd-big-value')).not.toHaveText('')
})

test('authenticated view uses only saved sensor positions and does not apply today’s layout to missing history', async ({ page }) => {
  test.setTimeout(60000)
  // Exercise ordinary CSS transitions from startup. Changing native media
  // preferences while a software GPU frame is pending can lose its device.
  await page.emulateMedia({reducedMotion:'no-preference'})
  const now=new Date().toISOString()
  const nodes=Array.from({length:4},(_,i)=>({ devEui:`000000000000000${i}`,status:'online',sensors:['Air temperature'],lastSeenAt:now,measurements:{airTemperatureC:22+i,measuredAt:now} }))
  const context={ area:{id:'actual',name:'Actual saved greenhouse'},mapEnabled:true,nodes,revision:1,updatedAt:now,sections:[],profiles:[],permissions:{canEdit:false},map:{
    schemaVersion:1,id:'actual-map',name:'Actual saved greenhouse',dimensions:{widthM:20,lengthM:12,heightM:4},shape:{type:'rectangle'},gridSizeM:.5,orientationDeg:0,wallThicknessM:.01,createdAt:now,updatedAt:now,
    layers:[{id:'sensors',visible:true,opacity:1}],
    heatmapSettings:{enabled:true,metric:'air-temperature',interpolationMethod:'idw',idwPower:2,cellSizeM:.25,nearestSensorCount:5,minimumSensorCount:2,maxInfluenceDistanceM:15,maxReadingAgeMinutes:30,opacity:.88,scaleMode:'auto',showConfidence:true},
    objects:nodes.slice(0,3).map((n,i)=>({id:`saved-${i}`,type:'sensor-node',name:`Actual sensor ${i}`,xM:2+i*6,yM:3+i*2,widthM:.4,lengthM:.4,rotationDeg:0,visible:true,layerId:'sensors',metadata:{sensor:n}})),
  }}
  const history={areaId:'actual',from:now,to:now,stepMinutes:15,expectedNodes:[],frames:[{observedAt:now,nodes:[]}],layouts:[]}
  const errors:string[]=[]
  page.on('pageerror',e=>errors.push(e.message))
  await page.addInitScript(()=>localStorage.setItem('neurocrop-interface-language-v1','lt'))
  await page.route('**/runtime-config.js*',r=>r.fulfill({contentType:'application/javascript',body:"window.NEUROCROP_CONFIG={apiBaseUrl:'http://living.test'};"}))
  await page.route('http://living.test/**',async r=>{
    const path=new URL(r.request().url()).pathname
    let data:unknown={}
    if(path==='/auth/me')data={user:{id:'living-test',email:'grower@example.test',name:'Grower',role:'owner',organizationId:'test'}}
    if(path==='/areas')data={areas:[{id:'actual',name:'Actual saved greenhouse',mapEnabled:true,mapConfigured:true}]}
    if(path==='/sections')data={sections:[{id:'section',areaId:'actual',name:'Section'}]}
    if(path==='/crop-profiles')data={profiles:[]}
    if(path==='/areas/actual/map')data=context
    if(path==='/areas/actual/map/history')data=history
    await r.fulfill({json:data})
  })
  await page.setViewportSize({width:1600,height:1050})
  await page.goto('/greenhouse-live?area=actual')
  await page.locator('[data-product-choice="greenhouse"]').click()
  await expect(page.locator('.nc-living-engine')).toHaveText(/WebGPU|WebGL/,{timeout:20000})
  await expect(page.locator('.nc-living-pin')).toHaveCount(3)
  await expect(page.locator('#dashboardShell')).toBeVisible()
  await expect(page.locator('#dashboardSidebar [data-sidebar-action="climate-3d"]')).toHaveCount(0)
  await expect(page.getByRole('heading',{name:'3D išdėstymas',exact:true})).toBeVisible()
  await expect(page.locator('.nc-living-prototype')).toHaveCount(0)
  await expect(page.getByRole('link',{name:'Mazgai ir jų aukščiai',exact:true})).toHaveAttribute('href','/nodes')
  await expect(page.locator('.nc-living')).toHaveAttribute('data-integrated','true')
  await expect(page.getByRole('combobox',{name:/Height above floor|Aukštis nuo grindų/})).toHaveCount(0)
  await expect(page.locator('.nc-living-pin[data-height-unknown="true"]')).toHaveCount(3)
  await expectMarkersFollowOrbit(page)
  await page.locator('#dashboardSidebar [data-sidebar-action="sites"]').click()
  await expect(page.locator('.nc-area-row')).toHaveCount(1)
  await page.getByRole('button',{name:'3D išdėstymas: Actual saved greenhouse',exact:true}).click()
  await expect(page).toHaveURL(/greenhouse-live\?area=actual/)
  await expect(page.locator('#dashboardSidebar [data-sidebar-action="climate-3d"]')).toHaveCount(0)
  await expect(page.locator('.nc-living-pin')).toHaveCount(3)
  await page.getByRole('button',{name:'24 valandos',exact:true}).click()
  await expect(page.locator('.nc-living-empty')).toContainText('Šiam laikui nėra užfiksuoto plano')
  await expect(page.locator('.nc-living-pin')).toHaveCount(0)
  await page.getByRole('button',{name:'Dabar',exact:true}).click()
  await expect(page.locator('.nc-living-pin')).toHaveCount(3)
  await page.setViewportSize({width:1024,height:900})
  await expect(page.locator('.nc-living-pin').first()).toBeVisible()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
  expect(errors).toEqual([])
})

test('delayed Node readings stay visible with their age and are excluded from the current range',async({page})=>{
  await page.addInitScript(()=>localStorage.setItem('neurocrop-interface-language-v1','en'))
  // Use relative timestamps without a virtual clock: resizing this GPU page
  // must let Chromium update native media-query styles and animation frames.
  const now=new Date().toISOString(),old=new Date(Date.now()-40*60_000).toISOString()
  const positions=[[.2,.2],[3.3,.2],[7.3,.2],[3.3,2.2],[.2,4.3],[7.3,4.3]]
  const nodes=positions.map((_,i)=>({devEui:`000000000000000${i}`,displayName:`NSN-00000${i+2}`,status:i===3 ? 'stale' : 'online',sensors:['sht45'],sectionId:'s',lastSeenAt:i===3 ? old : now,measurementHeightsM:{'air-temperature':i===3 ? 2.5 : 1.5},measurements:{airTemperatureC:i===3 ? null : 19+i*.4,rootTemperatureC:i===3 ? null : 18,illuminanceLux:i===3 ? null : 3000,measuredAt:now},lastMeasurements:{airTemperatureC:i===3 ? 29.4 : 19+i*.4,measuredAtByMetric:{airTemperatureC:i===3 ? old : now}}}))
  const context={area:{id:'test',name:'Greenhouse'},mapEnabled:true,nodes,sections:[],profiles:[],permissions:{canEdit:true},map:{
    schemaVersion:1,id:'map',name:'Greenhouse',dimensions:{widthM:8,lengthM:5,heightM:3.7},shape:{type:'rectangle'},gridSizeM:.5,orientationDeg:0,wallThicknessM:.01,createdAt:now,updatedAt:now,
    layers:[{id:'sensors',visible:true,opacity:1}],heatmapSettings:{enabled:true,metric:'air-temperature',interpolationMethod:'idw',idwPower:2,cellSizeM:.25,nearestSensorCount:5,minimumSensorCount:2,maxInfluenceDistanceM:10,maxReadingAgeMinutes:30,opacity:.88,scaleMode:'auto',showConfidence:true},
    objects:[...nodes.map((n,i)=>({id:`sensor-${i}`,type:'sensor-node',name:n.displayName,xM:positions[i][0],yM:positions[i][1],widthM:.2,lengthM:.2,rotationDeg:0,visible:true,layerId:'sensors',metadata:{sensor:n}})),
      ...[.6,3.2].map((y,i)=>({id:`bed-${i}`,type:'growing-table',name:'Bed',xM:.6,yM:y,widthM:6.5,lengthM:1.1,rotationDeg:0,visible:true,layerId:'sensors',metadata:{}})),
      {id:'north-door',type:'door',name:'North door',xM:6.8,yM:4.8,widthM:1,lengthM:.2,rotationDeg:0,visible:true,layerId:'sensors',metadata:{}},
      {id:'east-door',type:'door',name:'East door',xM:7.8,yM:1.5,widthM:.2,lengthM:2,rotationDeg:0,visible:true,layerId:'sensors',metadata:{}}],
  }}
  await page.route('**/runtime-config.js*',r=>r.fulfill({contentType:'application/javascript',body:"window.NEUROCROP_CONFIG={apiBaseUrl:'http://delayed.test'};"}))
  await page.route('http://delayed.test/**',async r=>{
    const path=new URL(r.request().url()).pathname
    const data=path==='/auth/me' ? {user:{id:'test',email:'grower@example.test',role:'owner',organizationId:'test'}} : path==='/areas' ? {areas:[{id:'test',name:'Greenhouse',mapEnabled:true,mapConfigured:true}]} : path==='/sections' ? {sections:[{id:'s',areaId:'test',name:'Section'}]} : path==='/nodes' ? {nodes} : path==='/crop-profiles' ? {profiles:[]} : path==='/areas/test/map' ? context : {}
    await r.fulfill({json:data})
  })
  await page.setViewportSize({width:1600,height:1050})
  await page.goto('/greenhouse-live?area=test')
  await page.locator('[data-product-choice="greenhouse"]').click()
  await expect(page.locator('.nc-living-engine')).toHaveText(/WebGPU|WebGL/,{timeout:20000})
  await expect(page.locator('.nc-living-inspector')).toHaveCount(0)
  await page.getByRole('button',{name:'Measurements 6',exact:true}).click()
  const delayed=page.locator('.nc-living-sensor-list button[data-delayed="true"]')
  await expect(delayed).toHaveCount(1)
  await expect(delayed).toContainText('29.4 °C')
  await expect(delayed).toContainText('40 min ago')
  await expect(delayed).toContainText('Delayed')
  await expect(page.locator('.nc-living-pin[data-delayed="true"]')).toContainText('29.4')
  await expect(page.locator('.nc-living-big-number')).not.toContainText('29.4')
  await expect(page.locator('.nc-living-range')).toContainText('5/6')
  await expect(page.getByRole('combobox',{name:'Metric'}).locator('option[value="illuminance"]')).toHaveCount(1)
  await expect(page.getByRole('combobox',{name:'Metric'}).getByRole('option',{name:'Substrate temperature',exact:true})).toHaveCount(1)
  await page.setViewportSize({width:1024,height:900})
  // Let ResizeObserver and the next rendering frame apply the smaller desktop canvas size.
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
  await expect.poll(()=>page.locator('.nc-living-canvas').evaluate(host=>host.clientWidth)).toBeGreaterThan(0)
  await expect.poll(()=>page.locator('.nc-living-pin:visible').count()).toBe(6)

  await expect.poll(()=>page.locator('.nc-living-canvas').evaluate(host=>{
    const bounds=host.getBoundingClientRect()
    return [...host.querySelectorAll('.nc-living-pin')].flatMap(pin=>{
      const box=pin.getBoundingClientRect(),x=box.left+box.width/2,y=box.top+box.height/2
      return x>=bounds.left && x<=bounds.right && y>=bounds.top && y<=bounds.bottom ? [] : [{sensor:pin.getAttribute('aria-label'),x,y,canvas:bounds.toJSON()}]
    })
  })).toEqual([])
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
})

// The old topography experiment was replaced by the public model library.
// Keep real rendering coverage on both backends, including door resizing.
for(const engine of ['WebGPU','WebGL'] as const){
  test(`equipment models render and door settings update geometry in ${engine}`,async({page})=>{
    test.setTimeout(60000)
    const errors:string[]=[]
    page.on('pageerror',e=>errors.push(e.message))
    if(engine==='WebGL')await page.addInitScript(()=>Object.defineProperty(navigator,'gpu',{value:undefined,configurable:true}))
    await page.setViewportSize({width:1600,height:1050})
    await page.goto('/greenhouse-live/models')
    await expect(page.locator('.nep-engine')).toContainText(engine,{timeout:20000})
    const canvas=page.locator('.nep-scene canvas')
    await expect(canvas).toBeVisible()
    const capture=async()=>{
      await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
      return canvas.screenshot()
    }
    const before=await capture()
    await page.getByRole('slider',{name:'Durų angos plotis',exact:true}).fill('3')
    await expect(page.getByRole('combobox',{name:'Durų tipas',exact:true})).toHaveValue('single')
    await expect(page.locator('.nep-title')).toContainText('3 ×')
    let resized=before
    await expect.poll(async()=>{resized=await capture();return resized.equals(before)},{message:'Widening a door must update the actual rendered model',timeout:10000}).toBe(false)
    await page.getByRole('combobox',{name:'Durų tipas',exact:true}).selectOption('double')
    await expect(page.getByRole('combobox',{name:'Durų tipas',exact:true})).toHaveValue('double')
    await expect.poll(async()=>(await capture()).equals(resized),{message:'Double doors must have different geometry from single doors',timeout:10000}).toBe(false)
    await page.getByRole('combobox',{name:'Durų tipas',exact:true}).selectOption('sliding')
    await page.getByRole('slider',{name:'Durų aukštis',exact:true}).fill('2.4')
    await expect(page.getByRole('slider',{name:'Durų aukštis',exact:true})).toHaveValue('2.4')
    await page.getByRole('combobox',{name:'Pasukimas išplanavime',exact:true}).selectOption('90')
    await expect(page.getByRole('combobox',{name:'Pasukimas išplanavime',exact:true})).toHaveValue('90')
    await page.locator('.nep-workspace aside').getByRole('button',{name:'Ventiliatorius',exact:true}).click()
    await expect(page.locator('.nep-title h2')).toHaveText('Ventiliatorius')
    await expect(page.locator('.nep-scene canvas')).toBeVisible()
    await expect(page.locator('.nep-scene [role="alert"]')).toHaveCount(0)
    await page.setViewportSize({width:1024,height:900})
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true)
    expect(errors).toEqual([])
  })
}

async function openMappedFarm(page: Page, hasFarmPlan = true, placedCount = 3, largeSecondRoom = false, movedMarkers = false) {
  const session = { userId: 'farm-section', organizationId: 'test' }
  await page.addInitScript(() => localStorage.setItem('neurocrop-interface-language-v1', 'en'))
  const now = new Date().toISOString(), api = 'http://farm-section.test'
  const areas = ['a', 'b'].map((id, i) => ({ id, name: `Room ${i + 1}`, kind: 'room', mapEnabled: true, mapConfigured: true, sectionCount: 1 }))
  const positions = [[1, 1, .8, 18], [6, 3, 2.4, 25], [2, 3.5, 1.5, 21]]
  const nodes = positions.map(([x, y, height, value], i) => ({ devEui: `001122334455660${i}`, displayName: `Section sensor ${i + 1}`, nodeId: `Section sensor ${i + 1}`, areaId: 'a', sectionId: 's', status: 'online', sensors: ['sht45'], installationHeightM: height, lastSeenAt: now, measurementHeightsM: { 'air-temperature': height }, measurements: { airTemperatureC: value, measuredAt: now }, x, y }))
  const map = { schemaVersion: 1, id: 'a-map', areaId: 'a', name: 'Room 1', dimensions: { widthM: 8, lengthM: 5, heightM: 3 }, shape: { type: 'rectangle' }, gridSizeM: .25, orientationDeg: 0, wallThicknessM: .01, createdAt: now, updatedAt: now,
    layers: [{ id: 'sensors', visible: true, opacity: 1 }, { id: 'cultivation', visible: true, opacity: 1 }],
    heatmapSettings: { enabled: true, metric: 'air-temperature', interpolationMethod: 'idw', idwPower: 2, cellSizeM: .25, nearestSensorCount: 5, minimumSensorCount: 2, maxInfluenceDistanceM: 15, maxReadingAgeMinutes: 30, opacity: .88, scaleMode: 'auto', showConfidence: true },
    objects: [...nodes.slice(0,placedCount).map(node => ({ id: node.devEui, type: 'sensor-node', name: node.displayName, xM: node.x, yM: node.y, widthM: .2, lengthM: .2, rotationDeg: 0, visible: true, layerId: 'sensors', metadata: { sensor: node } })), { id: 'table', type: 'growing-table', name: 'Growing table', xM: 1, yM: 2, widthM: 5, lengthM: 1, rotationDeg: 0, visible: true, layerId: 'cultivation', metadata: {} }],
  }
  const otherNodes = largeSecondRoom ? nodes.map((node,i) => ({
    ...node, devEui: '001122334455661'+i, displayName: 'Greenhouse sensor '+(i+1), areaId:'b', x:node.x*1.6, y:node.y*5,
  })) : []
  const otherSensors = otherNodes.map(node => ({
    id:node.devEui, type:'sensor-node', name:node.displayName, xM:node.x, yM:node.y, widthM:.2, lengthM:.2,
    rotationDeg:0, visible:true, layerId:'sensors', metadata:{sensor:node},
  }))
  const otherMap = { ...map, id: 'b-map', areaId: 'b', name: 'Room 2', dimensions: largeSecondRoom ? {widthM:12,lengthM:28,heightM:3} : map.dimensions, objects: largeSecondRoom ? [...otherSensors,{...map.objects.at(-1)!, rotationDeg:30}] : movedMarkers ? map.objects.filter(object=>object.type==='sensor-node') : [] }
  const rectangle = (x: number, w = 8, h = 5) => [{ xM: x, yM: 0 }, { xM: x + w, yM: 0 }, { xM: x + w, yM: h }, { xM: x, yM: h }]
  const contexts = Object.fromEntries(areas.map((area, i) => [area.id, { area, mapEnabled: true, nodes: i ? otherNodes : nodes, revision: 1, updatedAt: now, sections: [], profiles: [], permissions: { canEdit: true }, map: i ? otherMap : map }]))
  await page.route('**/runtime-config.js*', route => route.fulfill({ contentType: 'application/javascript', body: `window.NEUROCROP_CONFIG={apiBaseUrl:'${api}'};` }))
  await page.route(`${api}/**`, async route => {
    const path = new URL(route.request().url()).pathname
    let data: unknown = {}
    if (path === '/auth/me') data = { user: { id: session.userId, email: session.userId + '@example.test', name: 'Farm', role: 'owner', isPlatformAdmin: !hasFarmPlan, organizationId: session.organizationId } }
    if (path === '/areas') data = { areas }
    if (path === '/sections') data = { sections: [{ id: 's', areaId: 'a', name: 'Room 1', isAreaDefault: true }] }
    if (path === '/nodes') data = { nodes }
    if (path === '/crop-profiles') data = { profiles: [] }
    if (path === '/dashboard') data = { sites: areas.map(area => ({ ...area, zones: area.id === 'a' ? [{ id: 's', name: 'Room 1', sensorCount: 3, conditionStatus: 'optimal', score: 90 }] : [] })) }
    if (path === '/farm-plan') data = { draftScope: session.organizationId + ':' + session.userId, revision: hasFarmPlan ? 1 : 0, updatedAt: hasFarmPlan ? now : null, areas, permissions: { canEdit: true }, plan: { version: 2, name: 'Test farm', dimensions: largeSecondRoom ? {widthM:24,lengthM:30} : {widthM:20,lengthM:10}, areas: hasFarmPlan ? areas.map((area, i) => ({ ...area, height: 3, polygon: i && largeSecondRoom ? rectangle(9,12,28) : rectangle(i * 9) })) : [] }, layouts: areas.map(area => ({ areaId: area.id, map: contexts[area.id].map, revision: 1 })) }
    if (path === '/areas/a/map' && movedMarkers && route.request().method()==='PATCH'){
      contexts.a.map=route.request().postDataJSON().map
      contexts.a.revision++
    }
    if (path === '/areas/a/map') data = contexts.a
    if (path === '/areas/b/map') data = contexts.b
    if (path.endsWith('/map/history')) data = { from: now, to: now, stepMinutes: 15, frames: [], layouts: [] }
    await route.fulfill({ json: data })
  })
  await page.setViewportSize({ width: 1600, height: 1050 })
  await page.goto('/')
  await page.locator('[data-product-choice="greenhouse"]').click()
  return session
}

test('moved sensors disappear from the old heatmap and missing positions open the room node picker', async ({page})=>{
  await openMappedFarm(page,true,2,false,true)
  const scene=page.locator('.nc-farm-scene')
  await page.getByRole('group',{name:'Whole farm view'}).getByRole('button',{name:'2D heatmap'}).click()
  await expect(scene.locator('[data-heatmap-area="a"]')).toContainText('Placed: 2/3')
  await expect(scene.locator('[data-heatmap-area="b"]')).toContainText('No sensors')
  await expect(scene.locator('.nc-floor-sensor[data-area-id="b"]')).toHaveCount(0)
  await expect(scene.locator('.nc-floor-sensor[data-area-id="a"]')).toHaveCount(2)
  await page.getByRole('combobox',{name:'Choose an Area to inspect'}).selectOption('a')
  const missingSensor = page.getByRole('region', {name:'Sensors',exact:true}).getByRole('listitem').filter({hasText:'Section sensor 3'})
  await expect(missingSensor).toContainText('Not placed on map')
  await expect(scene.locator('.nc-floor-sensor')).toHaveCount(2)
  await missingSensor.getByRole('link',{name:'Place on plan'}).click()
  await expect(page.locator('.nfa-node-picker')).toBeVisible()
  await expect(page.getByRole('combobox',{name:'Selected Area'})).toHaveValue('a')
  const sensor=page.locator('.nfa-node-picker').getByRole('button',{name:'Section sensor 3 — Place in drawing',exact:true})
  await sensor.click()
  await expect(page.locator('.nfa-node-picker').getByRole('button',{name:'Section sensor 3 — Edit position and height'})).toBeVisible()
  await page.locator('.nc-farm-save').click()
  await expect(page.locator('.nc-farm-save')).toHaveText('Saved')
  await page.goto('/')
  await page.getByRole('button',{name:'Back to whole farm',exact:true}).click()
  await page.getByRole('group',{name:'Whole farm view'}).getByRole('button',{name:'2D heatmap'}).click()
  await expect(scene.locator('[data-map-area="a"]')).toHaveAttribute('data-thermal','true')
  await expect(scene.locator('.nc-floor-sensor[data-area-id="a"]')).toHaveCount(3)
})

test('Overview draws live room readings while its history is still loading', async ({page}) => {
  await openMappedFarm(page)
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route('**/areas/a/map/history*', async route => {
    await pending
    const observedAt = new Date().toISOString()
    await route.fulfill({ json:{ frames:[{observedAt, nodes:[{devEui:'0011223344556600', measuredAt:observedAt, measurements:{airTemperatureC:18}}]}] } })
  })
  const historyRequested = page.waitForRequest('**/areas/a/map/history*')
  const history = page.getByRole('button', {name:'Map history', exact:true})
  try {
    await page.getByRole('group',{name:'Whole farm view'}).getByRole('button',{name:'2D heatmap'}).click()
    await page.getByRole('combobox',{name:'Choose an Area to inspect'}).selectOption('a')
    await historyRequested
    await expect(page.locator('.nc-farm-scene[data-isolated-area="a"]')).toHaveAttribute('data-floor-ready','true')
    await expect(page.locator('.nc-floor-sensor-target')).toHaveCount(3)
    await expect(history).toBeDisabled()
  } finally { release() }
  await expect(history).toBeEnabled()
})

test('Heatmap outlines stay uniform across room sizes and zoom levels', async ({page}) => {
  await openMappedFarm(page, true, 3, true)
  const scene = page.locator('.nc-farm-scene')
  await page.getByRole('group', {name:'Whole farm view'}).getByRole('button', {name:'2D heatmap'}).click()
  const small = scene.locator('[data-line-area="a"] .nc-footprint-line')
  const large = scene.locator('[data-line-area="b"] .nc-footprint-line')
  for (const outline of [small,large]) {
    await expect(outline).toHaveAttribute('d', /^M.+Z$/)
    await expect(outline).toHaveCSS('stroke-width', '1px')
    await expect(outline).toHaveCSS('stroke-dasharray', 'none')
  }
  for (const id of ['a','b']) {
    await expect(scene.locator('[data-map-area="'+id+'"]')).toHaveAttribute('data-thermal','true')
    await expect(scene.locator('[data-line-area="'+id+'"] .nc-floor-contour').first()).toHaveAttribute('d', /^M/)
  }
  await scene.screenshot({path:test.info().outputPath('whole-farm.png')})
  const before = await small.getAttribute('d')
  await scene.getByRole('slider',{name:'Map zoom'}).fill('140')
  await expect(small).not.toHaveAttribute('d', before!)
  await expect(large).toHaveCSS('stroke-width','1px')
  await expect(scene.locator('[data-heatmap-area="a"]')).toHaveCSS('background-color','rgba(0, 0, 0, 0)')
  await page.getByRole('combobox',{name:'Choose an Area to inspect'}).selectOption('a')
  await expect(small).toHaveAttribute('d', /^M.+Z$/)
  await expect(large).toHaveCount(0)
  await scene.getByRole('button',{name:'Section sensor 1',exact:true}).hover()
  await expect(scene.getByRole('tooltip')).toContainText('Section sensor 1')
})

test('Farm plan keeps the Node list open across placements and recentres a panned room', async ({page}) => {
  await openMappedFarm(page,true,1)
  await page.goto('/farm-plan')
  const editor=page.locator('.nfa-editor')
  await editor.getByRole('combobox',{name:'Selected Area'}).selectOption('a')
  await editor.getByRole('button',{name:'Nodes',exact:true}).click()
  const picker=editor.locator('.nfa-node-picker')
  const search=picker.getByRole('searchbox')
  await search.fill('Section sensor')
  for(const name of ['Section sensor 2','Section sensor 3']){
    await picker.getByRole('button',{name:name+' — Place in drawing',exact:true}).click()
    await expect(picker.getByRole('button',{name:name+' — Edit position and height',exact:true})).toHaveAttribute('aria-pressed','true')
    await expect(search).toHaveValue('Section sensor')
    await expect(editor.getByLabel('Height above floor, m')).toBeVisible()
  }
  await picker.getByRole('button',{name:'Section sensor 1 — Edit position and height',exact:true}).click()
  await expect(editor.locator('[data-type="sensor-node"]')).toHaveCount(3)
  await expect(picker.getByRole('combobox')).toHaveValue('area')
  const drawing=editor.locator('svg.nfa-canvas'), shape=drawing.locator('.nfa-shape')
  const box=(await drawing.boundingBox())!
  const start={x:box.x+12,y:box.y+25}
  await page.mouse.move(start.x,start.y);await page.mouse.down()
  await page.mouse.move(start.x+65,start.y+25,{steps:5});await page.mouse.up()
  const width=()=>drawing.evaluate(el=>(el as SVGSVGElement).viewBox.baseVal.width)
  const before=await width()
  const offset=()=>shape.evaluate(el=>{
    const room=el.getBoundingClientRect(), view=el.ownerSVGElement!.getBoundingClientRect()
    return Math.hypot(room.x+room.width/2-view.x-view.width/2,room.y+room.height/2-view.y-view.height/2)
  })
  expect(await offset()).toBeGreaterThan(30)
  await shape.click({position:{x:15,y:12}})
  await expect.poll(offset).toBeLessThan(2)
  expect(await width()).toBeCloseTo(before)
  await expect(picker).toBeVisible()
})

test('Overview orbits the pressed area or the whole farm in Equipment', async ({page}) => {
  await openMappedFarm(page)
  const scene=page.locator('.nc-farm-scene')
  const outlines=scene.locator('.nc-farm-zone-outlines polygon')
  await page.getByRole('group',{name:'Whole farm view'}).getByRole('button',{name:'Equipment',exact:true}).click()
  await expect(scene.getByRole('button',{name:'Fit view'})).toBeEnabled()
  await scene.scrollIntoViewIfNeeded()
  const zoom=scene.getByRole('slider',{name:'Map zoom'})
  await zoom.fill('120')
  const frame=()=>scene.evaluate(async host=>{
    await new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve())))
    const rings=Array.from(host.querySelectorAll<SVGPolygonElement>('polygon'),p=>Array.from(p.points))
    const box=host.getBoundingClientRect()
    // The diagonals of each projected rectangle intersect at its physical centre.
    function center(a:DOMPoint,b:DOMPoint,c:DOMPoint,d:DOMPoint) {
      const vx=c.x-a.x,vy=c.y-a.y,wx=d.x-b.x,wy=d.y-b.y
      const t=((b.x-a.x)*wy-(b.y-a.y)*wx)/(vx*wy-vy*wx)
      return {x:box.x+a.x+t*vx,y:box.y+a.y+t*vy}
    }
    return {room:center(rings[0][0],rings[0][1],rings[0][2],rings[0][3]),
      farm:center(rings[0][0],rings[1][1],rings[1][2],rings[0][3]),
      roomB:center(rings[1][0],rings[1][1],rings[1][2],rings[1][3]),
      middle:{x:box.x+box.width/2,y:box.y+box.height/2}, blank:{x:box.x+9,y:box.y+9}, corner:rings[0][0].x}
  })
  for(const axis of ['room','farm'] as const) {
    const initial=await frame(), press=axis==='room'?initial.room:initial.blank
    await page.mouse.move(press.x,press.y)
    await expect(outlines.first()).toHaveAttribute('data-active',axis==='room'?'true':'false')
    await page.mouse.down()
    const centered=await frame()
    expect(Math.hypot(centered[axis].x-centered.middle.x,centered[axis].y-centered.middle.y)).toBeLessThan(3)
    await page.mouse.move(press.x+145,press.y+35,{steps:10})
    await expect(outlines.first()).toHaveAttribute('data-active',axis==='room'?'true':'false')
    await page.mouse.up()
    const after=await frame()
    expect(Math.abs(after.corner-centered.corner)).toBeGreaterThan(5)
    expect(Math.hypot(after[axis].x-after.middle.x,after[axis].y-after.middle.y)).toBeLessThan(3)
    await expect(scene).not.toHaveAttribute('data-isolated-area',/.+/)
  }
  const label=scene.locator('[data-orbit-area="b"]')
  await expect(zoom).toHaveValue('120')
  await scene.getByRole('button',{name:'Fit view'}).click()
  const roomB=(await frame()).roomB
  await page.mouse.move(roomB.x,roomB.y)
  await expect(label).toHaveAttribute('data-hovered','true')
  const labelBox=(await label.boundingBox())!
  const x=labelBox.x+labelBox.width/2,y=labelBox.y+labelBox.height/2
  await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x-100,y+15,{steps:8});await page.mouse.up()
  await expect(scene).not.toHaveAttribute('data-isolated-area',/.+/)
  await scene.getByRole('button',{name:'Fit view'}).click()
  const click=(await frame()).roomB
  await page.mouse.move(click.x+12,click.y+12)
  await page.mouse.down()
  const held=await frame()
  expect(Math.hypot(held.roomB.x-held.middle.x,held.roomB.y-held.middle.y)).toBeLessThan(3)
  await page.mouse.up()
  await expect(scene).toHaveAttribute('data-isolated-area','b')
})

test('Overview pans its fixed plan and restores the separate farm and room viewports', async ({page}) => {
  await openMappedFarm(page)
  const scene = page.locator('.nc-farm-scene')
  const slider = scene.getByRole('slider', {name:'Map zoom'})
  const area = page.getByRole('combobox', {name:'Choose an Area to inspect'})
  const heatmap = page.getByRole('button', {name:'2D heatmap', exact:true})
  const equipment = page.getByRole('button', {name:'Equipment', exact:true})
  const polygon = scene.locator('.nc-farm-zone-outlines polygon').first()
  const points = async () => {
    await expect(polygon).toHaveAttribute('points', /,/)
    return polygon.evaluate(el => Array.from((el as SVGPolygonElement).points, p => [p.x,p.y]))
  }
  async function pan(dx: number, dy: number) {
    await scene.scrollIntoViewIfNeeded()
    const box = (await scene.boundingBox())!
    const x = box.x + box.width * .42, y = box.y + box.height * .45
    const before = await points()
    expect(Math.abs(before[1][1] - before[0][1])).toBeLessThan(.1)
    expect(Math.abs(before[2][0] - before[1][0])).toBeLessThan(.1)
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x+dx, y+dy, {steps:6})
    await page.mouse.up()
    await expect.poll(async () => (await points()).every(([x,y],i) =>
      Math.abs(x-before[i][0]-dx)<1 && Math.abs(y-before[i][1]-dy)<1)).toBe(true)
    return points()
  }
  await heatmap.click()
  await expect(slider).toHaveValue('100')
  await scene.locator('canvas').hover({position:{x:150,y:90}})
  await page.mouse.wheel(0,-120)
  await expect(slider).not.toHaveValue('100')
  const farmZoom = await slider.inputValue()
  const farm = await pan(32,26)
  await area.selectOption('a')
  await expect(slider).toHaveValue('100')
  await slider.fill('125')
  await expect(slider).toHaveAttribute('aria-valuetext','125%')
  const room = await pan(-36,18)
  await equipment.click()
  await heatmap.click()
  await expect(slider).toHaveValue('125')
  await expect.poll(points).toEqual(room)
  await area.selectOption('b')
  await expect(slider).toHaveValue('100')
  await pan(14,-16)
  await area.selectOption('a')
  await expect.poll(points).toEqual(room)
  await page.reload()
  await expect(slider).toHaveValue('125')
  await expect.poll(points).toEqual(room)
  await area.selectOption('')
  await heatmap.click()
  await expect(slider).toHaveValue(farmZoom)
  await expect.poll(points).toEqual(farm)
})

test('Overview switches directly between the 2D heatmap and whole farm and restores the current member’s choice', async ({ page }) => {
  const session = await openMappedFarm(page)
  const farm = page.getByRole('group', { name: 'Whole farm view', exact: true })
  const room = page.getByRole('group', { name: 'Room view', exact: true })
  const equipment = farm.getByRole('button', { name: 'Equipment' })
  const area = page.getByRole('combobox', { name: 'Choose an Area to inspect' })
  const scene = page.locator('.nc-farm-scene')

  await expect(equipment).toHaveAttribute('aria-pressed', 'true')
  await farm.getByRole('button', { name: '2D heatmap' }).click()
  await expect(page.getByRole('group', { name: 'Whole farm heatmap scale' })).toBeVisible()
  await expect(scene.locator('[data-map-area="a"]')).toHaveAttribute('data-thermal','true')
  await expect(scene.locator('[data-map-area="b"]')).toHaveAttribute('data-thermal','false')
  await area.selectOption('b')
  await expect(area).toHaveValue('b')
  await expect.poll(()=>page.evaluate(()=>JSON.parse(localStorage.getItem('neurocrop.overview.map.v1:test:farm-section') || '{}'))).toMatchObject({areaId:'b', focused:true, mode:'heatmap'})
  await expect(scene).toHaveAttribute('data-room-layer','heatmap')
  await page.reload()
  await expect(room.getByRole('button', { name: '2D heatmap' })).toHaveAttribute('aria-pressed', 'true')
  await expect(area).toHaveValue('b')
  session.userId = 'another-member'
  await page.reload()
  await expect(equipment).toHaveAttribute('aria-pressed','true')
  session.userId = 'farm-section'
  session.organizationId = 'another-farm'
  await page.reload()
  await expect(equipment).toHaveAttribute('aria-pressed','true')
  session.organizationId = 'test'
  await page.reload()
  await expect(scene).toHaveAttribute('data-room-layer','heatmap')
  await expect(area).toHaveValue('b')
  await page.getByRole('button',{name:'Back to whole farm'}).click()
  await equipment.click()
  await page.reload()
  await expect(equipment).toHaveAttribute('aria-pressed','true')
})

test('Overview defaults to Condition and dismisses its colour settings on an outside press', async ({ page }) => {
  await openMappedFarm(page, false)
  const options = page.locator('.nc-climate-options')
  const trigger = options.locator('summary')
  const panel = options.locator('.nc-climate-options-panel')
  await trigger.click()
  await expect(panel.getByRole('button', { name: 'Condition', exact: true })).toHaveAttribute('aria-pressed', 'true')
  const contrast = panel.getByRole('button', { name: 'Contrast', exact: true })
  await contrast.click()
  await expect(contrast).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('combobox', { name: 'Area', exact: true }).click()
  await expect(panel).toBeHidden()
  await page.keyboard.press('Escape')
  await page.reload()
  await trigger.click()
  await expect(contrast).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(trigger).toBeFocused()
})

test('a platform administrator can revisit an Area map and switch to 3D without a saved whole-farm plan', async ({ page }) => {
  await openMappedFarm(page, false)
  const switcher = page.getByRole('group', { name: 'Overview map view', exact: true })
  await expect(switcher.getByRole('button', { name: 'Whole farm', exact: true })).toBeDisabled()
  await expect(switcher.getByRole('button', { name: '2D heatmap', exact: true })).toHaveAttribute('aria-pressed', 'true')
  const area = page.getByRole('combobox', { name: 'Area', exact: true })
  await area.selectOption('b')
  const map = page.getByRole('region', { name: 'Room 2 live climate map', exact: true })
  await expect(map.locator('.gh-canvas-shell')).toBeVisible()
  const drawing = map.locator('.konvajs-content')
  const key = 'neurocrop.heatmap.camera.v1:' + JSON.stringify(['test:farm-section', 'standalone:b'])
  const viewport = () => page.evaluate(k => JSON.parse(sessionStorage.getItem(k) || 'null'), key)
  await drawing.hover()
  await page.mouse.wheel(0,-120)
  await expect.poll(async () => (await viewport())?.zoom ?? 1).toBeLessThan(1)
  const zoomed = await viewport()
  const box = (await drawing.boundingBox())!
  const x = box.x + box.width / 2, y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x+36, y+20, {steps:6})
  await page.mouse.up()
  await expect.poll(async () => (await viewport()).mapOffset[0]).toBeGreaterThan(zoomed.mapOffset[0])
  await page.mouse.move(1,1)
  const moved = await drawing.screenshot()
  await page.reload()
  await expect(area).toHaveValue('b')
  const threeD = map.getByRole('button', { name: '3D', exact: true })
  await threeD.click()
  await expect(threeD).toHaveAttribute('aria-pressed', 'true')
  await map.getByRole('button', {name:'2D',exact:true}).click()
  await page.mouse.move(1,1)
  await expect.poll(async () => (await drawing.screenshot()).equals(moved)).toBe(true)
})

for (const engine of ['WebGPU', 'WebGL'] as const) {
  test(`farm selection isolates an Area, restores the farm camera and toggles the floor heatmap in ${engine}`, async ({ page }) => {
    test.setTimeout(90000)
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
    if (engine === 'WebGL') await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true }))
    await openMappedFarm(page)
    const farm = page.locator('.nc-farm-scene'), farmCanvas = farm.locator('canvas')
    await farm.scrollIntoViewIfNeeded()
    await expect(farmCanvas).toBeVisible()
    await expect(page.locator('.nc-farm-comparison-legend')).toHaveCount(0)
    const before = await farmCanvas.boundingBox()
    const other = farm.getByRole('button', { name: 'Room 2', exact: true })
    await expect(other).toHaveCSS('opacity', '0')
    const transform = await other.evaluate(element => element.style.transform)
    await page.getByRole('combobox', { name: 'Choose an Area to inspect', exact: true }).selectOption('a')
    await expect(page.locator('.nc-farm-area-summary')).toBeVisible()
    await expect(farm).toHaveAttribute('data-isolated-area', 'a')
    await expect(other).toHaveCount(0)
    expect((await farmCanvas.boundingBox())!.width).toBeLessThan(before!.width)
    const equipmentZoom = await farm.getByRole('slider',{name:'Map zoom'}).inputValue()
    const roomSummary = page.locator('.nc-farm-area-summary')
    await expect(roomSummary.getByRole('heading', { name: 'Sensors' })).toBeVisible()
    await page.getByRole('group', { name: 'Room view' }).getByRole('button', { name: '2D heatmap' }).click()
    await expect(farm).toHaveAttribute('data-room-layer','heatmap')
    await expect(farm).toHaveAttribute('data-floor-ready','true')
    await expect(page.locator('.nfm-floor-controls').getByText('Mapped range', { exact: true })).toBeVisible()
    await expect(roomSummary.getByText('Mapped range', { exact: true })).toHaveCount(0)
    const markers = farm.locator('.nc-floor-sensor-target')
    await expect(markers).toHaveCount(3)
    await markers.first().hover()
    await expect(farm.getByRole('tooltip')).toContainText('Section sensor')
    const slider = farm.getByRole('slider',{name:'Map zoom'})
    await slider.fill('150')
    await expect(slider).toHaveAttribute('aria-valuetext','150%')
    await page.getByRole('group',{name:'Room view'}).getByRole('button',{name:'Equipment'}).click()
    await expect(farm).toHaveAttribute('data-room-layer','equipment')
    await expect(markers).toHaveCount(0)
    await expect(slider).toHaveValue(equipmentZoom)
    await expect(page.locator('.nc-farm-area-summary')).toBeVisible()
    await expect(farm).toHaveAttribute('data-isolated-area', 'a')
    await page.locator('.nc-farm-monitor-toolbar').getByRole('button', { name: 'Back to whole farm', exact: true }).click()
    await expect(page.locator('.nc-farm-area-summary')).toHaveCount(0)
    await expect(other).toHaveCount(1)
    await expect.poll(() => other.evaluate(element => element.style.transform)).toBe(transform)
    const restored = await farmCanvas.boundingBox()
    expect(restored?.width).toBe(before?.width)
    expect(restored?.height).toBe(before?.height)
    expect(await other.evaluate(element => element.style.transform)).toBe(transform)
    expect(errors).toEqual([])
  })
}
