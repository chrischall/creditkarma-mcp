import { describe, it, expect, beforeAll } from 'vitest'
import { annotationProblems, listRegisteredTools, type ListedTool } from '@chrischall/mcp-utils/test'
import type { AppContext } from '../src/index.js'
import { registerHealthcheckTools } from '../src/tools/healthcheck.js'
import { registerAuthTools } from '../src/tools/auth.js'
import { registerSyncTools } from '../src/tools/sync.js'
import { registerQueryTools } from '../src/tools/query.js'
import { registerSqlTools } from '../src/tools/sql.js'
import { registerBalanceTools } from '../src/tools/balances.js'

/**
 * Annotations as served (tools/list). The fleet rules — every write chooses a
 * boolean destructiveHint, no read claims to be destructive, every tool says
 * whether it reaches the network — are the kit's `annotationProblems`; the
 * tables below are this server's own decisions.
 */
interface Ann { readOnlyHint?: unknown; destructiveHint?: unknown; openWorldHint?: unknown }

let tools: ListedTool[]
let ann: Record<string, Ann | undefined>

beforeAll(async () => {
  // Registration only — no handler runs, so the context is never touched.
  const ctx = {} as AppContext
  tools = await listRegisteredTools((s) => {
    registerHealthcheckTools(s, ctx)
    registerAuthTools(s, ctx)
    registerSyncTools(s, ctx)
    registerQueryTools(s, ctx)
    registerBalanceTools(s, ctx)
    registerSqlTools(s, ctx)
  })
  ann = Object.fromEntries(tools.map((t) => [t.name, t.annotations as Ann | undefined]))
})

describe('tool annotations', () => {
  it('covers the full surface (guards against a registrar being dropped here)', () => {
    expect(Object.keys(ann)).toHaveLength(11)
  })

  it('meets the fleet annotation rules', () => {
    expect(annotationProblems(tools)).toEqual([])
  })

  it('declares openWorldHint on every tool: network for CK calls, local for SQLite/session-file tools', () => {
    const world = Object.fromEntries(Object.entries(ann).map(([n, a]) => [n, a?.openWorldHint]))
    expect(world).toEqual({
      // Reach creditkarma.com (or the Intuit aggregator / browser bridge).
      ck_healthcheck: true,
      ck_sync_transactions: true,
      ck_get_account_balances: true, // refresh:true fetches live
      // Local SQLite database or the local saved-session file only.
      ck_set_session: false,
      ck_forget_session: false,
      ck_list_transactions: false,
      ck_get_recent_transactions: false,
      ck_get_spending_by_category: false,
      ck_get_spending_by_merchant: false,
      ck_get_account_summary: false,
      ck_query_sql: false,
    })
  })

  it('classifies the writes by the inverse test', () => {
    // destructive:false only when a later call in THIS tool set restores the
    // prior state. sync and get_account_balances refresh a local mirror of CK
    // data that the next sync/refresh rewrites; set_session's saved file is
    // removed again by ck_forget_session. forget_session deletes the saved
    // session and nothing here can bring that credential back.
    const writes = Object.fromEntries(
      Object.entries(ann).filter(([, a]) => a?.readOnlyHint !== true).map(([n, a]) => [n, a?.destructiveHint]),
    )
    expect(writes).toEqual({
      ck_set_session: false,
      ck_forget_session: true,
      ck_sync_transactions: false,
      ck_get_account_balances: false,
    })
  })
})
