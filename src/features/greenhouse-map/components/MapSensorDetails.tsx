import { METRICS, type MetricKey, type SensorNodeMetadata } from '../model'

export type MapSensorPoint = Pick<SensorNodeMetadata, 'status' | 'batteryPercent' | 'rssi' | 'snr'> & {
  id: string
  name: string
  xM: number
  yM: number
  value: number | null
  measuredAt?: string
  soilEcByDepth: Array<{ depthCm: number; value: number }>
}

export type SensorDisplay = {
  metric: MetricKey
  soilEcDepthCm?: number
  freshnessReferenceMs: number
  language: 'en' | 'lt'
}

export function MapSensorDetails({ sensor: activeSensor, metric, soilEcDepthCm, freshnessReferenceMs, language }: SensorDisplay & { sensor: MapSensorPoint }) {
  const measured = Date.parse(activeSensor.measuredAt ?? '')
  const activeSensorFreshnessMinutes = Number.isFinite(measured) ? Math.max(0, Math.round((freshnessReferenceMs - measured) / 60000)) : null
  const tr = (en: string, lt: string) => language === 'lt' ? lt : en
  return <>
      <strong>{activeSensor.name}</strong>
      <span>{language === 'lt' ? METRICS[metric].labelLt : METRICS[metric].label}{metric === 'soil-ec' && soilEcDepthCm !== undefined ? ` · ${soilEcDepthCm} cm` : ''}</span>
      <b>{activeSensor.value == null ? tr('No measurement', 'Nėra matavimo') : `${Number(activeSensor.value.toFixed(METRICS[metric].decimals))} ${METRICS[metric].unit}`}</b>
      <dl>
        <div><dt>{tr('Measured', 'Išmatuota')}</dt><dd>{activeSensor.measuredAt ? new Date(activeSensor.measuredAt).toLocaleString(language) : '—'}</dd></div>
        <div><dt>{tr('Freshness', 'Šviežumas')}</dt><dd>{activeSensorFreshnessMinutes == null ? '—' : `${activeSensorFreshnessMinutes} min`} · {activeSensor.status}</dd></div>
        <div><dt>{tr('Battery', 'Baterija')}</dt><dd>{activeSensor.batteryPercent == null ? '—' : `${activeSensor.batteryPercent}%`}</dd></div>
        <div><dt>RSSI / SNR</dt><dd>{activeSensor.rssi == null ? '—' : `${activeSensor.rssi} dBm`} / {activeSensor.snr == null ? '—' : `${activeSensor.snr} dB`}</dd></div>
        {metric === 'soil-ec' ? activeSensor.soilEcByDepth.map((reading) => <div key={reading.depthCm}><dt>{reading.depthCm} cm{soilEcDepthCm === reading.depthCm ? ` · ${tr('selected', 'pasirinkta')}` : ''}</dt><dd>{reading.value.toFixed(METRICS['soil-ec'].decimals)} {METRICS['soil-ec'].unit}</dd></div>) : null}
      </dl>
  </>
}
