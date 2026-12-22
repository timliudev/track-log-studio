export const DAY_MS = 86_400_000
/** How late (ms) an out-of-order sample from before midnight may arrive. */
const STRAGGLER_MS = 60_000

/**
 * Unwrap UTC times of day (ms), fed in log order, into one running axis that
 * starts on day 0. Only a drop of more than half a day is a midnight rollover,
 * so a slightly out-of-order sample stays where it is. NaN passes through.
 */
export function utcDayUnwrapper(): (timeOfDayMs: number) => number {
  let day = 0
  let prev = NaN
  return (tod) => {
    if (!Number.isFinite(tod)) return NaN
    let t = tod + day * DAY_MS
    if (t < prev - DAY_MS / 2) {
      day++
      t += DAY_MS
    } else if (t > prev + DAY_MS - STRAGGLER_MS) {
      return t - DAY_MS // late sample from the previous day
    }
    prev = t
    return t
  }
}
