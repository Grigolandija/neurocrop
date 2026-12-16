import { expect, test, type Page } from '@playwright/test'
import { apiBaseUrl, authenticate, password, prepareRuntime, selectGreenhouse } from './support/session'

function navigation(page: Page, action: string) {
  return page.locator(`[data-sidebar-action="${action}"]:visible`)
}

test('wrong password shows an inline login error', async ({ page }) => {
  await prepareRuntime(page)
  await page.goto('/')
  await page.locator('#loginEmail').fill('tenant-a@ci.neurocrop.test')
  await page.locator('#loginPassword').fill('Definitely-wrong-password')
  await page.locator('#loginSubmit').click()
  await expect(page.locator('#loginError')).toBeVisible()
  await expect(page.locator('#dashboardShell')).toHaveCount(0)
})

test('sign-in shows product selection before preparing the Greenhouse workspace', async ({ page }) => {
  await prepareRuntime(page)
  await page.goto('/')
  await expect(page.locator('#loginForm')).toBeVisible()
  await expect(page.locator('.product-entry-screen')).toHaveCount(0)
  await expect(page.locator('.app-route-loading')).toHaveCount(0)

  await page.evaluate(() => {
    const state = window as Window & { __workspaceLoadingBeforeProductChoice?: boolean }
    state.__workspaceLoadingBeforeProductChoice = false
    const observer = new MutationObserver(() => {
      if (document.querySelector('.app-route-loading') && !document.querySelector('[data-product-choice]')) {
        state.__workspaceLoadingBeforeProductChoice = true
      }
    })
    observer.observe(document.body, { childList: true, subtree: true })
  })

  await page.locator('#loginEmail').fill('tenant-a@ci.neurocrop.test')
  await page.locator('#loginPassword').fill(password)
  await page.locator('#loginSubmit').click()

  await expect(page.locator('[data-product-choice="field"]')).toBeVisible()
  await expect(page.locator('[data-product-choice="greenhouse"]')).toBeVisible()
  await expect(page.locator('#dashboardShell')).toHaveCount(0)
  expect(await page.evaluate(() => (window as Window & { __workspaceLoadingBeforeProductChoice?: boolean }).__workspaceLoadingBeforeProductChoice)).toBe(false)

  await selectGreenhouse(page)

  await page.route('**/areas', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600))
    await route.continue()
  })
  await page.reload()
  await expect(page.locator('.session-loading')).toBeVisible()
  await expect(page.locator('.app-route-loading')).toHaveCount(0)
  await expect(page.locator('#dashboardShell')).toBeVisible()
})

test('password recovery requests only the account email', async ({ page }) => {
  await prepareRuntime(page)
  await page.goto('/forgot-password')
  await expect(page.getByRole('heading', { name: 'Forgot your password?' })).toBeVisible()
  await expect(page.locator('input[type="password"]')).toHaveCount(0)
  await page.getByLabel('Email address').fill('tenant-a@ci.neurocrop.test')
  await page.getByRole('button', { name: 'Send reset link' }).click()
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible()
  await expect(page.getByRole('status')).toContainText('valid for 60 minutes')
  await expect(page.locator('input[type="password"]')).toHaveCount(0)
})

test('workspace navigation requires a Farm plan and Area, without a mandatory growing group', async ({ page }) => {
  await authenticate(page, 'tenant-empty@ci.neurocrop.test')
  await expect(page).toHaveURL(/\/farm-plan$/)
  await expect(navigation(page, 'farm-plan')).toBeEnabled()
  await expect(navigation(page, 'sites')).toBeEnabled()
  await expect(navigation(page, 'settings')).toBeEnabled()
  await expect(navigation(page, 'zones')).toHaveCount(0)
  await expect(navigation(page, 'overview')).toBeDisabled()
  await page.goto('/nodes')
  await expect(page).toHaveURL(/\/farm-plan$/)

  const response = await page.request.post(`${apiBaseUrl}/auth/login`, {
    data: { email: 'tenant-large@ci.neurocrop.test', password },
  })
  expect(response.ok(), await response.text()).toBeTruthy()
  await page.goto('/')
  await expect(page).toHaveURL(/\/$/)
  await expect(navigation(page, 'farm-plan')).toBeEnabled()
  await expect(navigation(page, 'sites')).toBeEnabled()
  await expect(navigation(page, 'zones')).toHaveCount(0)
  await expect(navigation(page, 'settings')).toBeEnabled()
  await expect(navigation(page, 'nodes')).toBeEnabled()
  await expect(navigation(page, 'overview')).toBeEnabled()
  await navigation(page, 'nodes').click()
  await expect(page.locator('.node-fleet-page')).toBeVisible()
})

