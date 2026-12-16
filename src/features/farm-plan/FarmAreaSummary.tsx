import { useEffect, useState, type ReactNode } from 'react'
import { METRICS, type MetricKey } from '../greenhouse-map/model'
import { areaMapRepository, type AreaMapHistory } from '../greenhouse-map/services/areaMapRepository'
import { farmAreaTrend, type FarmAreaComparison } from './farmMonitoringData'

type Props = {
  name: string; summary: FarmAreaComparison; metric: MetricKey; refreshToken: number; lt: boolean; targetsUnavailable: boolean
  onClose: () => void; onRetry: () => void; unplacedIds: Set<string>; placeSensor?: (id: string) => ReactNode
}
export default function FarmAreaSummary({ name, summary, metric, refreshToken, lt, targetsUnavailable, onClose, onRetry, unplacedIds, placeSensor }: Props) {
  const [history, setHistory] = useState<AreaMapHistory | null>(null), [historyError, setHistoryError] = useState(false)
  useEffect(() => {
    let active = true
    areaMapRepository.loadHistory(summary.areaId).then(value => { if (active) { setHistory(value); setHistoryError(false) } }).catch(() => { if (active) setHistoryError(true) })
    return () => { active = false }
  }, [summary.areaId, refreshToken])
  const definition = METRICS[metric]
  const number = (value: number) => value.toLocaleString(lt ? 'lt-LT' : 'en-GB', { maximumFractionDigits: definition.decimals })
  const displayedRange = summary.range || summary.lastRange
  const formatRange = (first: number, last: number) => `${number(first)}${number(first) === number(last) ? '' : `–${number(last)}`} ${definition.unit}`
  const rangeText = displayedRange ? formatRange(...displayedRange) : '—'
  const outsideIds = new Set(summary.outside.map(reading => reading.id))
  const readings = [...summary.readings].sort((a, b) => Number(outsideIds.has(b.id)) - Number(outsideIds.has(a.id))
    || Number(b.fresh) - Number(a.fresh) || a.name.localeCompare(b.name, lt ? 'lt' : 'en', { numeric: true }))
  const points = history ? farmAreaTrend(history, metric).filter(point => Date.parse(point.at) >= Date.parse(history.to) - 6 * 3600_000) : []
  const values = points.flatMap(point => point.mean === null ? [] : [point.mean])
  const low = values.length ? Math.min(...values) : 0, high = values.length ? Math.max(...values) : 1
  const start = history ? Date.parse(history.to) - 6 * 3600_000 : 0, end = history ? Date.parse(history.to) : 1
  const path = points.map((point, index) => {
    if (point.mean === null) return ''
    const x = 8 + (Date.parse(point.at) - start) / Math.max(1, end - start) * 244
    const y = high === low ? 44 : 76 - (point.mean - low) / (high - low) * 64
    return `${points[index - 1]?.mean != null ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)}`
  }).join(' ')
  const status = summary.state === 'error' ? (lt ? 'Duomenų atnaujinti nepavyko' : 'Update failed') : summary.state === 'loading' ? (lt ? 'Kraunami matavimai…' : 'Loading readings…') : !summary.range && summary.lastRange ? (lt ? 'Paskutiniai matavimai · vėluoja' : 'Last readings · delayed') : !summary.range ? (lt ? 'Šio parametro matavimų nėra' : 'No readings for this metric') : (lt ? 'Visų zonoje matuojančių jutiklių diapazonas' : 'Range across all reporting sensors')
  return <aside className="nc-farm-area-summary" aria-label={`${lt ? 'Area peržiūra' : 'Area overview'}: ${name}`}>
    <header><strong>{name}</strong><button type="button" onClick={onClose} aria-label={lt ? 'Uždaryti Area peržiūrą' : 'Close Area overview'}><i className="fa-solid fa-xmark" /></button></header>
    <span className="nc-farm-summary-metric">{lt ? definition.labelLt : definition.label}</span>
    <strong className="nc-farm-summary-range" data-delayed={!summary.range}>{rangeText}</strong>
    <p className="nc-farm-summary-status" role="status">{status}{summary.latest && summary.range && ` · ${new Date(summary.latest).toLocaleTimeString(lt ? 'lt-LT' : 'en-GB', { hour: '2-digit', minute: '2-digit' })}`}</p>
    <dl><div><dt>{lt ? 'Siunčia duomenis' : 'Reporting'}</dt><dd>{summary.current} {lt ? 'iš' : 'of'} {summary.total}</dd></div><div><dt>{lt ? 'Už tikslinių ribų' : 'Outside target'}</dt><dd>{summary.assessed ? `${summary.outside.length} ${lt ? 'iš' : 'of'} ${summary.assessed}` : '—'}</dd></div></dl>
    {targetsUnavailable || (summary.current > 0 && summary.assessed < summary.current) ? <p className="nc-farm-summary-note">{targetsUnavailable ? (lt ? 'Auginimo ribų įkelti nepavyko.' : 'Crop targets could not be loaded.') : (lt ? 'Ne visi matavimai turi nustatytas ribas.' : 'Targets are not set for every reading.')}</p> : null}
    {summary.state === 'partial' && <p className="nc-farm-summary-note">{lt ? 'Intervalui naudojami tik nauji matavimai.' : 'Only current readings contribute to the range.'}</p>}
    {summary.state === 'error' && <button className="nc-farm-summary-retry" type="button" onClick={onRetry}>{lt ? 'Bandyti dar kartą' : 'Retry'}</button>}
    <section className="nc-farm-summary-sensors" aria-label={lt ? 'Jutikliai' : 'Sensors'}>
      <h3>{lt ? 'Jutikliai' : 'Sensors'}</h3>
      {readings.length ? <ul>{readings.map(reading => <li key={reading.id} data-outside={outsideIds.has(reading.id)} data-delayed={!reading.fresh}>
        <div className="nc-farm-sensor-line"><span>{reading.name}</span><strong>{reading.value === null ? '—' : `${number(reading.value)} ${definition.unit}`}</strong></div>
        {(unplacedIds.has(reading.id) || !reading.fresh || outsideIds.has(reading.id)) && <div className="nc-farm-sensor-note">
          <span>{[unplacedIds.has(reading.id) ? (lt ? 'Nepažymėtas plane' : 'Not placed on map') : '',
            !reading.fresh ? (reading.value === null ? (lt ? 'Nėra rodmens' : 'No reading') : (lt ? 'Paskutinis rodmuo' : 'Last reading')) : outsideIds.has(reading.id) ? (lt ? 'Už ribų' : 'Outside target') : ''].filter(Boolean).join(' · ')}</span>
          {unplacedIds.has(reading.id) && placeSensor?.(reading.id)}
        </div>}
      </li>)}</ul> : <p>{summary.state === 'loading' ? (lt ? 'Kraunama…' : 'Loading…') : summary.state === 'error' ? (lt ? 'Jutiklių duomenys nepasiekiami.' : 'Sensor data unavailable.') : (lt ? 'Priskirtų jutiklių nėra.' : 'No sensors assigned.')}</p>}
    </section>
    <section className="nc-farm-summary-trend" aria-label={lt ? 'Paskutinių 6 valandų vidurkis' : 'Average over the last 6 hours'}>
      <header><h3>{lt ? 'Paskutinės 6 val.' : 'Last 6 hours'}</h3></header>
      <small>{lt ? 'Patalpos vidurkis' : 'Area average'}</small>
      {historyError ? <p>{lt ? 'Istorijos įkelti nepavyko.' : 'History could not be loaded.'}</p> : !history ? <p>{lt ? 'Kraunama istorija…' : 'Loading history…'}</p> : values.length ? <><svg viewBox="0 0 260 88" role="img" aria-label={`${lt ? definition.labelLt : definition.label}: ${formatRange(low, high)}`}><path d={path} />{points.filter(point => point.mean !== null).map(point => <circle key={point.at} cx={8 + (Date.parse(point.at) - start) / Math.max(1, end - start) * 244} cy={high === low ? 44 : 76 - (point.mean! - low) / (high - low) * 64} r={1.8} />)}</svg><div><span>−6 {lt ? 'val.' : 'h'}</span><span>{lt ? 'Dabar' : 'Now'}</span></div><p>{lt ? 'Vidurkio diapazonas' : 'Average range'} <strong>{formatRange(low, high)}</strong></p></> : <p>{lt ? 'Šio parametro istorinių matavimų nėra.' : 'No historical readings for this metric.'}</p>}
    </section>
  </aside>
}
