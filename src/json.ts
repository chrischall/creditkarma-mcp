import { asRecord } from '@chrischall/mcp-utils'

/** Throw `<what> failed: <message>` for the first GraphQL error, if any. */
export function throwOnGraphqlErrors(json: unknown, what: string): void {
  const errors = asRecord(json)?.['errors']
  if (Array.isArray(errors) && errors.length > 0) {
    const message = asRecord(errors[0])?.['message']
    throw new Error(`${what} failed: ${typeof message === 'string' ? message : 'GraphQL error'}`)
  }
}