test('React shell renders only the active primary workspace during navigation', async ({ page }) => {
  await authenticate(page)
  await expect(page.locator('#headerAccountEmail')).toHaveText('tenant-a@ci.neurocrop.test')
  await expect(page.locator('[data-workspace-host]')).toHaveCount(1)
  await expect(page.locator('[data-workspace-host]')).toHaveAttribute('data-workspace-route', '/')
  await expect(page.locator('[data-nc-react-workspace="overview"]')).toBeVisible()

  const routes = [
    ['sites', '/areas', '.nc-areas-page'],
    ['farm-plan', '/farm-plan', '.nfa-editor'],
    ['nodes', '/nodes', '.node-fleet-page'],
    ['readings', '/readings', '.nc-readings-workspace'],
    ['history', '/history', '.nc-trends-page'],
    ['alerts', '/alerts', '.nc-alerts-page'],
    ['actions', '/actions', '.nc-actions-page'],
    ['crop-profiles', '/crop-profiles', '[data-react-crop-profiles]'],
    ['simulator', '/simulator', '.nc-simulator'],
    ['settings', '/settings', '.nc-settings-page'],
    ['organization', '/organization', '.nc-organization-page'],
  ] as const

  for (const [action, route, workspace] of routes) {
    await navigation(page, action).click()
    await expect(page).toHaveURL(new RegExp(`${route.replace('/', '\\/')}$`))
    await expect(page.locator('[data-workspace-host]')).toHaveCount(1)
    await expect(page.locator('[data-workspace-host]')).toHaveAttribute('data-workspace-route', route)
    await expect(page.locator('[data-workspace-host]').locator(workspace)).toBeVisible()
    await expect(page.locator('.app-route-loading')).toHaveCount(0)
  }
})

test('Overview turns crop risk into a prioritized, verifiable task', async ({ page }) => {
  const response = await page.request.post(`${apiBaseUrl}/auth/login`, {
    data: { email: 'tenant-a@ci.neurocrop.test', password },
  })
  expect(response.ok(), await response.text()).toBeTruthy()
  await prepareRuntime(page)
  await page.route('**/actions/today', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      generatedAt: new Date().toISOString(),
      actions: [{
        id: 'section-ci-a:airTemp:high',
        riskKind: 'target-deviation',
        areaId: 'area-ci-a',
        areaName: 'CI Area A',
        sectionId: 'section-ci-a',
        sectionName: 'CI Section A',
        metricId: 'airTemp',
        metricLabel: 'Air temperature',
        state: 'critical',
        value: 31,
        unit: '°C',
        target: [18, 26],
        title: 'Reduce air temperature',
        reason: 'Air temperature is above the crop target.',
        recommendedAction: 'Inspect ventilation and cooling.',
        likelyCause: 'Insufficient ventilation or cooling',
        observedAt: new Date().toISOString(),
        firstDetectedAt: new Date(Date.now() - 95 * 60_000).toISOString(),
        durationMinutes: 95,
        trend: 'worsening',
        priorityScore: 88,
        reportingNodes: 5,
        affectedNodes: 3,
      }],
    }),
  }))
  await page.route('**/actions/overview-summary', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      today: { improvementsConfirmed: 2, awaitingVerification: 1, unchanged: 0, worsened: 0 },
      recentResults: [],
    }),
  }))
  await page.route('**/actions/today/*/feedback', (route) => route.fulfill({
    status: 201,
    contentType: 'application/json',
    body: JSON.stringify({ feedback: { status: 'in_progress' } }),
  }))

  await page.goto('/')
  await selectGreenhouse(page)
  await expect(page.locator('.nc-risk-facts')).toContainText('Worsening')
  await expect(page.locator('.nc-risk-facts')).toContainText('3 / 5 nodes')
  await expect(page.locator('.nc-result-loop')).toContainText('2 improved')
  await page.getByRole('button', { name: 'Start highest-priority task' }).click()
  const actionDialog = page.getByRole('dialog', { name: /Recommended checks/ })
  const priorityAction = actionDialog.locator('.nc-action-item').filter({ hasText: 'CI Section A' })
  await expect(actionDialog).toBeVisible()
  await expect(priorityAction).toHaveCount(1)
  await priorityAction.getByRole('button', { name: 'Start check' }).click()
  await expect(priorityAction).toHaveAttribute('data-status', 'in-progress')
})

