import { Component, Suspense, useDeferredValue, useEffect, useLayoutEffect, useRef, type ComponentType, type ErrorInfo, type ReactNode } from 'react'
import { Navigate, useLocation } from 'react-router'
import { WorkspaceRole } from '../state/workspaceRole'
import DashboardShell, { type DashboardUser } from '../components/DashboardShell'
import { getInterfaceLanguage, useInterfaceLanguage } from '../i18n'
import { invalidateRequestCache } from '../services/api/client'
import { neurocropApi, prefetchWorkspaceData, prefetchWorkspaceRouteData } from '../services/api/neurocropApi'
import { useDashboardState } from '../state/dashboardStore'
import { completeRoutePerformance, measurePerformance } from '../services/performanceDiagnostics'

type WorkspaceModule = { default: ComponentType }
const workspaceReloadKey = 'neurocrop-stale-workspace-reload'

function workspaceReloadMarker() {
  try { return sessionStorage.getItem(workspaceReloadKey) } catch { return null }
}

function setWorkspaceReloadMarker(value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(workspaceReloadKey)
    else sessionStorage.setItem(workspaceReloadKey, value)
  } catch {
    // Import recovery must still work when browser storage is unavailable.
  }
}

function recoverWorkspaceImport<T extends WorkspaceModule>(name: string, loader: () => Promise<T>) {
  let modulePromise: Promise<T> | null = null
  return () => {
    if (!modulePromise) {
      modulePromise = (async () => {
        try {
          const module = await measurePerformance('module', name, loader)
          if (workspaceReloadMarker() === name) setWorkspaceReloadMarker(null)
          return module
        } catch (error) {
          modulePromise = null
          const message = error instanceof Error ? error.message : String(error)
          const staleDeploymentChunk = /dynamically imported module|failed to fetch|importing a module script|chunkloaderror/i.test(message)
          if (staleDeploymentChunk && workspaceReloadMarker() !== name) {
            setWorkspaceReloadMarker(name)
            window.location.reload()
            return new Promise<T>(() => undefined)
          }
          throw error
        }
      })()
    }
    return modulePromise
  }
}

function createPreloadableWorkspace(loader: () => Promise<WorkspaceModule>) {
  let loadedModule: WorkspaceModule | null = null
  let pendingModule: Promise<WorkspaceModule> | null = null

  const preload = () => {
    if (loadedModule) return Promise.resolve(loadedModule)
    if (!pendingModule) {
      pendingModule = loader().then((module) => {
        loadedModule = module
        return module
      }).catch((error) => {
        pendingModule = null
        throw error
      })
    }
    return pendingModule
  }

  const PreloadedWorkspace = () => {
    if (!loadedModule) throw preload()
    const Workspace = loadedModule.default
    return <Workspace />
  }

  return { Component: PreloadedWorkspace, preload }
}

const diagnosticsWorkspace = createPreloadableWorkspace(recoverWorkspaceImport('diagnostics', () => import('../features/diagnostics/DiagnosticsWorkspace')))
const DiagnosticsWorkspace = diagnosticsWorkspace.Component

const loadAreasWorkspace = recoverWorkspaceImport('areas', () => import('../features/areas/AreasWorkspace'))
const loadReadingsWorkspace = recoverWorkspaceImport('readings', () => import('../features/readings/ReadingsWorkspace'))
const loadSectionsWorkspace = recoverWorkspaceImport('sections', () => import('../features/farm-plan/GrowingGroupRedirect'))
const loadSettingsWorkspace = recoverWorkspaceImport('settings', () => import('../features/settings/SettingsWorkspace'))
const loadOrganizationWorkspace = recoverWorkspaceImport('organization', () => import('../features/settings/OrganizationWorkspace'))
const loadAdminWorkspace = recoverWorkspaceImport('admin', () => import('../features/settings/AdminWorkspace'))
const loadAdminIntegrationsWorkspace = recoverWorkspaceImport('admin-integrations', () => import('../features/settings/AdminIntegrationsWorkspace'))
const loadOverviewWorkspace = recoverWorkspaceImport('overview', () => import('../features/overview/OverviewWorkspace'))
const loadSimulatorWorkspace = recoverWorkspaceImport('simulator', () => import('../features/simulator/SimulatorWorkspace'))
const loadActionsWorkspace = recoverWorkspaceImport('actions', () => import('../features/actions/ActionsWorkspace'))
const loadAlertsWorkspace = recoverWorkspaceImport('alerts', () => import('../features/alerts/AlertsWorkspace'))
const loadTrendsWorkspace = recoverWorkspaceImport('trends', () => import('../features/trends/TrendsWorkspace'))
const loadFarmPlanWorkspace = recoverWorkspaceImport('farm-plan', () => import('../features/farm-plan/FarmPlanWorkspace'))
const farmPlanWorkspace = createPreloadableWorkspace(loadFarmPlanWorkspace)
const FarmPlanWorkspace = farmPlanWorkspace.Component
const loadClimate3DWorkspace = recoverWorkspaceImport('climate-3d', () => import('../features/living-greenhouse/LivingGreenhouse'))
const loadNodesWorkspace = recoverWorkspaceImport('nodes', () => import('../features/nodes/NodesWorkspace'))
const loadCropProfilesWorkspace = recoverWorkspaceImport('crop-profiles', () => import('../features/settings/CropProfilesWorkspace'))

