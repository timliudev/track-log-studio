import type { LogSession } from '@/domain/model/LogSession'
import { createdDateToStartMs, sessionDurationMs } from '@/domain/model/sessionStart'

/** Where the session's absolute start instant was derived from. */
export type StartSource = 'gpsUtc' | 'created'

/** The absolute UTC instant corresponding to the session's elapsed=0 sample. */
export interface StartAnchor {
  /** Milliseconds since the Unix epoch (UTC) at the first (elapsed=0) sample. */
  startUtcMs: number
  source: StartSource
}

const DAY_MS = 86_400_000

/** A genuine 00:00:00.000 is followed by a clock that runs on from it within
 *  this long; an all-zero run that does not is the pre-fix placeholder. */
const MAX_MIDNIGHT_HOLD_MS = 2000

/**
 * The first row whose GPS UTC is a real clock reading, or -1. Loggers write an
 * all-zero clock until the first fix (the VBO exporter treats an all-zero clock
 * the same way), so leading zeros are skipped unless the clock visibly runs on
 * from them, i.e. the recording genuinely started at midnight.
 *
 * @param clockAt   UTC time-of-day (ms) of a row, NaN when incomplete
 * @param elapsedMs elapsed recording time (ms) between two rows
 */
function firstClockRow(
  rows: number,
  clockAt: (i: number) => number,
  elapsedMs: (from: number, to: number) => number,
): number {
  let first = 0
  while (first < rows && !Number.isFinite(clockAt(first))) first++
  if (first === rows) return -1
  if (clockAt(first) !== 0) return first

  let next = first + 1
  while (next < rows && !(clockAt(next) > 0)) next++
  if (next === rows) return -1
  const gap = elapsedMs(first, next)
  return gap <= MAX_MIDNIGHT_HOLD_MS && clockAt(next) <= gap + 1000 ? first : next
}

/**
 * Resolve the wall-clock offset used by the full-session chart's optional
 * clock axis. The caller supplies the browser's local offset so this remains
 * deterministic domain logic: `auto` means the application's local-time
 * policy, while a numeric preference is an explicit user override.
 */
export function resolveClockTimezoneOffset(
  preference: 'auto' | number,
  browserOffsetMinutesEast: number,
): number {
  if (typeof preference === 'number' && Number.isFinite(preference)) return preference
  return Number.isFinite(browserOffsetMinutesEast) ? browserOffsetMinutesEast : 0
}

/**
 * Derive the absolute UTC instant that corresponds to the session's first sample
 * (elapsed time = 0), so a time axis of elapsed seconds can be relabelled with the
 * real wall-clock time.
 *
 * Preference order:
 *  1. GPS UTC fix — when GPS_UTC_hh and a created date are both present, the first
 *     finite UTC fix (leading all-zero placeholders skipped) gives a time of
 *     day; its UTC date is whichever puts the instant nearest to the header's
 *     created date (which is a local date, so may be a day off the UTC one).
 *     The fix is then back-dated by its own elapsed offset so the anchor lines
 *     up with elapsed=0.
 *  2. Created date — retain the instant represented by the parsed local Date.
 *     The chart's local/override timezone setting chooses how that instant is
 *     displayed; do not reinterpret the wall-clock parts as UTC.
 *
 * Pure: no Date.now() and no timezone reads.
 * @param session the immutable parsed log
 * @returns the start anchor, or null when neither source is available
 */
export function sessionStartAnchor(session: LogSession): StartAnchor | null {
  const created = session.meta.createdDate

  if (session.has('GPS_UTC_hh') && created) {
    const hhArr = session.get('GPS_UTC_hh')?.data
    const mmArr = session.get('GPS_UTC_mm')?.data
    const ssArr = session.get('GPS_UTC_ss')?.data
    const msArr = session.get('GPS_UTC_ms')?.data
    const time = session.timeChannel?.data

    if (hhArr) {
      // Require minutes/seconds to be present to treat a row as a clock reading.
      const clockAt = (i: number): number => {
        const ms = msArr ? msArr[i] : 0
        return (
          ((hhArr[i] * 60 + (mmArr ? mmArr[i] : NaN)) * 60 + (ssArr ? ssArr[i] : NaN)) * 1000 +
          (Number.isFinite(ms) ? ms : 0)
        )
      }
      const stepMs = session.sampleIntervalMs ?? 100
      const i = firstClockRow(hhArr.length, clockAt, (from, to) =>
        time ? time[to] - time[from] : (to - from) * stepMs,
      )
      if (i >= 0) {
        // The time channel is elapsed-from-start; the fix is at sample i.
        const elapsedMs = time ? time[i] - time[0] : 0
        const expectedFixMs =
          createdDateToStartMs(created, session.meta.createdDateIsEnd === true, sessionDurationMs(session)) +
          elapsedMs
        const day = Math.round((expectedFixMs - clockAt(i)) / DAY_MS)
        const fixUtcMs = day * DAY_MS + clockAt(i)
        // Subtract the elapsed offset to anchor the instant at elapsed=0.
        return { startUtcMs: fixUtcMs - elapsedMs, source: 'gpsUtc' }
      }
    }
    // No finite fix — fall through to the created-date anchor below.
  }

  if (created) {
    // B139: a .loga createdDate is the readback (end of ride) — back-date.
    const startUtcMs = createdDateToStartMs(
      created,
      session.meta.createdDateIsEnd === true,
      sessionDurationMs(session),
    )
    return { startUtcMs, source: 'created' }
  }

  return null
}
