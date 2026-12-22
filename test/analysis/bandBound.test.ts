import { describe, expect, it } from 'vitest'
import { roundBandBound } from '@/domain/analysis/format'

describe('roundBandBound — validity-band inputs', () => {
  it('trims float noise to 3 decimals', () => {
    expect(roundBandBound(41.04392689724644, 'min')).toBe(41.043)
    expect(roundBandBound(61.56589034586966, 'max')).toBe(61.566)
  })

  it('always widens, so the shown bound still includes a lap sitting on it', () => {
    for (const v of [41.0439999, 0.5969604, 50.0000004, 0.7481236]) {
      expect(roundBandBound(v, 'min')!).toBeLessThanOrEqual(v)
      expect(roundBandBound(v, 'max')!).toBeGreaterThanOrEqual(v)
    }
  })

  it('leaves a value already at 3 decimals alone despite binary float error', () => {
    for (const v of [0.57, 1.001, 41.5, 40.8]) {
      expect(roundBandBound(v, 'min')).toBe(v)
      expect(roundBandBound(v, 'max')).toBe(v)
    }
    expect(roundBandBound(570.0000000000001 / 1000, 'max')).toBe(0.57)
  })

  it('passes an open side through', () => {
    expect(roundBandBound(null, 'min')).toBeNull()
    expect(roundBandBound(undefined, 'max')).toBeNull()
  })
})
