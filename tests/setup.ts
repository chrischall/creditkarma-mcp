import { join } from 'node:path'
import { isolateStateDir, installHomeLeakGuard } from '@chrischall/mcp-utils/test'

// Never let a test (or a server the boot suite spawns, which inherits this
// env) read or write the developer's real ~/.creditkarma-mcp/: the saved
// session and the transactions DB both point into a per-worker temp dir, and
// the leak guard fails the run if the real state dir is created or written.
// Tests that exercise a path point CK_SESSION_PATH / CK_DB_PATH at their own.
const { realHome } = isolateStateDir({
  prefix: 'ck-test-state-',
  env: {
    CK_SESSION_PATH: (dir) => join(dir, 'session'),
    CK_DB_PATH: (dir) => join(dir, 'transactions.db'),
  },
})
installHomeLeakGuard({ home: realHome, stateDirs: ['.creditkarma-mcp'] })
