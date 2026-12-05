export const settingsStorageKey = 'neurocrop-dashboard-settings-v1'

export function readingUnit(unit: string) {
  if (unit !== '°C') return unit
  try {
    const preferences = JSON.parse(localStorage.getItem(settingsStorageKey) || '{}')?.preferences
    return preferences?.temperatureUnit === 'F' ? '°F' : unit
  } catch {
    return unit
  }
}

export function displayReading(value: number, unit: string, difference = false) {
  return unit === '°F' ? value * 1.8 + (difference ? 0 : 32) : value
}
