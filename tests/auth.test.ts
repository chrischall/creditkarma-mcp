import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// resolveAuth() drives three paths:
//   1. CK_COOKIES env var (existing — full Cookie header)
//   2. cached cookies from a prior ck_set_session call (existing — also Cookie header)
//   3. fetchproxy fallback (new — read CKAT + CKTRKID cookies via @fetchproxy/bootstrap)
//   4. error: tell the user to set CK_COOKIES, call ck_set_session, or sign in via the extension
//
// These tests verify path selection, error shapes, and that the synthesized
// cookie header from the fetchproxy path is consumable by the rest of the
// stack the same way CK_COOKIES is.

// Mock @fetchproxy/bootstrap at the module boundary — never hit a real WS.
const bootstrapMock = vi.fn()
vi.mock('@fetchproxy/bootstrap', () => ({
  bootstrap: (...args: unknown[]) => bootstrapMock(...args),
}))

import { resolveAuth, resolveLocalAuth, splitCkatCookie, loadAuthIntoClient, applyCookiesToClient } from '../src/auth.js'
import { CreditKarmaClient } from '../src/client.js'
import { CkAuthError, isCkAuthError } from '../src/authError.js'
import { fakeJwt } from '@chrischall/mcp-utils/test'
import { saveSession } from '../src/session.js'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/** A refresh JWT whose `exp` is `secondsFromNow` away (negative ⇒ expired). */
const refreshJwt = (secondsFromNow: number) =>
  fakeJwt({ glid: 'g1', exp: Math.floor(Date.now() / 1000) + secondsFromNow })

