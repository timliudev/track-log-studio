import type { Exporter } from '../Exporter'
import type { LogSession } from '@/domain/model/LogSession'
import { makeSentence } from '../nmeaChecksum'
import { computeSmoothedCourses } from './heading'
import { SLOT_IDS, LEGACY_PY_MAPPING, type Rc3Mapping } from './mapping'
import { makeFixResolver, type GpsFix } from '@/domain/gps/gpsFix'
import { encodeExportMetadata, type ExportMetadata } from '@/domain/export/metadata'
import { padInt } from '@/domain/export/vbo/format'

/** Format a number with fixed decimals (matches Python f"{v:.Nf}"). */
function fmt(v: number, decimals = 3): string {
  return v.toFixed(decimals)
}

/** GPS minutes as Python f"{v:07.4f}" — 4 decimals, zero-padded to width 7. */
function fmtMin(v: number): string {
  return v.toFixed(4).padStart(7, '0')
}

function ddmmyy(d: number, m: number, y: number): string {
  return `${padInt(d, 2)}${padInt(m + 1, 2)}${padInt(y % 100, 2)}`
}

/**
 * Convert a parsed log to RaceChrono DIY .nmea. Emits interleaved NMEA0183
 * $GPGGA + $GPRMC (whenever the log carries GPS position) and RaceChrono $RC3.
 * Ported from loga2nmea.py, with configurable analog/digital slots and broader
 * GPS handling than the original.
 *
 * Fixed RC3 slots are auto-filled and not user-selectable:
 *  - xacc/yacc/zacc from TC_Xforce/Yforce/Zforce in G (÷1000 unless already g)
 *  - gyrox/y/z from TC_Xangle_dps/Yangle_dps/Zangle_dps (deg/s) when present
 *  - rpm/d1 from RPM
 *
 * GPS handling:
 *  - Real time (Super2/SuperX): GPS_Valid gates the first fix, GPS_UTC gives the
 *    time, Created Date gives the RMC date. RMC+RC3 reproduce loga2nmea.py
 *    (with GGA added on top).
 *  - Synthesized time (RaceAMP/logger2): has position but no validity/UTC, so a
 *    fix is any non-zero coordinate and timestamps are synthesized from `now`
 *    plus the log's elapsed Time column (preserves real intervals).
 *  - No position at all: RC3 only, empty time, overflowing 0–65535 count.
 *
 * In mixed-NMEA modes the RC3 time field is set and count is empty; standalone
 * uses the count field. Trailing empty slots are trimmed so LEGACY_PY_MAPPING
 * reproduces the Python golden output byte-for-byte (GGA lines aside).
 */
export class Rc3NmeaExporter implements Exporter {
  readonly id = 'racechrono-rc3-nmea'
  readonly fileExtension = 'nmea'

