import type { McpServer } from '@modelcontextprotocol/server'
import type { ZodObject } from 'zod'

export interface RegisterCall {
  name: string
  opts: { description: string; inputSchema: ZodObject; annotations?: unknown }
  handler: (args: Record<string, unknown>) => Promise<{ content: Array<{ type: string; text: string }> }>
}

/** Minimal MCP server stand-in for testing `register*Tools` functions —
 *  records each registerTool() call so tests can assert on names, schemas,
 *  and the wrapped handlers. */
export function fakeServer(): { server: McpServer; calls: RegisterCall[] } {
  const calls: RegisterCall[] = []
  const server = {
    registerTool: (name: string, opts: RegisterCall['opts'], handler: RegisterCall['handler']) => {
      calls.push({ name, opts, handler })
    }
  } as unknown as McpServer
  return { server, calls }
}
