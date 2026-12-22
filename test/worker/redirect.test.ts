import { describe, it, expect } from 'vitest'
import {
  redirectWorkersDevToCanonical,
  WORKERS_DEV_HOST,
  CANONICAL_ORIGIN,
} from '../../worker/redirect'

describe('redirectWorkersDevToCanonical', () => {
  it('redirects the workers.dev root with a 301 to the canonical origin', () => {
    const res = redirectWorkersDevToCanonical(new URL(`https://${WORKERS_DEV_HOST}/`))

    expect(res).not.toBeNull()
    expect(res?.status).toBe(301)
    expect(res?.headers.get('location')).toBe(`${CANONICAL_ORIGIN}/`)
  })

  it('preserves path and query string on redirect', () => {
    const res = redirectWorkersDevToCanonical(
      new URL(`https://${WORKERS_DEV_HOST}/analyzer?tab=laps&id=42`),
    )

    expect(res?.status).toBe(301)
    expect(res?.headers.get('location')).toBe(`${CANONICAL_ORIGIN}/analyzer?tab=laps&id=42`)
  })

  it('preserves a fragment on redirect', () => {
    const res = redirectWorkersDevToCanonical(new URL(`https://${WORKERS_DEV_HOST}/manual#6.1`))

    expect(res?.headers.get('location')).toBe(`${CANONICAL_ORIGIN}/manual#6.1`)
  })

  it('returns null for the canonical host itself (no redirect loop)', () => {
    const res = redirectWorkersDevToCanonical(new URL(`${CANONICAL_ORIGIN}/`))
    expect(res).toBeNull()
  })

  it('returns null for unrelated hosts (e.g. local dev)', () => {
    const res = redirectWorkersDevToCanonical(new URL('http://localhost:8787/'))
    expect(res).toBeNull()
  })

  // A path starting with `//` (or `/\\`) resolves as protocol-relative when fed to
  // `new URL(path, base)`, which would send the 301 to another site.
  it.each([
    '//example.com/x',
    '/\\example.com/x',
    '\\\\example.com/x',
    '///example.com',
    '////example.com//y',
    '/\\/example.com',
    '//\\example.com',
    '/\t/example.com',
    '/\n\\example.com',
    '//user:pw@example.com/x',
    '//example.com:8080/x',
    '//example.com?q=1#h',
    '/%2F%2Fexample.com',
    '/%5C%5Cexample.com',
    '/..//example.com',
    '/.//example.com',
    '/a/../..//example.com',
    '/https://example.com',
    '/@example.com',
    '/?next=//example.com',
    '/#//example.com',
  ])('never leaves the canonical origin for path %j', (path) => {
    const url = new URL(`https://${WORKERS_DEV_HOST}${path}`)
    const res = redirectWorkersDevToCanonical(url)

    expect(res?.status).toBe(301)
    const target = new URL(res!.headers.get('location')!)
    expect(target.origin).toBe(CANONICAL_ORIGIN)
    expect(target.pathname + target.search + target.hash).toBe(url.pathname + url.search + url.hash)
  })
})