const areasWorkspace = createPreloadableWorkspace(loadAreasWorkspace)
const readingsWorkspace = createPreloadableWorkspace(loadReadingsWorkspace)
const sectionsWorkspace = createPreloadableWorkspace(loadSectionsWorkspace)
const settingsWorkspace = createPreloadableWorkspace(loadSettingsWorkspace)
const organizationWorkspace = createPreloadableWorkspace(loadOrganizationWorkspace)
const adminWorkspace = createPreloadableWorkspace(loadAdminWorkspace)
const adminIntegrationsWorkspace = createPreloadableWorkspace(loadAdminIntegrationsWorkspace)
const overviewWorkspace = createPreloadableWorkspace(loadOverviewWorkspace)
const simulatorWorkspace = createPreloadableWorkspace(loadSimulatorWorkspace)
const actionsWorkspace = createPreloadableWorkspace(loadActionsWorkspace)
const alertsWorkspace = createPreloadableWorkspace(loadAlertsWorkspace)
const trendsWorkspace = createPreloadableWorkspace(loadTrendsWorkspace)
const climate3DWorkspace = createPreloadableWorkspace(loadClimate3DWorkspace)
const nodesWorkspace = createPreloadableWorkspace(loadNodesWorkspace)
const cropProfilesWorkspace = createPreloadableWorkspace(loadCropProfilesWorkspace)

const AreasWorkspace = areasWorkspace.Component
const ReadingsWorkspace = readingsWorkspace.Component
const SectionsWorkspace = sectionsWorkspace.Component
const SettingsWorkspace = settingsWorkspace.Component
const OrganizationWorkspace = organizationWorkspace.Component
const AdminWorkspace = adminWorkspace.Component
const AdminIntegrationsWorkspace = adminIntegrationsWorkspace.Component
const OverviewWorkspace = overviewWorkspace.Component
const SimulatorWorkspace = simulatorWorkspace.Component
const ActionsWorkspace = actionsWorkspace.Component
const AlertsWorkspace = alertsWorkspace.Component
const TrendsWorkspace = trendsWorkspace.Component
const Climate3DWorkspace = climate3DWorkspace.Component
const NodesWorkspace = nodesWorkspace.Component
const CropProfilesWorkspace = cropProfilesWorkspace.Component

const workspaceModuleLoadersByRoute: Record<string, () => Promise<WorkspaceModule>> = {
  '/': overviewWorkspace.preload,
  '/diagnostics': diagnosticsWorkspace.preload,
  '/areas': areasWorkspace.preload,
  '/farm-plan': farmPlanWorkspace.preload,
  '/sections': sectionsWorkspace.preload,
  '/nodes': nodesWorkspace.preload,
  '/readings': readingsWorkspace.preload,
  '/greenhouse-live': climate3DWorkspace.preload,
  '/history': trendsWorkspace.preload,
  '/alerts': alertsWorkspace.preload,
  '/actions': actionsWorkspace.preload,
  '/crop-profiles': cropProfilesWorkspace.preload,
  '/simulator': simulatorWorkspace.preload,
  '/settings': settingsWorkspace.preload,
  '/organization': organizationWorkspace.preload,
  '/admin': adminWorkspace.preload,
  '/admin/integrations': adminIntegrationsWorkspace.preload,
}