  export(
    session: LogSession,
    mapping: Rc3Mapping = LEGACY_PY_MAPPING,
    now: Date = new Date(),
    metadata?: ExportMetadata,
  ): string {
    const n = session.rowCount
    const arr = (name: string): Float32Array | undefined => session.get(name)?.data

    // GPS position: resolved through the shared fix source (handles both the
    // integer deg/min ECU encoding and decimal-degree GPS_Lat/GPS_Lon).
    const fixResolver = makeFixResolver(session)
    const cUtcHh = arr('GPS_UTC_hh')
    const cUtcMm = arr('GPS_UTC_mm')
    const cUtcSs = arr('GPS_UTC_ss')
    const cUtcMs = arr('GPS_UTC_ms')
    const cGpsSpeed = arr('GPS_Speed')
    const timeCh = session.timeChannel?.data

    // Fixed (auto) slots
    const cXf = arr('TC_Xforce')
    const cYf = arr('TC_Yforce')
    const cZf = arr('TC_Zforce')
    const cGx = arr('TC_Xangle_dps')
    const cGy = arr('TC_Yangle_dps')
    const cGz = arr('TC_Zangle_dps')
    const cRpm = arr('RPM')
    // Force channels are milli-g from the ECU, but already g after a .vbo re-import.
    const perG = (name: string): number => (session.get(name)?.unit?.toLowerCase() === 'g' ? 1 : 1000)
    const xPerG = perG('TC_Xforce')
    const yPerG = perG('TC_Yforce')
    const zPerG = perG('TC_Zforce')

    const slots = SLOT_IDS.map((id) => {
      const m = mapping[id]
      return {
        data: m.channel ? session.get(m.channel)?.data : undefined,
        decimals: m.decimals,
      }
    })

    const get = (a: Float32Array | undefined, row: number): number => {
      if (!a) return 0
      const v = a[row]
      return Number.isNaN(v) ? 0 : v
    }

    const hasUtc = cUtcHh !== undefined
    const hasPosition = fixResolver.hasPosition
    const fixAt = (i: number): GpsFix | null => fixResolver.fixAt(i)

    // Build one RC3 sentence for row i with the given time / count fields.
    const buildRc3 = (i: number, timeField: string, countField: string): string => {
      // Accel/gyro come from the Race Module's IMU — emit empty (not a fake 0)
      // when those columns are absent.
      const xacc = cXf ? fmt(get(cXf, i) / xPerG) : ''
      const yacc = cYf ? fmt(get(cYf, i) / yPerG) : ''
      const zacc = cZf ? fmt(get(cZf, i) / zPerG) : ''
      const gx = cGx ? fmt(get(cGx, i), 3) : ''
      const gy = cGy ? fmt(get(cGy, i), 3) : ''
      const gz = cGz ? fmt(get(cGz, i), 3) : ''
      const rpm = get(cRpm, i)

      const slotFields = slots.map((s) =>
        s.data ? fmt(get(s.data, i), s.decimals) : '',
      )
      let end = slotFields.length
      while (end > 0 && slotFields[end - 1] === '') end--
      const slotStr = slotFields.slice(0, end).join(',')

      const body =
        `RC3,${timeField},${countField},` +
        `${xacc},${yacc},${zacc},` +
        `${gx},${gy},${gz},` +
        `${fmt(rpm, 1)},` +
        slotStr
      return makeSentence(body)
    }

    const out: string[] = []
    const metadataPayload = encodeExportMetadata(metadata)
    if (metadataPayload) {
      const chunks = metadataPayload.match(/.{1,48}/g) ?? []
      for (let i = 0; i < chunks.length; i++) {
        out.push(makeSentence(`PTLS,META,${i + 1},${chunks.length},${chunks[i]}`))
      }
    }

    // No GPS position at all → standalone RC3 with count field.
    if (!hasPosition) {
      for (let i = 0; i < n; i++) out.push(buildRc3(i, '', String(i % 65536)))
      return out.join('')
    }

    // GPS mode. Pass 1: collect fixes for heading smoothing.
    const fixIdx = new Int32Array(n).fill(-1)
    const fixes: (GpsFix | null)[] = new Array(n)
    const fixLat: number[] = []
    const fixLon: number[] = []
    let firstFixRow = -1
    for (let i = 0; i < n; i++) {
      const fix = fixAt(i)
      fixes[i] = fix
      if (fix) {
        if (firstFixRow === -1) firstFixRow = i
        fixIdx[i] = fixLat.length
        fixLat.push(fix.latDd)
        fixLon.push(fix.lonDd)
      }
    }
    const courses = computeSmoothedCourses(fixLat, fixLon)

    // Date + synthesized-time anchoring.
    const created = session.meta.createdDate
    const realDateStr = created
      ? ddmmyy(created.getDate(), created.getMonth(), created.getFullYear())
      : '010100'
    const synthDateStr = ddmmyy(now.getUTCDate(), now.getUTCMonth(), now.getUTCFullYear())
    const dateStr = hasUtc ? realDateStr : synthDateStr

    const stepMs = session.sampleIntervalMs ?? 100
    const t0 = firstFixRow >= 0 ? (timeCh ? timeCh[firstFixRow] : firstFixRow * stepMs) : 0
    const nowMs = now.getTime()

    const timeStrAt = (i: number): string => {
      if (hasUtc) {
        const hh = padInt(get(cUtcHh, i), 2)
        const mm = padInt(get(cUtcMm, i), 2)
        const ss = padInt(get(cUtcSs, i), 2)
        const ms = padInt(get(cUtcMs, i), 3)
        return `${hh}${mm}${ss}.${ms}`
      }
      const elapsed = (timeCh ? timeCh[i] : i * stepMs) - t0
      const d = new Date(nowMs + elapsed)
      return (
        padInt(d.getUTCHours(), 2) +
        padInt(d.getUTCMinutes(), 2) +
        padInt(d.getUTCSeconds(), 2) +
        '.' +
        padInt(d.getUTCMilliseconds(), 3)
      )
    }

    // Pass 2: emit GGA + RMC (at fixes) + RC3.
    let started = false
    for (let i = 0; i < n; i++) {
      const fix = fixes[i]
      let timeStr = ''

      if (fix) {
        started = true
        timeStr = timeStrAt(i)
        const course = courses[fixIdx[i]]
        const speedKnots = get(cGpsSpeed, i) * 0.539957
        const lat = `${padInt(fix.latDeg, 2)}${fmtMin(fix.latMin)}`
        const lon = `${padInt(fix.lonDeg, 3)}${fmtMin(fix.lonMin)}`

        const ggaBody =
          `GPGGA,${timeStr},${lat},${fix.latNs},${lon},${fix.lonEw},1,,,,M,,M,,`
        const rmcBody =
          `GPRMC,${timeStr},A,${lat},${fix.latNs},${lon},${fix.lonEw},` +
          `${fmt(speedKnots, 2)},${fmt(course, 1)},${dateStr},,,A`
        out.push(makeSentence(ggaBody))
        out.push(makeSentence(rmcBody))
      } else if (!started) {
        continue // skip samples before the first fix
      }

      // Mixed-NMEA mode: RC3 carries the time field, count stays empty.
      out.push(buildRc3(i, fix ? timeStr : '', ''))
    }

    return out.join('')
  }
}
