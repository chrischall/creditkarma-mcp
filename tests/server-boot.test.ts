import { join } from 'node:path'
import { defineServerBootSuite } from '@chrischall/mcp-utils/test'

// The npm bin and the .mcpb bundle (copied alone, without node_modules — the
// layout `mcpb pack` ships) must both boot with no credentials and serve the
// tools. A bundle that regains a runtime read of a trimmed file fails here.
defineServerBootSuite({
  root: join(import.meta.dirname, '..'),
  minTools: 11,
  mustInclude: ['ck_healthcheck', 'ck_sync_transactions', 'ck_list_transactions'],
  blankEnv: ['CK_COOKIES'],
})
