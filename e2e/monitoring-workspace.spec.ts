import { expect, test, type Page } from '@playwright/test'

async function setup(page: Page, start = '/nodes') {
  const api = 'http://monitoring.test'
  const now = new Date().toISOString()
  const late = new Date(Date.now() - 20 * 60_000).toISOString()
  const old = new Date(Date.now() - 3 * 3600_000).toISOString()
  const ids = ['0011223344556601', '0011223344556602', '0011223344556603']
  const nodes = [
    { devEui: ids[0], name: 'NSN-000001', areaId: 'a', sectionId: 'stable', level: 86, transportStatus: 'live', lastReceivedAt: now, sensorPresence: { scd41: false }, support: { code: 'reporting', expectedIntervalSec: 300, elapsedIntervals: 0 } },
    { devEui: ids[1], name: 'NSN-000002', areaId: 'a', sectionId: 'hot', level: 63, transportStatus: 'delayed', lastReceivedAt: late, support: { code: 'node_unavailable', expectedIntervalSec: 300, elapsedIntervals: 4 } },
    { devEui: ids[2], name: 'NSN-000003', areaId: 'a', sectionId: 'offline', level: 22, transportStatus: 'offline', lastReceivedAt: old, support: { code: 'gateway_unavailable', expectedIntervalSec: 300, elapsedIntervals: 36 } },
  ]
  const sections = [
    { id: 'stable', name: 'Stable bay', areaId: 'a', profileId: 'tomato' },
    { id: 'hot', name: 'Hot bay', areaId: 'a', profileId: 'tomato' },
    { id: 'offline', name: 'No current data', areaId: 'a', profileId: 'tomato' },
  ]
  const zones = sections.map((s, i) => ({ ...s, profile: 'tomato', score: [94, 32, null][i],
    conditionStatus: ['optimal', 'critical', 'unknown'][i], sensorCount: 1, batteryNodes: [nodes[i]],
    availableMetrics: i === 1 ? ['batteryLevel'] : ['airTemp', 'humidity', 'co2'],
    configuredMetrics: i === 1 ? ['batteryLevel'] : ['airTemp', 'humidity', 'co2'],
    mainCondition: { metricId: 'airTemp', value: [22, 32, null][i], target: [18, 26], unit: '°C' }, computedAt: now }))
  const latest = Object.fromEntries(sections.map((s, i) => [s.id, {
    lastObservedAt: [now, late, old][i], observedAt: [now, late, old][i], expectedUplinkIntervalSec: 300,
    reportingNodes: i ? 0 : 1, registeredNodes: 1,
    observations: {
      airTemp: { value: [22, 32, 19][i], lastObservedAt: [now, late, old][i], expectedIntervalSec: 300, unit: '°C', nodes: [{ devEui: ids[i], value: [22, 32, 19][i], observedAt: [now, late, old][i], expectedIntervalSec: 300 }] },
      humidity: { value: [65, 44, 71][i], lastObservedAt: [now, late, old][i], expectedIntervalSec: 300, unit: '%' },
      co2: { value: null, state: 'no-data', lastObservedAt: now, unit: 'ppm', nodes: i === 0
        ? [{ devEui: ids[i], value: 682, observedAt: now, expectedIntervalSec: 1800 }]
        : i === 1 ? [{ devEui: ids[i], value: 525, observedAt: late, expectedIntervalSec: 1800,
          measurementContext: { targetName: 'HAS2', targetType: 'incubator', spatialScope: 'point' } }] : [] },
      ...(i === 0 ? { soilTemp: { value: null, nodes: [{ devEui: ids[i], value: 22.2, observedAt: old, expectedIntervalSec: 300 }] } } : {}),
    },
  }]))
  await page.route('**/runtime-config.js*', r => r.fulfill({ contentType: 'application/javascript', body: `window.NEUROCROP_CONFIG={apiBaseUrl:'${api}'};` }))
  await page.route(`${api}/**`, async route => {
    const url = new URL(route.request().url()), path = url.pathname
    let data: unknown = {}
    if (path === '/auth/me') data = { user: { id: 'ux-test', email: 'grower@example.test', name: 'Grower', role: 'owner', organizationId: 'test' } }
    if (path === '/areas') data = { areas: [{ id: 'a', name: 'Greenhouse 1', kind: 'Greenhouse' }] }
    if (path === '/sections') data = { sections }
    if (path === '/nodes') data = { nodes }
    if (path === '/areas/a/map') data = {
      nodes: nodes.map(node => ({ ...node, batteryPercent: node.level, measurements: { airTemperatureC: 19.8 } })),
    }
    if (path === '/dashboard') data = { sites: [{ id: 'a', name: 'Greenhouse 1', mapEnabled: false, zones }] }
    if (path === '/crop-profiles') data = { profiles: [{ id: 'tomato', name: 'Tomatoes', crop: 'Tomato', metrics: { airTemp: { optimal: [18, 26] }, humidity: { optimal: [60, 80] }, co2: { optimal: [600, 1000] } } }] }
    if (path === '/readings/latest-batch') data = { readings: latest }
    if (path === '/readings/latest') data = latest[url.searchParams.get('sectionId') || 'stable']
    if (path === '/history/node-metrics') data = { metrics: ['airTemp', 'humidity', 'co2', 'batteryLevel'] }
    if (path === '/history/moved-nodes') data = { nodes: [] }
    if (path === '/history' && url.searchParams.has('devEui')) data = {
      devEui: url.searchParams.get('devEui'), aggregation: 'node_average_10m',
      points: [{ observedAt: now, value: 19.8 }],
    }
    if (path === '/actions/today') data = { actions: [{ id: 'hot:airTemp:high', areaId: 'a', sectionId: 'hot', sectionName: 'Hot bay', metricId: 'airTemp', metricLabel: 'Air temperature', state: 'critical', value: 32, target: [18, 26], unit: '°C', title: 'Temperature above target', reason: 'Hot bay is above its crop target.', recommendedAction: 'Check cooling and ventilation.', priorityScore: 90, observedAt: now }] }
    if (path.endsWith('/sensors')) data = { sensors: [] }
    if (path.endsWith('/uplinks')) data = { uplinks: [] }
    await route.fulfill({ json: data })
  })
  await page.goto(start)
  await page.locator('[data-product-choice="greenhouse"]').click()
}

