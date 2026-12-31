# Enforce valid lock names in tests and suites (`valid-test-locks`)

[Playwright test locks](https://playwright.dev/docs/test-parallel#test-locks)
prevent tests that share a lock from running at the same time. A typo creates
a different lock, so two tests can accidentally use the same resource at once.

## Rule details

With `allowedLocks: ['account', 'billing']`, the following examples are **incorrect**:

```ts
test('update', { lock: 'acount' }, async () => {})
test.describe('invoices', { lock: ['account', 'payments'] }, () => {})
```

Examples of **correct** code:

```ts
test('update', { lock: 'account' }, async () => {})
test.describe('invoices', { lock: ['account', 'billing'] }, () => {})
```

The rule checks strings and template literals without substitutions in the
`lock` field of test and suite details. In arrays, it checks each static name
and skips dynamic expressions.

## Options

Use `allowedLocks` to accept only matching names or `disallowedLocks` to reject
matching names. Both accept exact strings and regular expressions. Empty lists
have no effect. Supplying two non-empty lists is a configuration error.

```js
{
  rules: {
    'playwright/valid-test-locks': ['error', { allowedLocks: ['account', /^billing-/] }],
  },
}
```