describe('resolveAuth', () => {
  let originalCookies: string | undefined
  let originalDisable: string | undefined

  beforeEach(() => {
    originalCookies = process.env.CK_COOKIES
    originalDisable = process.env.CK_DISABLE_FETCHPROXY
    delete process.env.CK_COOKIES
    delete process.env.CK_DISABLE_FETCHPROXY
    bootstrapMock.mockReset()
  })

  afterEach(() => {
    if (originalCookies === undefined) delete process.env.CK_COOKIES
    else process.env.CK_COOKIES = originalCookies
    if (originalDisable === undefined) delete process.env.CK_DISABLE_FETCHPROXY
    else process.env.CK_DISABLE_FETCHPROXY = originalDisable
  })

  describe('path 1: CK_COOKIES env var', () => {
    it('returns CK_COOKIES verbatim when set', async () => {
      process.env.CK_COOKIES = 'CKTRKID=trk; CKAT=acc%3Bref; foo=bar'

      const result = await resolveAuth()

      expect(bootstrapMock).not.toHaveBeenCalled()
      expect(result.cookies).toBe('CKTRKID=trk; CKAT=acc%3Bref; foo=bar')
      expect(result.source).toBe('env')
    })

    it('takes env-var precedence even when fetchproxy would succeed', async () => {
      process.env.CK_COOKIES = 'CKAT=env-token'
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: 'fp-token', CKTRKID: 'fp-trk' },
        localStorage: {},
        sessionStorage: {},
        capturedHeaders: {},
      })

      const result = await resolveAuth()

      expect(bootstrapMock).not.toHaveBeenCalled()
      expect(result.source).toBe('env')
    })

    it('trims surrounding whitespace from the env value', async () => {
      process.env.CK_COOKIES = '  CKAT=trimmed  '

      const result = await resolveAuth()

      expect(result.cookies).toBe('CKAT=trimmed')
    })
  })

  describe('saved session file (fleet-audit#71)', () => {
    let dir: string
    let savedPath: string | undefined
    const ckat = (access: string, refresh: string) => `CKTRKID=trk; CKAT=${access}%3B${refresh}`

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'ck-resolve-'))
      savedPath = process.env.CK_SESSION_PATH
      process.env.CK_SESSION_PATH = join(dir, 'session')
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
      process.env.CK_SESSION_PATH = savedPath
    })

    it('is read directly — no dotenv, no env var, no browser', async () => {
      saveSession(ckat('acc', refreshJwt(3600)))

      const result = await resolveAuth()

      expect(bootstrapMock).not.toHaveBeenCalled()
      expect(result.source).toBe('session')
      expect(result.cookies).toBe(ckat('acc', refreshJwt(3600)))
    })

    it('beats a host-provided CK_COOKIES that is no fresher', async () => {
      const refresh = refreshJwt(3600)
      process.env.CK_COOKIES = ckat('env-acc', refreshJwt(1800))
      saveSession(ckat('saved-acc', refresh))

      const result = await resolveAuth()

      expect(result.source).toBe('session')
    })

    it('yields to a CK_COOKIES whose refresh token is fresher (the user re-pasted their config)', async () => {
      process.env.CK_COOKIES = ckat('env-acc', refreshJwt(7200))
      saveSession(ckat('saved-acc', refreshJwt(3600)))

      const result = await resolveAuth()

      expect(result.source).toBe('env')
    })

    it('skips a saved session whose refresh token has expired when CK_COOKIES is live', async () => {
      process.env.CK_COOKIES = ckat('env-acc', refreshJwt(3600))
      saveSession(ckat('saved-acc', refreshJwt(-60)))

      const result = await resolveAuth()

      expect(result.source).toBe('env')
    })

    it('prefers the saved session when neither refresh token is decodable', async () => {
      process.env.CK_COOKIES = 'CKAT=env%3Bopaque'
      saveSession('CKAT=saved%3Bopaque')

      const result = await resolveAuth()

      expect(result.source).toBe('session')
    })
  })

  describe('an expired local session never blocks the browser', () => {
    // Every refresh rotation is saved to the session file, even for users who
    // only ever used fetchproxy. Once that saved refresh JWT ages out (~8h), it
    // must not shadow the browser — otherwise the server is stuck on
    // session_stale for good, restart or not.
    let dir: string
    let savedPath: string | undefined
    const ckat = (refresh: string) => `CKTRKID=trk; CKAT=acc%3B${refresh}`

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'ck-expired-'))
      savedPath = process.env.CK_SESSION_PATH
      process.env.CK_SESSION_PATH = join(dir, 'session')
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
      process.env.CK_SESSION_PATH = savedPath
    })

    it('falls through to fetchproxy when the only saved session has expired', async () => {
      saveSession(ckat(refreshJwt(-60)))
      const fresh = refreshJwt(3600)
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: `fp-acc%3B${fresh}`, CKTRKID: 'fp-trk' },
        localStorage: {}, sessionStorage: {}, capturedHeaders: {},
      })

      const result = await resolveAuth()

      expect(bootstrapMock).toHaveBeenCalledTimes(1)
      expect(result.source).toBe('fetchproxy')
    })

    it('lets loadAuthIntoClient recover instead of rejecting session_stale', async () => {
      saveSession(ckat(refreshJwt(-60)))
      const fresh = refreshJwt(3600)
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: `fp-acc%3B${fresh}`, CKTRKID: 'fp-trk' },
        localStorage: {}, sessionStorage: {}, capturedHeaders: {},
      })
      const client = new CreditKarmaClient()

      await loadAuthIntoClient(client)

      expect(client.getRefreshToken()).toBe(fresh)
    })

    it('falls through to fetchproxy when an expired CK_COOKIES is all there is', async () => {
      process.env.CK_COOKIES = ckat(refreshJwt(-60))
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: 'fp-acc%3Bfp-ref', CKTRKID: 'fp-trk' },
        localStorage: {}, sessionStorage: {}, capturedHeaders: {},
      })

      const result = await resolveAuth()

      expect(result.source).toBe('fetchproxy')
    })

    it('returns the expired session when fetchproxy is disabled, so the caller reports session_stale', async () => {
      process.env.CK_DISABLE_FETCHPROXY = '1'
      saveSession(ckat(refreshJwt(-60)))

      const result = await resolveAuth()

      expect(bootstrapMock).not.toHaveBeenCalled()
      expect(result.source).toBe('session')
      await expect(loadAuthIntoClient(new CreditKarmaClient())).rejects.toSatisfy(
        (e: unknown) => isCkAuthError(e, 'session_stale'),
      )
    })

    it('reports session_stale — not "nothing configured" — when fetchproxy fails too', async () => {
      saveSession(ckat(refreshJwt(-60)))
      bootstrapMock.mockRejectedValue(new Error('extension offline'))

      const err = await resolveAuth().then(() => null, (e: unknown) => e)

      expect(isCkAuthError(err, 'session_stale')).toBe(true)
      expect((err as Error).message).toMatch(/extension offline/)
    })
  })

  describe('a refresh token CK rejected is never handed back (fleet-audit#69)', () => {
    let dir: string
    let savedPath: string | undefined
    const dead = refreshJwt(3600)
    const ckat = (refresh: string) => `CKTRKID=trk; CKAT=acc%3B${refresh}`

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), 'ck-reject-'))
      savedPath = process.env.CK_SESSION_PATH
      process.env.CK_SESSION_PATH = join(dir, 'session')
    })
    afterEach(() => {
      rmSync(dir, { recursive: true, force: true })
      process.env.CK_SESSION_PATH = savedPath
    })

    it('falls through to fetchproxy even though CK_COOKIES is set', async () => {
      // CK_COOKIES is only a seed: once CK has rejected its refresh token,
      // returning it again can never work, and fresh cookies may be in the browser.
      process.env.CK_COOKIES = ckat(dead)
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: 'fp-acc%3Bfp-ref', CKTRKID: 'fp-trk' },
        localStorage: {}, sessionStorage: {}, capturedHeaders: {},
      })

      const result = await resolveAuth({ rejectedRefreshToken: dead })

      expect(bootstrapMock).toHaveBeenCalledTimes(1)
      expect(result.source).toBe('fetchproxy')
    })

    it('skips an older CK_COOKIES seed too — a rotation invalidated it (fleet-audit#69)', async () => {
      // CK_COOKIES seeded A, an in-process refresh rotated A→B and saved B, and
      // now CK has rejected B. A is older than B, so it is dead as well: handing
      // it back would fail the one-shot retry without ever reaching the browser.
      const seedA = refreshJwt(1800)
      const rotatedB = refreshJwt(3600)
      process.env.CK_COOKIES = ckat(seedA)
      saveSession(ckat(rotatedB))
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: 'fp-acc%3Bfp-ref', CKTRKID: 'fp-trk' },
        localStorage: {}, sessionStorage: {}, capturedHeaders: {},
      })

      const result = await resolveAuth({ rejectedRefreshToken: rotatedB })

      expect(bootstrapMock).toHaveBeenCalledTimes(1)
      expect(result.source).toBe('fetchproxy')
      expect(resolveLocalAuth({ rejectedRefreshToken: rotatedB })).toBeNull()
    })

    it('still uses a local credential issued AFTER the rejected one (another process rotated it)', async () => {
      const rejected = refreshJwt(1800)
      const newer = refreshJwt(3600)
      saveSession(ckat(newer))
      process.env.CK_COOKIES = ckat(rejected)

      const result = await resolveAuth({ rejectedRefreshToken: rejected })

      expect(result.source).toBe('session')
      expect(bootstrapMock).not.toHaveBeenCalled()
    })

    it('skips every local candidate when the rejected token cannot be dated', async () => {
      saveSession('CKAT=acc%3Bother-opaque')
      process.env.CK_COOKIES = 'CKAT=acc%3Bopaque'
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: 'fp-acc%3Bfp-ref', CKTRKID: 'fp-trk' },
        localStorage: {}, sessionStorage: {}, capturedHeaders: {},
      })

      const result = await resolveAuth({ rejectedRefreshToken: 'opaque' })

      expect(result.source).toBe('fetchproxy')
    })

    it('reports session_rejected when the browser has nothing either', async () => {
      process.env.CK_COOKIES = ckat(dead)
      bootstrapMock.mockRejectedValue(new Error('extension offline'))

      const err = await resolveAuth({ rejectedRefreshToken: dead }).then(() => null, (e: unknown) => e)

      expect(isCkAuthError(err, 'session_rejected')).toBe(true)
      expect((err as Error).message).toMatch(/extension offline/)
      expect((err as Error).message).not.toMatch(/no CK_COOKIES set/)
    })

    it('reports session_rejected — not "nothing configured" — when fetchproxy is off', async () => {
      process.env.CK_DISABLE_FETCHPROXY = '1'
      process.env.CK_COOKIES = ckat(dead)

      const err = await resolveAuth({ rejectedRefreshToken: dead }).then(() => null, (e: unknown) => e)

      expect(isCkAuthError(err, 'session_rejected')).toBe(true)
      expect((err as Error).message).toMatch(/session rejected/)
    })
  })

  describe('path 2: fetchproxy fallback', () => {
    it('reads CKAT + CKTRKID cookies via bootstrap() and builds a Cookie header', async () => {
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: 'acc-jwt%3Bref-jwt', CKTRKID: 'trk-id' },
        localStorage: {},
        sessionStorage: {},
        capturedHeaders: {},
      })

      const result = await resolveAuth()

      expect(bootstrapMock).toHaveBeenCalledTimes(1)
      const opts = bootstrapMock.mock.calls[0][0] as {
        serverName: string
        version: string
        domains: string[]
        declare: {
          cookies: string[]
          localStorage: string[]
          sessionStorage: string[]
          captureHeaders: unknown[]
        }
      }
      expect(opts.serverName).toBe('creditkarma-mcp')
      expect(typeof opts.version).toBe('string')
      expect(opts.domains).toEqual(['creditkarma.com'])
      // Read as www.creditkarma.com would see them: that URL matches both the
      // `.creditkarma.com` cookies the web app writes AND any host-only `www`
      // copy, which a lookup on the bare apex cannot see.
      expect((opts as { storageSubdomain?: string }).storageSubdomain).toBe('www')
      expect(opts.declare.cookies).toEqual(['CKAT', 'CKTRKID'])
      expect(opts.declare.localStorage).toEqual([])
      expect(opts.declare.sessionStorage).toEqual([])
      expect(opts.declare.captureHeaders).toEqual([])

      expect(result.source).toBe('fetchproxy')
      // The cookie header must include both CKAT and CKTRKID so the refresh
      // endpoint accepts the request (CKTRKID is the ck-cookie-id source).
      expect(result.cookies).toContain('CKAT=acc-jwt%3Bref-jwt')
      expect(result.cookies).toContain('CKTRKID=trk-id')
    })

    it('throws with a helpful message when CKAT cookie is missing', async () => {
      bootstrapMock.mockResolvedValue({
        cookies: { CKTRKID: 'trk-only' },
        localStorage: {},
        sessionStorage: {},
        capturedHeaders: {},
      })

      await expect(resolveAuth()).rejects.toThrow(/fetchproxy fallback failed/)
      await expect(resolveAuth()).rejects.toThrow(/CKAT/)
    })

    it('throws with a helpful message when CKTRKID cookie is missing', async () => {
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: 'acc-only' },
        localStorage: {},
        sessionStorage: {},
        capturedHeaders: {},
      })

      await expect(resolveAuth()).rejects.toThrow(/fetchproxy fallback failed/)
      await expect(resolveAuth()).rejects.toThrow(/CKTRKID/)
    })

    it('traces the source, cookie NAMES and JWT timings under CK_DEBUG — never values', async () => {
      const nowS = Math.floor(Date.now() / 1000)
      const acc = fakeJwt({ iat: nowS - 30, exp: nowS + 870 })
      const ref = fakeJwt({ iat: nowS - 30, exp: nowS + 28800 })
      bootstrapMock.mockResolvedValue({
        cookies: { CKAT: `${acc}%3B${ref}`, CKTRKID: 'trk-secret' },
        localStorage: {},
        sessionStorage: {},
        capturedHeaders: {},
      })
      process.env.CK_DEBUG = '1'
      const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await resolveAuth()
      } finally {
        delete process.env.CK_DEBUG
      }
      const out = stderr.mock.calls.map((c) => c.join(' ')).join('\n')
      stderr.mockRestore()
      expect(out).toContain('auth.fetchproxy {"url":"https://www.creditkarma.com","cookie_names":["CKAT","CKTRKID"]}')
      expect(out).toContain('auth.resolved {"source":"fetchproxy","cookie_names":["CKTRKID","CKAT"]')
      expect(out).toContain('"access_token":{"present":true')
      expect(out).toContain('"expires_in_s":')
      expect(out).not.toContain(acc)
      expect(out).not.toContain(ref)
      expect(out).not.toContain('trk-secret')
    })

    it('wraps bootstrap() errors with actionable context', async () => {
      bootstrapMock.mockRejectedValue(new Error('extension offline'))

      await expect(resolveAuth()).rejects.toThrow(
        /fetchproxy fallback failed: extension offline/
      )
    })

    it('handles non-Error rejections from bootstrap()', async () => {
      bootstrapMock.mockRejectedValue('plain string failure')

      await expect(resolveAuth()).rejects.toThrow(
        /fetchproxy fallback failed: plain string failure/
      )
    })

    it('surfaces FetchproxyBridgeDownError.hint verbatim when the SW retry exhausts', async () => {
      // 0.8.0+: bootstrap propagates FetchproxyBridgeDownError when the
      // server's lazy-revive retry also fails. We surface the typed
      // `.hint` so users see the actionable "click the extension toolbar
      // icon" message in path 3, matching the self-service guidance in
      // path 4.
      const { FetchproxyBridgeDownError } = await import('@fetchproxy/server')
      const downErr = new FetchproxyBridgeDownError({
        originalError: 'content_script_unreachable',
        retryAttempted: true,
        op: 'fetch',
      })
      bootstrapMock.mockRejectedValue(downErr)

      await expect(resolveAuth()).rejects.toThrow(/ContextMint Bridge is down/)
      await expect(resolveAuth()).rejects.toThrow(downErr.hint)
    })

    it('reports a browser that cannot read cookies as a browser limit, not a missing session', async () => {
      // @fetchproxy 3.3+: the bridge grants what THIS browser can serve and
      // refuses the rest with FetchproxyCapabilityUnavailableError. That is
      // neither the MCP's fault nor the user's session — it needs another
      // browser or a pasted Cookie header.
      const { FetchproxyCapabilityUnavailableError } = await import('@fetchproxy/server')
      const unavailable = new FetchproxyCapabilityUnavailableError(
        'capability "read_cookies" is not available in this browser (safari)',
        { capability: 'read_cookies', platform: 'safari' },
      )
      bootstrapMock.mockRejectedValue(unavailable)

      const err = await resolveAuth().then(() => null, (e: unknown) => e)

      expect(isCkAuthError(err)).toBe(false)
      const msg = (err as Error).message
      expect(msg).toMatch(/ContextMint Bridge in this browser \(safari\) can't read creditkarma\.com cookies/)
      expect(msg).toMatch(/ck_set_session/)
      expect(msg).toContain(unavailable.hint)
      expect(msg).not.toMatch(/no credentials readable/)
      // The generic hint says "the rest of this MCP still works" — for CK that
      // is only the already-synced local data, so say so.
      expect(msg).toMatch(/only already-synced local data/i)
    })

    it('reports a hello rejected for unsupported capabilities as a browser limit too', async () => {
      // #418: when EVERY declared capability is unavailable the bridge refuses
      // the hello outright with FetchproxyHelloRejectedError + a hint.
      const { FetchproxyHelloRejectedError } = await import('@fetchproxy/server')
      const rejected = new FetchproxyHelloRejectedError({
        mcpId: 'creditkarma-mcp',
        reason: 'unsupported-capability: fetch, read_cookies (not available in this browser)',
        platform: 'safari',
      })
      expect(rejected.hint).toBeTruthy()
      bootstrapMock.mockRejectedValue(rejected)

      const err = await resolveAuth().then(() => null, (e: unknown) => e)

      expect(isCkAuthError(err)).toBe(false)
      const msg = (err as Error).message
      expect(msg).toMatch(/ContextMint Bridge in this browser \(safari\) can't read creditkarma\.com cookies/)
      expect(msg).toContain(rejected.hint as string)
      expect(msg).toMatch(/ck_set_session/)
      expect(msg).not.toMatch(/no credentials readable/)
    })

    it('names "unknown browser" when the bridge does not report its platform', async () => {
      // `platform` is optional on the error — older bridges omit it. The copy
      // must still read cleanly rather than printing "(undefined)".
      const { FetchproxyCapabilityUnavailableError } = await import('@fetchproxy/server')
      const unavailable = new FetchproxyCapabilityUnavailableError(
        'capability "read_cookies" is not available in this browser',
        // Older @fetchproxy/server builds omitted `platform`; the cast reproduces that payload.
        { capability: 'read_cookies' } as { capability: string; platform: string | null },
      )
      expect(unavailable.platform).toBeUndefined()
      bootstrapMock.mockRejectedValue(unavailable)

      const err = await resolveAuth().then(() => null, (e: unknown) => e)

      expect(isCkAuthError(err)).toBe(false)
      const msg = (err as Error).message
      expect(msg).toMatch(/ContextMint Bridge in this browser \(unknown browser\) can't read creditkarma\.com cookies/)
      expect(msg).not.toMatch(/undefined/)
    })

    it('treats a hello rejected for other reasons as a generic fallback failure', async () => {
      const { FetchproxyHelloRejectedError } = await import('@fetchproxy/server')
      const rejected = new FetchproxyHelloRejectedError({ mcpId: 'creditkarma-mcp', reason: 'user-denied' })
      expect(rejected.hint).toBeNull()
      bootstrapMock.mockRejectedValue(rejected)

      await expect(resolveAuth()).rejects.toThrow(/no credentials readable/)
    })
  })

  describe('env-var sanitization', () => {
    // Matches the readVar() helper hardening in src/index.ts: defenses against
    // MCP hosts that pass through unexpanded `${VAR}` or serialize
    // undefined/null as a string.
    it.each(['undefined', 'null', '${CK_COOKIES}', '   ', ''])(
      'treats CK_COOKIES=%j as unset and falls through to fetchproxy',
      async (val) => {
        process.env.CK_COOKIES = val
        bootstrapMock.mockResolvedValue({
          cookies: { CKAT: 'fp', CKTRKID: 'trk' },
          localStorage: {},
          sessionStorage: {},
          capturedHeaders: {},
        })

        const result = await resolveAuth()

        expect(result.source).toBe('fetchproxy')
      },
    )
  })

  describe('path 3: nothing configured', () => {
    it('skips fetchproxy when CK_DISABLE_FETCHPROXY=1 is set', async () => {
      process.env.CK_DISABLE_FETCHPROXY = '1'

      await expect(resolveAuth()).rejects.toThrow(/CK_COOKIES/)
      expect(bootstrapMock).not.toHaveBeenCalled()
    })

    it.each(['1', 'true', 'yes', 'on', 'TRUE'])(
      'treats CK_DISABLE_FETCHPROXY=%j as disabled',
      async (val) => {
        process.env.CK_DISABLE_FETCHPROXY = val
        await expect(resolveAuth()).rejects.toThrow(/CK_COOKIES/)
        expect(bootstrapMock).not.toHaveBeenCalled()
      },
    )

    it.each(['0', 'false', 'no', '', 'off'])(
      'treats CK_DISABLE_FETCHPROXY=%j as enabled (default)',
      async (val) => {
        process.env.CK_DISABLE_FETCHPROXY = val
        bootstrapMock.mockResolvedValue({
          cookies: { CKAT: 'fp', CKTRKID: 'trk' },
          localStorage: {},
          sessionStorage: {},
          capturedHeaders: {},
        })
        await resolveAuth()
        expect(bootstrapMock).toHaveBeenCalled()
      },
    )

    it('error message mentions all three onboarding options', async () => {
      process.env.CK_DISABLE_FETCHPROXY = '1'

      // Mentions env var path
      await expect(resolveAuth()).rejects.toThrow(/CK_COOKIES/)
      // Mentions ck_set_session path
      await expect(resolveAuth()).rejects.toThrow(/ck_set_session/)
      // Mentions the ContextMint Bridge (browser) path
      await expect(resolveAuth()).rejects.toThrow(/ContextMint Bridge/)
    })
  })
})

