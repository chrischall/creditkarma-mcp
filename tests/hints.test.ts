import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createTestHarness, expectMintHintContract, listRegisteredTools, mintHintReport, type ListedTool } from '@chrischall/mcp-utils/test'
import type { AppContext } from '../src/index.js'
import { CreditKarmaClient } from '../src/client.js'
import { initDb, upsertAccount, upsertCategory, upsertMerchant, upsertTransaction, type TransactionRow } from '../src/db.js'
import { registerHealthcheckTools } from '../src/tools/healthcheck.js'
import { registerAuthTools } from '../src/tools/auth.js'
import { registerSyncTools } from '../src/tools/sync.js'
import { registerQueryTools, briefLine, type QueryTransactionRow } from '../src/tools/query.js'
import { UNTRUSTED_CONTENT_RULE } from '@chrischall/mcp-utils'
import { registerSqlTools } from '../src/tools/sql.js'
import { registerBalanceTools } from '../src/tools/balances.js'

/**
 * Context-group hints (`_meta.mint`, the mcp-host context-groups contract),
 * asserted against the served tool list — what a host actually sees. The
 * contract rules are the kit's (`expectMintHintContract`); the intent table
 * below is this server's decision.
 */
type Listed = ListedTool & { inputSchema: { properties?: Record<string, unknown> } }

/** The tools declaring each intent — this table is the assertion. */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  other: ['ck_forget_session', 'ck_set_session', 'ck_sync_transactions'],
  'whats-new': ['ck_get_recent_transactions', 'ck_list_transactions'],
  lookup: [
    'ck_get_account_balances', 'ck_get_account_summary', 'ck_get_spending_by_category',
    'ck_get_spending_by_merchant', 'ck_query_sql',
  ],
}

function seed(): AppContext {
  const db = initDb(':memory:')
  upsertAccount(db, { id: 'a1', name: 'Everyday Checking' })
  upsertCategory(db, { id: 'c1', name: 'Groceries' })
  upsertMerchant(db, { id: 'm1', name: 'Corner Market' })
  const txs: TransactionRow[] = [
    { id: 't1', date: '2026-11-02', description: 'CORNER MKT 0042', status: 'posted', amount: -42.1, accountId: 'a1', categoryId: 'c1', merchantId: 'm1', rawJson: '{}' },
    { id: 't2', date: '2026-11-03', description: 'Payroll deposit', status: 'pending', amount: 1500, accountId: 'a1', categoryId: null, merchantId: null, rawJson: '{}' },
    { id: 't3', date: '', description: 'X'.repeat(300), status: '', amount: -1, accountId: 'a1', categoryId: null, merchantId: null, rawJson: '{}' },
    { id: 't4', date: '2026-10-01', description: 'Older one', status: 'posted', amount: -3, accountId: 'a1', categoryId: null, merchantId: null, rawJson: '{}' },
  ]
  for (const tx of txs) upsertTransaction(db, tx)
  return { client: new CreditKarmaClient(), db }
}

let harness: Awaited<ReturnType<typeof createTestHarness>>
let tools: Listed[]

beforeAll(async () => {
  const ctx = seed()
  const register = (s: Parameters<typeof registerQueryTools>[0]) => {
    registerHealthcheckTools(s, ctx)
    registerAuthTools(s, ctx)
    registerSyncTools(s, ctx)
    registerQueryTools(s, ctx)
    registerBalanceTools(s, ctx)
    registerSqlTools(s, ctx)
  }
  harness = await createTestHarness(register)
  tools = (await listRegisteredTools(register)) as Listed[]
})
afterAll(async () => { if (harness) await harness.close() })

const tool = (name: string) => tools.find((t) => t.name === name)!

describe('_meta.mint on tools/list', () => {
  it('meets the host contract: domain money on every tool but the healthcheck', () => {
    expectMintHintContract(tools, { prefix: 'ck', domain: 'money' })
    expect(tool('ck_healthcheck')._meta?.['mint']).toBeUndefined()
  })

  it('declares the intended intent on every tool, so a new tool cannot skip the decision', () => {
    const byIntent = mintHintReport(tools, { prefix: 'ck' }).byIntent
    const sorted = Object.fromEntries(Object.entries(byIntent).map(([k, v]) => [k, [...v].sort()]))
    expect(sorted).toEqual(EXPECTED_BY_INTENT)
  })

  it('marks ck_list_transactions the one canonical read: whats-new over its date range, no subject', () => {
    expect(mintHintReport(tools, { prefix: 'ck' }).canonical).toEqual(['ck_list_transactions'])
    const mint = tool('ck_list_transactions')._meta!['mint']
    expect(mint).toMatchObject({
      domain: 'money', intent: 'whats-new', canonical: true,
      when: { start: 'start_date', end: 'end_date' },
    })
    // Accounts are listable, but a per-account fan-out would exceed the host's
    // sub-call cap for a typical account list, and a subject-bearing read with
    // no published enum is never called — so the canonical read takes none.
    expect(mint).not.toHaveProperty('subject')
    expect(tool('ck_list_transactions').inputSchema.properties).toHaveProperty('view')
  })
})

