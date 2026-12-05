import { describe, it, expect, beforeAll } from 'vitest'
import { join } from 'node:path'
import {
  checkManifestRoster,
  checkPackaging,
  checkReleaseFiles,
  listRegisteredTools,
  type ListedTool,
} from '@chrischall/mcp-utils/test'
import type { AppContext } from '../src/index.js'
import { registerHealthcheckTools } from '../src/tools/healthcheck.js'
import { registerAuthTools } from '../src/tools/auth.js'
import { registerSyncTools } from '../src/tools/sync.js'
import { registerQueryTools } from '../src/tools/query.js'
import { registerSqlTools } from '../src/tools/sql.js'
import { registerBalanceTools } from '../src/tools/balances.js'

// The publish-time invariants that otherwise only fail once a tag exists:
// package.json files/bin, plugin.json `mcpServers`, .mcp.json via npx,
// server.json description ≤ 100 chars and schema, the mcpb manifest schema,
// every version-bearing file registered with release-please, and
// manifest.json#tools (what an .mcpb host offers) naming exactly the served
// tools, as the README does.
const root = join(import.meta.dirname, '..')

let tools: ListedTool[]
beforeAll(async () => {
  const ctx = {} as AppContext
  tools = await listRegisteredTools((s) => {
    registerHealthcheckTools(s, ctx)
    registerAuthTools(s, ctx)
    registerSyncTools(s, ctx)
    registerQueryTools(s, ctx)
    registerBalanceTools(s, ctx)
    registerSqlTools(s, ctx)
  })
})

describe('packaging', () => {
  it('package.json, plugin.json, .mcp.json, server.json and manifest.json are publishable', () => {
    expect(checkPackaging({ root })).toEqual([])
  })

  it('every version-bearing file is registered with release-please and agrees', () => {
    expect(checkReleaseFiles({ root, versionFiles: ['src/version.ts'] })).toEqual([])
  })

  it('manifest.json and the README name exactly the served tools', () => {
    expect(checkManifestRoster({ root, registered: tools, readme: true, prefix: 'ck' })).toEqual([])
  })
})
