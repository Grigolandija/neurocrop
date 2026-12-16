import { useEffect, useState } from 'react'
import { useInterfaceLanguage } from '../i18n'
import { neurocropApi } from '../services/api/neurocropApi'
import { activateWorkspace } from '../state/workspaceSwitch'
import type { DashboardUser } from './DashboardShell'

type Membership = { id: string; name: string; role: string }

export default function WorkspaceSwitcher({ user }: { user: DashboardUser }) {
  const { language } = useInterfaceLanguage()
  const lt = language === 'lt'
  const [memberships, setMemberships] = useState<Membership[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    void neurocropApi.getOrganizations()
      .then(result => { if (active) setMemberships((result as { organizations?: Membership[] }).organizations || []) })
      .catch(() => { if (active) setError('load') })
    return () => { active = false }
  }, [])

  async function change(organizationId: string) {
    setBusy(true)
    setError('')
    try { await activateWorkspace(organizationId, neurocropApi.switchOrganization) }
    catch { setError('switch') }
    finally { setBusy(false) }
  }

  const name = memberships.find(item => item.id === user.organizationId)?.name || user.organizationName
  if (!name) return null
  return <div className="header-workspace">
    <i className="fa-solid fa-building" aria-hidden="true" />
    {user.id && memberships.length > 1
      ? <select aria-label={lt ? 'Aktyvus ūkis' : 'Active farm'} title={name} value={user.organizationId} disabled={busy} onChange={event => void change(event.target.value)}>
        {memberships.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      : <span title={name}>{name}</span>}
    {error && <span className="header-workspace-error" role="alert">{error === 'load'
      ? (lt ? 'Ūkių sąrašo įkelti nepavyko.' : 'Could not load farms.')
      : (lt ? 'Ūkio perjungti nepavyko.' : 'Could not switch farms.')}</span>}
  </div>
}