describe('ck_list_transactions view: brief', () => {
  type Envelope = { untrusted_content: unknown; note: unknown; data: unknown }
  const envelope = async (args: Record<string, unknown> = {}): Promise<Envelope> => {
    const res = await harness.callTool('ck_list_transactions', { view: 'brief', ...args })
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Envelope
  }
  const brief = async (args: Record<string, unknown> = {}) => (await envelope(args)).data as string[]
  const tx = (over: Partial<QueryTransactionRow>): QueryTransactionRow =>
    ({ id: 'x', date: '2026-11-01', description: '', status: 'posted', amount: -1, account: '', category: '', merchant: '', ...over })

  it('rides inside the untrusted-data envelope, minified, note first, lines as data: string[]', async () => {
    const res = await harness.callTool('ck_list_transactions', { view: 'brief' })
    const text = (res.content as Array<{ text: string }>)[0]!.text
    expect(text).toBe(JSON.stringify(JSON.parse(text)))
    const env = JSON.parse(text) as Envelope
    expect(Object.keys(env)).toEqual(['untrusted_content', 'note', 'data'])
    expect(env.untrusted_content).toBe(true)
    expect(env.note).toMatch(/^Merchant names and transaction descriptions are written by /)
    expect(env.note).toContain(UNTRUSTED_CONTENT_RULE)
    expect(Array.isArray(env.data)).toBe(true)
  })

  it('answers one line per item, ≤ 120 chars, shaped "title — <ISO date | no date> — <status>"', async () => {
    const lines = await brief()
    expect(lines).toHaveLength(4)
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(120)
      expect(line).toMatch(/^.+ — (\d{4}-\d{2}-\d{2}|no date) — \S.*$/)
    }
  })

  it('titles a line by merchant (else description) and signed amount, and carries the status', async () => {
    const lines = await brief({ start_date: '2026-11-02', end_date: '2026-11-03' })
    expect(lines).toEqual([
      'Payroll deposit +$1,500.00 — 2026-11-03 — pending',
      'Corner Market -$42.10 — 2026-11-02 — posted',
    ])
  })

  it('shortens a long title and says "no date" / "no status" for a row that lacks them', async () => {
    const line = (await brief()).find((l) => l.includes('no date'))!
    expect(line.length).toBeLessThanOrEqual(120)
    expect(line).toMatch(/^X+… -\$1\.00 — no date — no status$/)
  })

  it('names a row with neither merchant nor description "(no description)"', () => {
    expect(briefLine(tx({ description: '  ', amount: 0 })))
      .toBe('(no description) +$0.00 — 2026-11-01 — posted')
  })

  it('escapes a title that starts with "-- " or "\\" with one leading backslash', () => {
    expect(briefLine(tx({ merchant: '-- none' }))).toBe('\\-- none -$1.00 — 2026-11-01 — posted')
    expect(briefLine(tx({ merchant: '\\x' }))).toBe('\\\\x -$1.00 — 2026-11-01 — posted')
    expect(briefLine(tx({ merchant: '--x' }))).toBe('--x -$1.00 — 2026-11-01 — posted')
  })

  it('escapes a bare "--" name, which the " — date" tail would turn into a note', () => {
    expect(briefLine(tx({ merchant: '--' }))).toBe('\\-- -$1.00 — 2026-11-01 — posted')
  })

  it('flattens control characters and line breaks in third-party text onto one line', () => {
    expect(briefLine(tx({ merchant: 'Corner\nMarket\t  42', status: 'posted\r\n' })))
      .toBe('Corner Market 42 -$1.00 — 2026-11-01 — posted')
  })

  it('says "no date" for a stored date the brief cannot read', () => {
    expect(briefLine(tx({ date: 'garbage' }))).toBe('(no description) -$1.00 — no date — posted')
  })

  it('cuts the line as a WHOLE to ≤ 120 chars, title first, even when the status alone overflows', () => {
    const line = briefLine(tx({ merchant: 'M'.repeat(80), status: 'S'.repeat(200) }))
    expect(line.length).toBeLessThanOrEqual(120)
    expect(line.startsWith('M')).toBe(true)
    expect(line).toContain(' -$1.00 — 2026-11-01 — S')
  })

  it('answers the single note "-- none" when nothing is in range', async () => {
    expect(await brief({ start_date: '2030-01-01' })).toEqual(['-- none'])
  })

  it('notes "-- N of M shown" when the page holds fewer rows than match', async () => {
    const lines = await brief({ limit: 2 })
    expect(lines).toHaveLength(3)
    expect(lines[2]).toBe('-- 2 of 4 shown')
    // The fleet contract (mcp-utils briefNotes): an empty page says "-- none"
    // AND how many match, rather than the count alone.
    expect(await brief({ offset: 10 })).toEqual(['-- none', '-- 0 of 4 shown'])
  })

  it('keeps the full JSON answer by default', async () => {
    const res = await harness.callTool('ck_list_transactions', {})
    expect(JSON.parse((res.content as Array<{ text: string }>)[0]!.text)).toMatchObject({ total: 4 })
  })
})
