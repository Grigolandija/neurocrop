type WorkspaceIdentity = { id?: string; organizationId?: string }
type SwitchState = { organizationId: string; startedAt: number; pending: boolean }

const storagePrefix = 'neurocrop.workspace-switch:'
const pendingLifetime = 30_000
let active: { userId: string; organizationId: string; verifiedAt: number } | undefined
let localSwitch: { userId: string; state: SwitchState } | undefined

function readSwitch(userId: string): SwitchState | undefined {
  try {
    const stored = JSON.parse(localStorage.getItem(storagePrefix + userId) || 'null') as SwitchState | null
    return stored && typeof stored.organizationId === 'string' && Number.isFinite(stored.startedAt)
      ? stored : undefined
  } catch {
    return undefined
  }
}

function writeSwitch(userId: string, value: SwitchState) {
  localSwitch = { userId, state: value }
  try { localStorage.setItem(storagePrefix + userId, JSON.stringify(value)) } catch { /* Local tab is still protected. */ }
}

export function setVerifiedWorkspace(user?: WorkspaceIdentity, verifiedAt = Date.now()) {
  active = user?.id && user.organizationId ? { userId: user.id, organizationId: user.organizationId, verifiedAt } : undefined
  localSwitch = undefined
}

export function workspaceSwitchStatus() {
  if (!active) return 'ready'
  const stored = readSwitch(active.userId)
  const local = localSwitch?.userId === active.userId ? localSwitch.state : undefined
  const recent = local && (!stored || local.startedAt > stored.startedAt) ? local : stored
  if (!recent) return 'ready'
  if (recent.pending) return Date.now() - recent.startedAt < pendingLifetime ? 'switching' : 'ready'
  return recent.startedAt >= active.verifiedAt && recent.organizationId !== active.organizationId ? 'changed' : 'ready'
}

export function watchWorkspaceSwitch() {
  const refresh = () => {
    if (workspaceSwitchStatus() === 'changed') window.location.replace('/')
  }
  const onStorage = (event: StorageEvent) => {
    if (active && event.key === storagePrefix + active.userId) refresh()
  }
  window.addEventListener('storage', onStorage)
  window.addEventListener('pageshow', refresh)
  window.addEventListener('focus', refresh)
  refresh()
  return () => {
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('pageshow', refresh)
    window.removeEventListener('focus', refresh)
  }
}

export function notifyWorkspaceActivated(user?: WorkspaceIdentity) {
  if (user?.id && user.organizationId) {
    writeSwitch(user.id, { organizationId: user.organizationId, startedAt: Date.now(), pending: false })
  }
}

export async function activateWorkspace(organizationId: string, switchOnServer: (id: string) => Promise<unknown>) {
  const current = active
  if (!current || current.organizationId === organizationId) return
  const perform = async () => {
    if (active !== current || workspaceSwitchStatus() !== 'ready') throw new Error('The active farm is changing.')
    const pending = { organizationId, startedAt: Date.now(), pending: true }
    writeSwitch(current.userId, pending)
    try {
      await switchOnServer(organizationId)
    } catch (reason) {
      writeSwitch(current.userId, { ...pending, organizationId: current.organizationId, pending: false })
      throw reason
    }
    notifyWorkspaceActivated({ id: current.userId, organizationId })
    window.location.replace('/')
  }
  if (!navigator.locks) return perform()
  await navigator.locks.request(storagePrefix + current.userId, { ifAvailable: true }, lock => {
    if (!lock) throw new Error('The active farm is changing.')
    return perform()
  })
}
