import { Link } from 'react-router'
import { translateInterfaceText as tx } from '../../i18n'
import '../../styles/node-data-links.css'

export function NodeDataLinks({ devEui, name }: { devEui: string; name: string }) {
  const search = new URLSearchParams({ node: devEui.toLowerCase() }).toString()
  return <div className="nc-node-data-links">
    {[
      { path: '/readings', label: tx('Readings'), icon: 'fa-wave-square' },
      { path: '/history', label: tx('Trends'), icon: 'fa-chart-line' },
    ].map(({ path, label, icon }) =>
      <Link key={path} to={path + '?' + search} aria-label={label + ' · ' + name}>
        <i className={'fa-solid ' + icon} aria-hidden="true" />{label}
      </Link>,
    )}
  </div>
}