describe('splitCkatCookie', () => {
  it('extracts access + refresh JWTs from a full Cookie header', () => {
    expect(splitCkatCookie('OTHER=x; CKAT=acc%3Bref; foo=bar')).toEqual({
      accessToken: 'acc',
      refreshToken: 'ref',
    })
  })

  it('accepts a bare CKAT=<value> input', () => {
    expect(splitCkatCookie('CKAT=acc%3Bref')).toEqual({
      accessToken: 'acc',
      refreshToken: 'ref',
    })
  })

  it('accepts a raw CKAT value with a literal semicolon', () => {
    expect(splitCkatCookie('acc;ref')).toEqual({
      accessToken: 'acc',
      refreshToken: 'ref',
    })
  })

  it('returns nulls for a Cookie header with no CKAT cookie (fleet-audit#388)', () => {
    // Without the guard the whole header fell through as a "bare CKAT value"
    // and an unrelated cookie was sent as the Bearer token.
    expect(splitCkatCookie('CKTRKID=abc; foo=bar')).toEqual({
      accessToken: null,
      refreshToken: null,
    })
  })

  it('applyCookiesToClient raises no_credentials for a header with no CKAT (fleet-audit#388)', () => {
    const client = new CreditKarmaClient()
    expect(() => applyCookiesToClient(client, 'CKTRKID=abc; foo=bar')).toThrow(/did not contain a CKAT/)
    expect(client.getToken()).toBeNull()
  })

  it('returns nulls for an empty input', () => {
    expect(splitCkatCookie('')).toEqual({
      accessToken: null,
      refreshToken: null,
    })
  })

  it('returns null refresh token when only one part is present', () => {
    expect(splitCkatCookie('CKAT=acc-only')).toEqual({
      accessToken: 'acc-only',
      refreshToken: null,
    })
  })
})

