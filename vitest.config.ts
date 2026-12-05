import { defineFleetConfig } from '@chrischall/mcp-utils/test/vitest'

// tests/setup.ts isolates tests from the developer's real ~/.creditkarma-mcp/.
export default defineFleetConfig({
  setupFiles: ['tests/setup.ts'],
  coverage100: true,
})