async function preloadWorkspaceRoute(route: string) {
  const normalizedRoute = route.startsWith('/nodes/') ? '/nodes' : route
  await Promise.allSettled([
    workspaceModuleLoadersByRoute[normalizedRoute]?.() ?? Promise.resolve(),
    prefetchWorkspaceRouteData(normalizedRoute),
  ])
}

// Keep the common operational path warm. Less frequently used workspaces stay
// lazy and load only when the user opens them.
const coreWorkspaceModuleLoaders = [
  overviewWorkspace.preload,
  areasWorkspace.preload,
  sectionsWorkspace.preload,
  nodesWorkspace.preload,
  readingsWorkspace.preload,
  trendsWorkspace.preload,
  alertsWorkspace.preload,
]

function warmWorkspaceModules(loaders: Array<() => Promise<WorkspaceModule>>) {
  let cancelled = false
  let idleHandle: number | null = null
  let timerHandle: number | null = null
  let finishPendingWait: (() => void) | null = null

  const waitForIdle = () => new Promise<void>((resolve) => {
    finishPendingWait = () => {
      finishPendingWait = null
      resolve()
    }
    if ('requestIdleCallback' in window) {
      idleHandle = window.requestIdleCallback(() => {
        idleHandle = null
        finishPendingWait?.()
      }, { timeout: 1_500 })
      return
    }
    timerHandle = globalThis.setTimeout(() => {
      timerHandle = null
      finishPendingWait?.()
    }, 50)
  })

  void (async () => {
    for (const load of loaders) {
      if (cancelled) return
      await waitForIdle()
      if (cancelled) return
      try {
        await load()
      } catch {
        // The active route has its own error boundary. Background warming must
        // never interrupt the workspace or prevent the remaining routes loading.
      }
    }
  })()

  return () => {
    cancelled = true
    if (idleHandle !== null) window.cancelIdleCallback(idleHandle)
    if (timerHandle !== null) globalThis.clearTimeout(timerHandle)
    finishPendingWait?.()
  }
}

const supportedRoutes = new Set([
  '/', '/areas', '/sections', '/nodes', '/readings', '/alerts', '/actions',
  '/history', '/settings', '/organization', '/crop-profiles', '/admin',
  '/admin/integrations', '/simulator', '/diagnostics', '/greenhouse-live', '/farm-plan',
])

const workspaceHostIds: Partial<Record<string, string>> = {
  '/nodes': 'nodesManagementSection',
}

function isSupportedRoute(pathname: string) {
  const route = String(pathname || '/').split(/[?#]/, 1)[0] || '/'
  return supportedRoutes.has(route) || /^\/nodes\/[^/]+$/.test(route)
}

class WorkspaceErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: Error, details: ErrorInfo) {
    console.error('[workspace] render failed', error, details.componentStack)
  }

  render() {
    if (!this.state.failed) return this.props.children
    const lithuanian = getInterfaceLanguage() === 'lt'
    return <div className="workspace-load-error" role="alert">
      <i className="fa-solid fa-triangle-exclamation" />
      <strong>{lithuanian ? 'Nepavyko atidaryti puslapio' : 'This page could not be opened'}</strong>
      <span>{lithuanian ? 'Atnaujinkite puslapį, kad būtų įkelta naujausia NeuroCrop versija.' : 'Refresh once to load the latest NeuroCrop version.'}</span>
      <button type="button" onClick={() => window.location.reload()}><i className="fa-solid fa-rotate" />{lithuanian ? 'Atnaujinti' : 'Refresh'}</button>
    </div>
  }
}