test('Node data links open the selected device and resolve its assigned section after reload', async ({ page }) => {
  await setup(page)
  const row = page.locator('.nc-node-table tr').filter({ hasText: 'NSN-000002' })
  await row.getByRole('link', { name: 'Readings · NSN-000002' }).click()
  await expect(page.getByRole('heading', { name: 'NSN-000002' })).toBeVisible()
  await expect(page.locator('.nc-readings-hero')).toContainText('Hot bay')
  await expect(page.locator('[data-metric="batteryLevel"] strong')).toContainText('63')
  await page.goBack()
  const historyRequest = page.waitForRequest(request => {
    const url = new URL(request.url())
    return url.pathname === '/history' && url.searchParams.get('devEui') === '0011223344556602'
  })
  await row.getByRole('link', { name: 'Trends · NSN-000002' }).click()
  expect(new URL((await historyRequest).url()).searchParams.get('sectionId')).toBe('hot')
  await page.reload()
  await expect(page.locator('.nc-trends-head h1')).toHaveText('NSN-000002')
  await expect(page.locator('.nc-trends-head')).toContainText('Hot bay')
})

test('sensor metrics use node history when the section only lists battery', async ({ page }) => {
  await setup(page, '/history?section=hot')
  await page.locator('.nc-trends-node-select summary').click()
  await page.locator('.nc-trends-node-menu').getByText('NSN-000002', { exact: true }).click()
  const metricControls = page.getByRole('navigation', { name: 'Metric' })
  await expect(metricControls.getByRole('button', { name: 'Humidity' })).toBeVisible()
  await page.locator('.nc-trends-node-select summary').click()
  await page.getByRole('button', { name: '7d', exact: true }).click()
  await page.getByLabel('Node charts').selectOption('0011223344556602')
  await expect(page.getByRole('heading', { name: 'NSN-000002' })).toBeVisible()
  await expect(page.getByRole('button', { name: '7d', exact: true })).toHaveClass('active')
  await expect(metricControls.getByRole('button', { name: 'Humidity' })).toBeVisible()
  await expect(metricControls.getByRole('button', { name: 'CO₂' })).toBeVisible()
  const historyRequest = page.waitForRequest(request => {
    const url = new URL(request.url())
    return url.pathname === '/history' && url.searchParams.get('devEui') === '0011223344556602'
      && url.searchParams.get('metric') === 'humidity'
  })
  await metricControls.getByRole('button', { name: 'Humidity' }).click()
  expect(new URL((await historyRequest).url()).searchParams.get('sectionId')).toBe('hot')
  await page.getByRole('button', { name: '24h', exact: true }).click()
  const chart = page.getByRole('img', { name: /Relative humidity.*24h trend/ })
  await expect.poll(() => chart.evaluate((element) => {
    const engine = (window as unknown as { echarts?: {
      getInstanceByDom: (element: Element) => { getOption: () => { xAxis: Array<{ min: number; max: number }> } } | undefined
    } }).echarts
    const axis = engine?.getInstanceByDom(element)?.getOption().xAxis[0]
    return axis ? axis.max - axis.min : null
  })).toBe(24 * 60 * 60 * 1000)
  await page.getByRole('button', { name: 'Climate', exact: true }).click()
  await metricControls.getByRole('button', { name: 'CO₂', exact: true }).click()
  const combined = page.getByRole('img', { name: /Air temperature, Relative humidity, CO₂, 24h trend/ })
  await expect(combined).toBeVisible()
  await expect.poll(() => combined.evaluate(element => {
    const engine = (window as unknown as { echarts?: {
      getInstanceByDom: (element: Element) => { getOption: () => { xAxis: unknown[]; yAxis: unknown[]; series: Array<{ xAxisIndex: number }> } } | undefined
    } }).echarts
    const option = engine?.getInstanceByDom(element)?.getOption()
    return option && { xAxes: option.xAxis.length, yAxes: option.yAxis.length, seriesAxes: option.series.map(series => series.xAxisIndex) }
  })).toEqual({ xAxes: 1, yAxes: 3, seriesAxes: [0, 0, 0] })
})

