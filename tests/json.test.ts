import { describe, it, expect } from 'vitest'
import { throwOnGraphqlErrors } from '../src/json.js'

describe('throwOnGraphqlErrors', () => {
  it('names the operation and the first message', () => {
    expect(() => throwOnGraphqlErrors({ errors: [{ message: 'boom' }, { message: 'later' }] }, 'op')).toThrow('op failed: boom')
    expect(() => throwOnGraphqlErrors({ errors: [{}] }, 'op')).toThrow('op failed: GraphQL error')
    expect(() => throwOnGraphqlErrors({ errors: [] }, 'op')).not.toThrow()
    expect(() => throwOnGraphqlErrors({ data: {} }, 'op')).not.toThrow()
  })
})
