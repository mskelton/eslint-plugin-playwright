import type { Rule } from 'eslint'
import { expect, test } from 'vitest'
import { runTSRuleTester } from '../utils/rule-tester.js'
import validTestLocks from './valid-test-locks.js'

const options = [{ allowedLocks: ['account', 'billing'] }]
const errors = [{ data: { lock: 'acount' }, messageId: 'unknownLock' }]
const aliases = { playwright: { globalAliases: { test: ['it'] } } }

runTSRuleTester('valid-test-locks', validTestLocks, {
  invalid: [
    {
      code: "test('update', { lock: 'acount' }, async () => {})",
      errors,
      options,
    },
    {
      code: "test.describe('suite', { lock: ['account', 'acount', 'billing'] }, () => {})",
      errors: [{ ...errors[0], column: 44 }],
      options,
    },
    {
      code: 'test.only("update", { lock: `acount` }, async () => {})',
      errors,
      options,
    },
    {
      code: 'test.skip("update", { lock: [name, `acount`] }, async () => {})',
      errors,
      options,
    },
    {
      code: "test.fixme('update', { lock: 'legacy' }, async () => {})",
      errors: [{ data: { lock: 'legacy' }, messageId: 'disallowedLock' }],
      options: [{ disallowedLocks: ['legacy'] }],
    },
    {
      code: "import { test as check } from '@playwright/test'; check.describe.only('suite', { lock: 'acount' }, () => {})",
      errors,
      options,
    },
    {
      code: "it('update', { 'lock': 'acount' }, async () => {})",
      errors,
      options,
      settings: aliases,
    },
    {
      code: "test.describe.skip('suite', { lock: ['legacy-a', 'legacy-b'] }, () => {})",
      errors: [
        { data: { lock: 'legacy-a' }, messageId: 'disallowedLock' },
        { data: { lock: 'legacy-b' }, messageId: 'disallowedLock' },
      ],
      options: [{ disallowedLocks: [/^legacy-/g] }],
    },
  ],
  valid: [
    { code: 'test("update", { lock: `acc\\u006funt` }, async () => {})', options },
    "test('update', { lock: 'anything' }, async () => {})",
    {
      code: "test('update', { lock: 'anything' }, async () => {})",
      options: [{ allowedLocks: [], disallowedLocks: [] }],
    },
    { code: "test('update', { lock: 'account' }, async () => {})", options },
    { code: 'test.describe("suite", { lock: [`account`, "billing"] }, () => {})', options },
    { code: 'test.only("update", { lock: `account` }, async () => {})', options },
    { code: "test.skip('update', { lock: ['billing'] }, async () => {})", options },
    {
      code: "test.fixme('update', { lock: 'account-1' }, async () => {})",
      options: [{ allowedLocks: [/^account-\d+$/] }],
    },
    {
      code: "it.describe('suite', { lock: 'account' }, () => {})",
      options: [{ disallowedLocks: ['legacy'] }],
      settings: aliases,
    },
    {
      code: "import { test as check } from '@playwright/test'; check('update', { lock: 'billing' }, async () => {})",
      options,
    },
    { code: 'test("update", { lock: `account-${id}` }, async () => {})', options },
    { code: "test('update', { lock: getLock() }, async () => {})", options },
    { code: "test('update', { lock: [name, ...locks, 'account'] }, async () => {})", options },
    { code: "test('update', { [lock]: 'other' }, async () => {})", options },
    { code: "test('update', async () => { const data = { lock: 'other' } })", options },
    { code: "test.step('step', { lock: 'other' }, async () => {})", options },
    { code: "run('update', { lock: 'other' }, async () => {})", options },
  ],
})

test('rejects conflicting lock lists', () => {
  const options = [{ allowedLocks: ['account'], disallowedLocks: ['legacy'] }]
  expect(() => validTestLocks.create({ options } as Rule.RuleContext)).toThrow(
    'The allowedLocks and disallowedLocks options cannot be used together',
  )
})