test('account menus open beside the button that was clicked', async ({ page }) => {
  await authenticate(page)
  await page.locator('.sidebar-user-wrap .user-tile').click()
  await expect(page.locator('.sidebar-account-menu')).toBeVisible()
  await expect(page.locator('.header-account-menu')).toBeHidden()

  await page.locator('.header-account-button').click()
  await expect(page.locator('.header-account-menu')).toBeVisible()
  await expect(page.locator('.sidebar-account-menu')).toBeHidden()
})

test('LT/EN belongs to React state, persists, and no legacy runtime is loaded', async ({ page }) => {
  await authenticate(page)
  await page.locator('[data-language-option="lt"]:visible').click()
  await expect(navigation(page, 'overview')).toContainText('Apžvalga')
  await expect(page.locator('html')).toHaveAttribute('lang', 'lt')
  await expect(page.locator('script[src*="approved-dashboard-runtime"], script[src*="neurocrop-i18n-lt"]')).toHaveCount(0)

  const localizedRoutes = [
    ['sites', '.nc-areas-page', 'Erdvės'],
    ['farm-plan', '.nfa-editor', 'Area'],
    ['nodes', '.node-fleet-page', 'Sensorių mazgai'],
    ['readings', '.nc-readings-workspace', 'Visi dabartiniai rodmenys vienoje vietoje'],
    ['alerts', '.nc-alerts-page', 'Perspėjimai'],
    ['actions', '.nc-actions-page', 'Veiksmai'],
    ['crop-profiles', '[data-react-crop-profiles]', 'Kultūrų profiliai'],
    ['settings', '.nc-settings-page', 'Nustatymai'],
  ] as const
  for (const [action, workspace, expectedText] of localizedRoutes) {
    await navigation(page, action).click()
    await expect(page.locator('[data-workspace-host]:not([hidden])').locator(workspace)).toContainText(expectedText)
  }

  await page.reload()
  await expect(page.locator('#dashboardShell')).toBeVisible()
  await expect(navigation(page, 'overview')).toContainText('Apžvalga')
  await page.locator('[data-language-option="en"]:visible').click()
  await expect(navigation(page, 'overview')).toContainText('Overview')
  await navigation(page, 'nodes').click()
  await expect(page.locator('.node-fleet-page')).toContainText('Sensor nodes')
})

test('Nodes opens registered hardware and its detail without a refresh', async ({ page }) => {
  await authenticate(page)
  await navigation(page, 'nodes').click()
  const fleet = page.locator('#nodesManagementSection .node-fleet-page')
  await expect(fleet).toBeVisible()
  await expect(fleet).toHaveCSS('display', 'grid')
  const row = page.locator('.nc-node-table tbody tr').first()
  await expect(row).toBeVisible()
  await row.locator('.nc-node-identity').click()
  await expect(page).toHaveURL(/\/nodes\/[^/]+$/)
  await expect(page.locator('.node-detail-page')).toBeVisible()
  await page.getByRole('button', { name: 'Edit node' }).click()
  await expect(page.getByRole('dialog', { name: 'Edit node' })).toBeVisible()
  await expect(page.locator('input[name="modalNodeDevEui"]')).toHaveCount(0)
})

test('Readings and Trends use API-backed measurement data', async ({ page }) => {
  await authenticate(page)
  await navigation(page, 'readings').click()
  await expect(page.locator('.nc-readings-workspace')).toBeVisible()
  await expect(page.locator('.nc-readings-row:not(.nc-readings-row-head)')).toHaveCount(1)
  await expect(page.locator('.nc-reading-section')).toContainText('CI Section A')

  await navigation(page, 'history').click()
  await expect(page.locator('.nc-trends-page')).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Select Area', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Select Area or group', exact: true })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Node charts', exact: true })).toBeEnabled()
  await expect(page.locator('.nc-trends-chart-card')).toBeVisible()
  await page.getByRole('button', { name: '7d', exact: true }).click()
  await page.reload()
  await expect(page.locator('.nc-trends-page')).toBeVisible()
  await expect(page.getByRole('button', { name: '7d', exact: true })).toHaveClass(/active/)
})