test('Readings keeps incubator CO₂ on its node row when there is no section average', async ({ page }) => {
  await setup(page, '/readings')
  const section = page.locator('.nc-section-summary-row').filter({ hasText: 'Hot bay' })
  await expect(section.getByRole('button', { name: /Open Hot bay .* trend/ }).filter({ hasText: '525' })).toHaveCount(0)
  await section.getByRole('button', { name: 'Hot bay', exact: true }).click()
  await expect(page.locator('#nc-section-nodes-hot')).toContainText('525')
})

test('Trends exports an Excel workbook in five-minute rows by default', async ({ page }) => {
  await setup(page, '/history?section=hot&range=24h')
  await page.route('http://monitoring.test/exports/measurements.csv?*', route => {
    const format = new URL(route.request().url()).searchParams.get('format')
    return route.fulfill({
      contentType: format === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'text/csv',
      headers: { 'Content-Disposition': `attachment; filename="measurements.${format}"` },
      body: 'Test fixture',
    })
  })
  const exportButton = page.getByRole('button', { name: 'Export', exact: true })
  await exportButton.click()
  const dialog = page.getByRole('dialog', { name: 'Export selected data' })
  await expect(dialog.getByRole('radio', { name: 'Excel (.xlsx)' })).toBeChecked()
  await expect(dialog.getByRole('radio', { name: /^5 minutes/ })).toBeChecked()
  await dialog.getByRole('radio', { name: /^7d/ }).check()
  await expect(dialog.getByRole('radio', { name: /^5 minutes/ })).toBeChecked()
  const workbookRequest = page.waitForRequest(request => request.url().includes('/exports/measurements.csv?'))
  const workbook = page.waitForEvent('download')
  await dialog.getByRole('button', { name: 'Download Excel' }).click()
  const params = new URL((await workbookRequest).url()).searchParams
  expect(Object.fromEntries(params)).toMatchObject({ format: 'xlsx', layout: 'table', resolution: '5', sectionId: 'hot', devEuis: '0011223344556602' })
  expect(params.has('diagnostics')).toBe(false)
  expect((await workbook).suggestedFilename()).toMatch(/\.xlsx$/)

  await exportButton.click()
  await dialog.getByRole('radio', { name: /^CSV\b/ }).check()
  await dialog.getByRole('radio', { name: /^Original readings/ }).check()
  const originalRequest = page.waitForRequest(request => request.url().includes('/exports/measurements.csv?'))
  await dialog.getByRole('button', { name: 'Download CSV' }).click()
  expect(Object.fromEntries(new URL((await originalRequest).url()).searchParams)).toMatchObject({ format: 'csv', layout: 'table', resolution: 'raw' })
})

