/**
 * Context-group hints (`_meta.mint`): every Credit Karma tool is in the
 * `money` group. The contract (intents, keys, limits) lives in
 * `@chrischall/mcp-utils/mint`.
 */
import { mintMeta } from '@chrischall/mcp-utils/mint'

export const moneyMeta = mintMeta('money')