describe('loadAuthIntoClient', () => {
  let originalCookies: string | undefined
  let originalDisable: string | undefined

  beforeEach(() => {
    originalCookies = process.env.CK_COOKIES
    originalDisable = process.env.CK_DISABLE_FETCHPROXY
    delete process.env.CK_COOKIES
    delete process.env.CK_DISABLE_FETCHPROXY
    bootstrapMock.mockReset()
  })

  afterEach(() => {
    if (originalCookies === undefined) delete process.env.CK_COOKIES
    else process.env.CK_COOKIES = originalCookies
    if (originalDisable === undefined) delete process.env.CK_DISABLE_FETCHPROXY
    else process.env.CK_DISABLE_FETCHPROXY = originalDisable
  })

  it('applies cookies from CK_COOKIES env var to the client', async () => {
    process.env.CK_COOKIES = 'CKTRKID=trk; CKAT=acc%3Bref'
    const client = new CreditKarmaClient()

    await loadAuthIntoClient(client)

    expect(client.getToken()).toBe('acc')
    expect(client.getRefreshToken()).toBe('ref')
    expect(client.getCookies()).toBe('CKTRKID=trk; CKAT=acc%3Bref')
  })

  it('applies cookies from fetchproxy fallback to the client', async () => {
    bootstrapMock.mockResolvedValue({
      cookies: { CKAT: 'fp-acc%3Bfp-ref', CKTRKID: 'fp-trk' },
      localStorage: {},
      sessionStorage: {},
      capturedHeaders: {},
    })
    const client = new CreditKarmaClient()

    await loadAuthIntoClient(client)

    expect(client.getToken()).toBe('fp-acc')
    expect(client.getRefreshToken()).toBe('fp-ref')
    expect(client.getCookies()).toContain('CKAT=fp-acc%3Bfp-ref')
    expect(client.getCookies()).toContain('CKTRKID=fp-trk')
  })

  it('skips setRefreshToken when the resolved cookies have no refresh JWT', async () => {
    process.env.CK_COOKIES = 'CKAT=access-only'
    const client = new CreditKarmaClient()

    await loadAuthIntoClient(client)

    expect(client.getToken()).toBe('access-only')
    expect(client.getRefreshToken()).toBeNull()
  })

  it('throws when resolved cookies contain no CKAT token', async () => {
    // resolveAuth() succeeds (env path) but the supplied value lacks
    // anything that parses to an access token — protect against this in
    // case a downstream caller hands us garbage.
    process.env.CK_COOKIES = '   ;   '
    const client = new CreditKarmaClient()

    await expect(loadAuthIntoClient(client)).rejects.toThrow(/did not contain a CKAT token/)
  })

  it('propagates fetchproxy bootstrap failures', async () => {
    bootstrapMock.mockRejectedValue(new Error('extension offline'))
    const client = new CreditKarmaClient()

    await expect(loadAuthIntoClient(client)).rejects.toThrow(/extension offline/)
  })

  it('rejects with session_stale when the lifted refresh JWT is already expired', async () => {
    // The browser had cookies, they were readable — they're just dead. That is
    // a different problem from "the extension couldn't read anything", and the
    // fix is different too (sign in again vs. install/wake the extension), so
    // it must not collapse into the same message.
    bootstrapMock.mockResolvedValue({
      cookies: { CKAT: `${refreshJwt(600)}%3B${refreshJwt(-60)}`, CKTRKID: 'trk' },
      localStorage: {},
      sessionStorage: {},
      capturedHeaders: {},
    })
    const client = new CreditKarmaClient()

    const err = await loadAuthIntoClient(client).then(() => null, (e: unknown) => e)

    expect(isCkAuthError(err, 'session_stale')).toBe(true)
    expect((err as CkAuthError).message).toMatch(/expired/i)
    expect((err as CkAuthError).message).toMatch(/sign back into creditkarma\.com/i)
  })

  it('accepts a lifted refresh JWT that is still valid', async () => {
    const refresh = refreshJwt(3600)
    bootstrapMock.mockResolvedValue({
      cookies: { CKAT: `${refreshJwt(600)}%3B${refresh}`, CKTRKID: 'trk' },
      localStorage: {},
      sessionStorage: {},
      capturedHeaders: {},
    })
    const client = new CreditKarmaClient()

    await loadAuthIntoClient(client)

    expect(client.getRefreshToken()).toBe(refresh)
  })
})

