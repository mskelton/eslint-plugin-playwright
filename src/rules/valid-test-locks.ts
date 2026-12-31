import { getStringValue, isIdentifier, isStringNode } from '../utils/ast.js'
import { createRule } from '../utils/createRule.js'
import { isTypeOfFnCall } from '../utils/parseFnCall.js'

interface RuleOptions {
  allowedLocks?: (string | RegExp)[]
  disallowedLocks?: (string | RegExp)[]
}

const lockList = {
  items: {
    oneOf: [
      { type: 'string' },
      { additionalProperties: false, properties: { source: { type: 'string' } }, type: 'object' },
    ],
  },
  type: 'array',
} as const

export default createRule({
  create(context) {
    const { allowedLocks = [], disallowedLocks = [] } = (context.options[0] as RuleOptions) || {}
    if (allowedLocks.length && disallowedLocks.length) {
      throw new Error('The allowedLocks and disallowedLocks options cannot be used together')
    }

    const allow = allowedLocks.length > 0
    const patterns = allow ? allowedLocks : disallowedLocks
    if (!patterns.length) {
      return {}
    }

    return {
      CallExpression(node) {
        const details = node.arguments[1]
        if (
          details?.type !== 'ObjectExpression' ||
          !isTypeOfFnCall(context, node, ['test', 'describe'])
        ) {
          return
        }

        for (const prop of details.properties) {
          if (
            prop.type !== 'Property' ||
            !(isStringNode(prop.key, 'lock') || (!prop.computed && isIdentifier(prop.key, 'lock')))
          ) {
            continue
          }

          const { value } = prop
          for (const item of value.type === 'ArrayExpression' ? value.elements : [value]) {
            if (!item || !isStringNode(item)) {
              continue
            }

            const lock =
              item.type === 'TemplateLiteral' ? item.quasis[0].value.cooked! : getStringValue(item)
            const matches = patterns.some((pattern) =>
              pattern instanceof RegExp ? new RegExp(pattern).test(lock) : pattern === lock,
            )
            if (matches !== allow) {
              context.report({
                data: { lock },
                messageId: allow ? 'unknownLock' : 'disallowedLock',
                node: item,
              })
            }
          }
        }
      },
    }
  },
  meta: {
    docs: {
      description: 'Enforce valid lock names in tests and suites',
      recommended: false,
      url: 'https://github.com/mskelton/eslint-plugin-playwright/tree/main/docs/rules/valid-test-locks.md',
    },
    messages: {
      disallowedLock: 'Lock "{{lock}}" is not allowed',
      unknownLock: 'Unknown lock "{{lock}}"',
    },
    schema: [
      {
        additionalProperties: false,
        properties: { allowedLocks: lockList, disallowedLocks: lockList },
        type: 'object',
      },
    ],
    type: 'problem',
  },
})
