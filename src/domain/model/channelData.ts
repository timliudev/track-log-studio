import { ALIASES } from '@/domain/parsing/canonical'

/** Decimal-degree position columns: the GPS_Lat / GPS_Lon alias groups. */
const POSITION_NAMES: ReadonlySet<string> = new Set([...ALIASES.GPS_Lat, ...ALIASES.GPS_Lon])

export function isPositionName(name: string): boolean {
  return POSITION_NAMES.has(name)
}

/**
 * Float64 storage behind the `Float32Array` channel type, for values Float32
 * cannot hold closely enough (decimal degrees round to ~0.8 m steps at 121° E).
 * Channel consumers only use what both typed arrays share (index, length,
 * subarray, copy, buffer transfer), so the declared type stays Float32Array.
 * Copying into a `new Float32Array` rounds again.
 */
export function float64Data(length: number): Float32Array {
  return new Float64Array(length) as unknown as Float32Array
}

/** Storage for a new channel: Float64 for positions, Float32 otherwise. */
export function newChannelData(name: string, length: number): Float32Array {
  return isPositionName(name) ? float64Data(length) : new Float32Array(length)
}
