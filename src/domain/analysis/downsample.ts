/**
 * Largest-Triangle-Three-Buckets downsampling for display. Keeps the visual
 * shape of a series while reducing it to ~maxPoints points. First and last
 * points are always kept. Analysis always uses full resolution; this is only
 * for plotting.
 *
 * Non-finite samples are missing data: they take no part in choosing points, a
 * bucket holding nothing else yields a gap, and every run of them at least one
 * bucket long keeps a gap point (so the output may exceed maxPoints by the
 * number of such runs).
 */
export function lttb(
  x: ArrayLike<number>,
  y: ArrayLike<number>,
  maxPoints: number,
): { x: number[]; y: number[] } {
  const n = x.length
  if (maxPoints >= n || maxPoints < 3 || n < 3) {
    return { x: Array.from(x), y: Array.from(y) }
  }

  const picked: number[] = [0]
  const bucketSize = (n - 2) / (maxPoints - 2)
  let a = 0 // index of the last selected finite point (0 until there is one)

  for (let i = 0; i < maxPoints - 2; i++) {
    // average point of the next bucket
    const nextStart = Math.floor((i + 1) * bucketSize) + 1
    const nextEnd = Math.min(Math.floor((i + 2) * bucketSize) + 1, n)
    let avgX = 0
    let avgY = 0
    let count = 0
    for (let j = nextStart; j < nextEnd; j++) {
      if (!Number.isFinite(y[j])) continue
      avgX += x[j]
      avgY += y[j]
      count++
    }
    // No data ahead (or behind): stand the missing corner level with the other
    // one, so the point farthest from it still wins.
    const anchorY = Number.isFinite(y[a]) ? y[a] : count > 0 ? avgY / count : 0
    if (count > 0) {
      avgX /= count
      avgY /= count
    } else {
      avgX = x[Math.min(nextStart, n - 1)]
      avgY = anchorY
    }

    // point in the current bucket forming the largest triangle
    const curStart = Math.floor(i * bucketSize) + 1
    const curEnd = Math.min(Math.floor((i + 1) * bucketSize) + 1, n)
    let maxArea = -1
    let maxIdx = curStart
    for (let j = curStart; j < curEnd; j++) {
      const area = Math.abs(
        (x[a] - avgX) * (y[j] - anchorY) - (x[a] - x[j]) * (avgY - anchorY),
      )
      // A NaN sample gives a NaN area, which never compares greater.
      if (area > maxArea) {
        maxArea = area
        maxIdx = j
      }
    }
    picked.push(maxIdx)
    if (Number.isFinite(y[maxIdx])) a = maxIdx
  }

  picked.push(n - 1)

  // A gap about one bucket long can straddle two buckets that both have data.
  const gaps: number[] = []
  let p = 0
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(y[i])) continue
    const from = i
    while (i + 1 < n && !Number.isFinite(y[i + 1])) i++
    while (picked[p] < from) p++
    if (i - from + 1 >= bucketSize && picked[p] > i) gaps.push(from)
  }
  const indices = gaps.length > 0 ? [...picked, ...gaps].sort((i, j) => i - j) : picked

  return { x: indices.map((i) => x[i]), y: indices.map((i) => y[i]) }
}