describe('auth failures are distinguishable by reason', () => {
  let originalCookies: string | undefined
  let originalDisable: string | undefined

  beforeEach(() => {
    originalCookies = process.env.CK_COOKIES
    originalDisable = process.env.CK_DISABLE_FETCHPROXY
    delete process.env.CK_COOKIES
    delete process.env.CK_DISABLE_FETCHPROXY
    bootstrapMock.mockReset()
  })

  afterEach(() => {
    if (originalCookies === undefined) delete process.env.CK_COOKIES
    else process.env.CK_COOKIES = originalCookies
    if (originalDisable === undefined) delete process.env.CK_DISABLE_FETCHPROXY
    else process.env.CK_DISABLE_FETCHPROXY = originalDisable
  })

  it('tags "extension read no cookies" as no_credentials', async () => {
    bootstrapMock.mockResolvedValue({
      cookies: {},
      localStorage: {},
      sessionStorage: {},
      capturedHeaders: {},
    })

    const err = await resolveAuth().then(() => null, (e: unknown) => e)

    expect(isCkAuthError(err, 'no_credentials')).toBe(true)
    expect((err as CkAuthError).message).toMatch(/no credentials readable/i)
  })

  it('tags "nothing configured" as no_credentials', async () => {
    process.env.CK_DISABLE_FETCHPROXY = '1'

    const err = await resolveAuth().then(() => null, (e: unknown) => e)

    expect(isCkAuthError(err, 'no_credentials')).toBe(true)
  })

  it('does not tag a bridge-down failure as no_credentials', async () => {
    // The extension being asleep is an infrastructure problem, not a
    // credentials one — conflating them sends the user to the wrong fix.
    const { FetchproxyBridgeDownError } = await import('@fetchproxy/server')
    bootstrapMock.mockRejectedValue(
      new FetchproxyBridgeDownError({
        originalError: 'content_script_unreachable',
        retryAttempted: true,
        op: 'fetch',
      }),
    )

    const err = await resolveAuth().then(() => null, (e: unknown) => e)

    expect(isCkAuthError(err, 'no_credentials')).toBe(false)
    expect((err as Error).message).toMatch(/ContextMint Bridge is down/)
  })
})