test('Trends displayed data closes outside and can hide the Section aggregate', async ({ page }) => {
  await authenticate(page)
  await navigation(page, 'history').click()
  await expect(page.locator('.nc-trends-page')).toBeVisible()

  const displayedData = page.locator('.nc-trends-node-select')
  await displayedData.locator(':scope > summary').click()
  await expect(displayedData).toHaveAttribute('open', '')
  const filters = await page.locator('.nc-trends-context').boundingBox()
  const menu = await displayedData.locator('.nc-trends-node-menu').boundingBox()
  expect(menu?.x).toBeGreaterThanOrEqual(filters!.x)
  expect(menu!.x + menu!.width).toBeLessThanOrEqual(filters!.x + filters!.width)
  await page.locator('.nc-trends-head h1').click()
  await expect(displayedData).not.toHaveAttribute('open', '')

  await displayedData.locator(':scope > summary').click()
  const firstNode = displayedData.locator('.nc-trends-node-options > label:not(.nc-trends-node-base) input[type="checkbox"]').first()
  await firstNode.check()
  const sectionAggregate = displayedData.locator('.nc-trends-node-base input[type="checkbox"]')
  await expect(sectionAggregate).toBeEnabled()
  await sectionAggregate.uncheck()
  await expect(sectionAggregate).not.toBeChecked()
  await expect(displayedData.locator(':scope > summary strong')).toContainText('Sensors · 1')
})

test('crop profile editor always exposes editable target ranges', async ({ page }) => {
  await authenticate(page)
  await navigation(page, 'crop-profiles').click()
  await page.locator('.crop-profile-switcher-option').first().click()
  await expect(page.getByRole('heading', { name: 'Operating envelope' })).toBeVisible()
  await expect(page.locator('.range-editor-list .range-editor').first()).toBeVisible()
  await expect(page.getByLabel('Minimum').first()).toBeEditable()
  await expect(page.getByLabel('Target').first()).toBeEditable()
  await expect(page.getByLabel('Maximum').first()).toBeEditable()
})

test('crop profile editor exposes every canonical metric group', async ({ page }) => {
  await authenticate(page)
  await navigation(page, 'crop-profiles').click()
  await page.locator('.crop-profile-switcher-option').first().click()

  await expect(page.locator('.crop-profile-metric-name')).toContainText([
    'Air temperature',
    'Relative humidity',
    'CO₂',
    'VPD',
    'Leaf temperature',
  ])

  await page.locator('.profile-editor-navigation').getByRole('button', { name: /Root zone/ }).click()
  await expect(page.locator('.crop-profile-metric-name')).toContainText([
    'Substrate temperature',
    'Substrate moisture',
    'Nutrient EC',
    'Nutrient pH',
    'Substrate EC',
    'Water temperature',
  ])

  await page.locator('.profile-editor-navigation').getByRole('button', { name: /Lighting/ }).click()
  await expect(page.locator('.crop-profile-metric-name')).toContainText(['Illuminance'])
})

test('new customer can register and receives confirmation', async ({ page }) => {
  await prepareRuntime(page)
  await page.goto('/register')
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  await page.getByLabel('Email address').fill(`e2e-${suffix}@example.invalid`)
  await page.getByLabel('Your name').fill('E2E Customer')
  await page.getByLabel('Organization name').fill(`E2E Organization ${suffix}`)
  await page.getByLabel('Password').fill('NeuroCrop-E2E-Password-2026')
  await page.getByRole('button', { name: 'Create account' }).click()
  await expect(page.getByRole('status')).toContainText('Account created')
})

test('desktop pages do not overflow horizontally', async ({ page }) => {
  await authenticate(page)
  for (const action of ['overview', 'sites', 'farm-plan', 'nodes', 'readings', 'history', 'alerts', 'settings']) {
    await navigation(page, action).click()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
  }
})

test('resizing a desktop browser preserves its mounted workspace instead of opening the phone notice', async ({ page }) => {
  await authenticate(page)
  const shell = await page.locator('#dashboardShell').elementHandle()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(page.locator('.nc-desktop-notice')).toHaveCount(0)
  await expect(page.locator('#dashboardShell')).toBeVisible()
  expect(await shell?.evaluate(element => element.isConnected)).toBe(true)
  await page.setViewportSize({ width: 1440, height: 1000 })
  await expect(page.locator('#dashboardShell')).toBeVisible()
  expect(await shell?.evaluate(element => element.isConnected)).toBe(true)
  await expect(page.locator('.nc-desktop-notice')).toHaveCount(0)
})