test('focused node readings hide disconnected and expired sensor readings', async ({ page }) => {
  await setup(page)
  await page.getByRole('link', { name: 'Readings · NSN-000001' }).click()
  await expect(page.getByRole('heading', { name: 'NSN-000001' })).toBeVisible()
  await expect(page.locator('[data-metric="airTemp"] strong')).toContainText('22')
  await expect(page.locator('[data-metric="batteryLevel"] strong')).toContainText('86')
  await expect(page.locator('[data-metric="co2"], [data-metric="soilTemp"]')).toHaveCount(0)
  await expect(page.getByText('Last known', { exact: true })).toHaveCount(0)
})

test('Nodes prioritizes attention and exposes filters, instructions and sensor details', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await setup(page)
  await expect(page.locator('.nc-node-table tbody tr')).toHaveCount(3)
  await expect(page.locator('.nc-node-table tbody tr').first()).toContainText('NSN-000002')
  await page.screenshot({ path: test.info().outputPath('neurocrop-nodes-refresh.png'), animations: 'disabled' })
  await page.locator('.nc-structure-summary').getByRole('button', { name: /Needs attention/ }).click()
  await expect(page.locator('.nc-node-table tbody tr')).toHaveCount(1)
  await expect(page.locator('.nc-node-table tbody')).toContainText('Delayed')
  await page.locator('.nc-node-identity').click()
  await expect(page.locator('.nc-node-support')).toContainText('Check node power')
  await expect(page.locator('.node-detail-health h3')).toHaveText('Data is arriving late')
  expect(await page.locator('.nc-node-support').evaluate(el => el.nextElementSibling?.classList.contains('node-detail-overview'))).toBe(true)
  await expect(page.locator('.nc-node-support > details')).not.toHaveAttribute('open')
  await page.screenshot({ path: test.info().outputPath('neurocrop-node-detail-refresh.png'), animations: 'disabled' })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(errors).toEqual([])
})

test('Readings preserves current, delayed and missing measurements in its original layout', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  await page.setViewportSize({ width: 1440, height: 1000 })
  await setup(page, '/readings')
  await expect(page.locator('.nc-reading-cell[data-quality="stale"]').first()).toBeVisible()
  await expect(page.locator('.nc-reading-cell[data-quality="offline"]').first()).toBeVisible()
  await expect(page.locator('.nc-reading-cell[data-quality="no-data"]').first()).toContainText('No data')
  await expect(page.locator('.nc-reading-cell[data-quality="stale"]').first()).toContainText('32')
  await page.screenshot({ path: test.info().outputPath('neurocrop-readings-restored.png'), animations: 'disabled' })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.locator('.nc-section-summary-row').first().scrollIntoViewIfNeeded()
  expect(errors).toEqual([])
})
