import { afterEach, expect, it, vi } from 'vitest'
import { displayReading, readingUnit } from './readingUnits'

afterEach(() => vi.unstubAllGlobals())

it('converts Celsius and temperature differences separately', () => {
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ preferences: { temperatureUnit: 'F' } }) })
  expect(readingUnit('°C')).toBe('°F')
  expect(displayReading(20, readingUnit('°C'))).toBe(68)
  expect(displayReading(5, readingUnit('°C'), true)).toBe(9)
  expect(displayReading(55, readingUnit('%'))).toBe(55)
})

it('keeps Celsius when display preferences cannot be read', () => {
  vi.stubGlobal('localStorage', { getItem: () => { throw new Error('Storage unavailable') } })
  expect(readingUnit('°C')).toBe('°C')
  expect(displayReading(20, readingUnit('°C'))).toBe(20)
})