function Workspaces({ pathname, includeAdmin, routePending }: { pathname: string; includeAdmin: boolean; routePending: boolean }) {
  const { language } = useInterfaceLanguage()
  const activeRoute = pathname.startsWith('/nodes/') ? '/nodes' : pathname
  const workspaces = [
    { route: '/', content: <OverviewWorkspace /> },
    { route: '/diagnostics', content: <DiagnosticsWorkspace /> },
    { route: '/areas', content: <AreasWorkspace /> },
    { route: '/farm-plan', content: <FarmPlanWorkspace /> },
    { route: '/sections', content: <SectionsWorkspace /> },
    { route: '/nodes', content: <NodesWorkspace /> },
    { route: '/readings', content: <ReadingsWorkspace /> },
    { route: '/greenhouse-live', content: <Climate3DWorkspace /> },
    { route: '/history', content: <TrendsWorkspace /> },
    { route: '/alerts', content: <AlertsWorkspace /> },
    { route: '/actions', content: <ActionsWorkspace /> },
    { route: '/crop-profiles', content: <CropProfilesWorkspace /> },
    { route: '/simulator', content: <SimulatorWorkspace /> },
    { route: '/settings', content: <SettingsWorkspace /> },
    { route: '/organization', content: <OrganizationWorkspace /> },
    ...(includeAdmin ? [
      { route: '/admin', content: <AdminWorkspace /> },
      { route: '/admin/integrations', content: <AdminIntegrationsWorkspace /> },
    ] : []),
  ]
  const workspace = workspaces.find((candidate) => candidate.route === activeRoute) || workspaces[0]

  useEffect(() => {
    let paintedFrame = 0
    const committedFrame = requestAnimationFrame(() => {
      paintedFrame = requestAnimationFrame(() => completeRoutePerformance(workspace.route))
    })
    return () => {
      cancelAnimationFrame(committedFrame)
      if (paintedFrame) cancelAnimationFrame(paintedFrame)
    }
  }, [workspace.route])

  // Modules and shared API data are preloaded after sign-in, but only the
  // visible workspace is rendered. Mounting every chart, map, observer and
  // refresh timer at once can monopolize the browser's main thread.
  return <div
    id={workspaceHostIds[workspace.route]}
    data-workspace-host
    data-workspace-route={workspace.route}
    data-route-pending={routePending || undefined}
    data-interface-language={language}
    aria-busy={routePending || undefined}
  >
    <WorkspaceErrorBoundary key={workspace.route}>
      <Suspense fallback={<div className="workspace-route-loading" data-workspace-suspense role="status" aria-live="polite" aria-busy="true"><span /><strong>{language === 'lt' ? 'Kraunamas puslapis…' : 'Loading page…'}</strong></div>}>
        {workspace.content}
      </Suspense>
    </WorkspaceErrorBoundary>
  </div>
}

type DashboardPageProps = {
  user: DashboardUser
  onSignedOut: () => void
}

export default function DashboardPage({ user, onSignedOut }: DashboardPageProps) {
  const location = useLocation()
  const deferredPathname = useDeferredValue(location.pathname)
  const dashboardState = useDashboardState()
  const unauthorizedVersionAtMount = useRef(dashboardState.unauthorizedVersion)

  useLayoutEffect(() => {
    document.body.dataset.primaryPage = deferredPathname === '/'
      ? 'overview'
      : deferredPathname.slice(1).split('/')[0]
  }, [deferredPathname])

  useEffect(() => {
    // Warm route modules one at a time while the browser is idle. Parsing every
    // large workspace chunk in parallel can briefly monopolize the main thread.
    const stopModuleWarming = warmWorkspaceModules(coreWorkspaceModuleLoaders)
    void prefetchWorkspaceData()
    return () => {
      stopModuleWarming()
      delete document.body.dataset.primaryPage
    }
  }, [])

  useEffect(() => {
    let stopped = false
    const updatePresence = () => {
      if (stopped || document.visibilityState !== 'visible') return
      void neurocropApi.updatePresence().catch(() => {
        // Presence is informative and must not interrupt the active workspace.
      })
    }
    const handleVisibility = () => updatePresence()
    updatePresence()
    const interval = window.setInterval(updatePresence, 60_000)
    window.addEventListener('focus', updatePresence)
    document.addEventListener('visibilitychange', handleVisibility)
    return () => {
      stopped = true
      window.clearInterval(interval)
      window.removeEventListener('focus', updatePresence)
      document.removeEventListener('visibilitychange', handleVisibility)
    }
  }, [])

  useEffect(() => {
    if (dashboardState.unauthorizedVersion > unauthorizedVersionAtMount.current) queueMicrotask(onSignedOut)
  }, [dashboardState.unauthorizedVersion, onSignedOut])

  if (!isSupportedRoute(location.pathname)) return <Navigate to="/" replace />

  return (
    <DashboardShell user={user} onPrefetchRoute={preloadWorkspaceRoute} onSignOut={async () => {
      try { await neurocropApi.logout() } finally {
        invalidateRequestCache()
        onSignedOut()
      }
    }}>
      <WorkspaceRole.Provider value={user.role || ''}>
        <Workspaces
          pathname={deferredPathname}
          includeAdmin={user.isPlatformAdmin === true}
          routePending={deferredPathname !== location.pathname}
        />
      </WorkspaceRole.Provider>
    </DashboardShell>
  )
}
