import type { Rule, Scope } from 'eslint'
import type * as ESTree from 'estree'
import {
  dereference,
  findParent,
  getRawValue,
  getStringValue,
  isBooleanLiteral,
} from '../utils/ast.js'
import { createRule } from '../utils/createRule.js'
import { parseFnCall } from '../utils/parseFnCall.js'

/** Find the variable an identifier resolves to, walking up the scope chain. */
function findVariable(scope: Scope.Scope, name: string) {
  let current: Scope.Scope | null = scope
  while (current) {
    const variable = current.set.get(name)
    if (variable) {
      return variable
    }
    current = current.upper
  }
}

/**
 * The fixer rewrites the declaration the expect argument was dereferenced
 * from. If that variable is read anywhere besides this expect call, applying
 * the fix would leave those usages operating on a Locator instead of the
 * original value, so no autofix may be offered.
 */
function isUnsafeDereference(
  context: Rule.RuleContext,
  argNode: ESTree.Node | undefined,
  argument: ESTree.Node | undefined,
) {
  if (argNode?.type !== 'Identifier' || argument === argNode) {
    return false
  }

  const variable = findVariable(context.sourceCode.getScope(argNode), argNode.name)
  if (!variable) {
    return false
  }

  const owner = (argument as Rule.Node | undefined)?.parent
  const isReassignment = owner?.type === 'AssignmentExpression'
  const ownerRangeEnd = owner?.range?.[1] ?? 0

  // Reads of the variable other than this expect argument would break if the
  // declaration were rewritten. For reassignments, reads before the
  // assignment refer to a different value and are safe. Reads after a later
  // write also refer to a different value.
  return variable.references.some((ref) => {
    if (!ref.isRead()) {
      return false
    }
    if (ref.identifier.range?.[0] === argNode.range?.[0]) {
      return false
    }
    const readPos = ref.identifier.range?.[0] ?? 0
    if (isReassignment && readPos < ownerRangeEnd) {
      return false
    }
    const hasIntermediateWrite = variable.references.some((w) => {
      if (!w.isWrite()) {
        return false
      }
      const writePos = w.identifier.range?.[0] ?? 0
      return writePos > ownerRangeEnd && writePos < readPos
    })
    if (hasIntermediateWrite) {
      return false
    }
    return true
  })
}

type MethodConfig = {
  fixable?: boolean
  inverse?: string
  matcher: string
  prop?: string
  type: 'boolean' | 'string'
}

const methods: Record<string, MethodConfig> = {
  allInnerTexts: {
    fixable: false,
    matcher: 'toHaveText',
    type: 'string',
  },
  allTextContents: {
    fixable: false,
    matcher: 'toHaveText',
    type: 'string',
  },
  getAttribute: {
    matcher: 'toHaveAttribute',
    type: 'string',
  },
  innerText: { matcher: 'toHaveText', type: 'string' },
  inputValue: { matcher: 'toHaveValue', type: 'string' },
  isChecked: {
    matcher: 'toBeChecked',
    prop: 'checked',
    type: 'boolean',
  },
  isDisabled: {
    inverse: 'toBeEnabled',
    matcher: 'toBeDisabled',
    type: 'boolean',
  },
  isEditable: { matcher: 'toBeEditable', type: 'boolean' },
  isEnabled: {
    inverse: 'toBeDisabled',
    matcher: 'toBeEnabled',
    type: 'boolean',
  },
  isHidden: {
    inverse: 'toBeVisible',
    matcher: 'toBeHidden',
    type: 'boolean',
  },
  isVisible: {
    inverse: 'toBeHidden',
    matcher: 'toBeVisible',
    type: 'boolean',
  },
  textContent: { matcher: 'toHaveText', type: 'string' },
}

const supportedMatchers = new Set(['toBe', 'toEqual', 'toBeTruthy', 'toBeFalsy'])

export default createRule({
  create(context) {
    return {
      CallExpression(node) {
        const fnCall = parseFnCall(context, node)
        if (fnCall?.type !== 'expect') {
          return
        }

        const expect = findParent(fnCall.head.node, 'CallExpression')
        if (!expect) {
          return
        }

        const argNode = fnCall.args[0]
        const arg = dereference(context, argNode)
        if (!arg) {
          return
        }

        const call = arg.type === 'AwaitExpression' ? arg.argument : arg
        if (call.type !== 'CallExpression' || call.callee.type !== 'MemberExpression') {
          return
        }

        // Matcher must be supported
        if (!supportedMatchers.has(fnCall.matcherName)) {
          return
        }

        // Playwright method must be supported
        const method = getStringValue(call.callee.property)
        const methodConfig = methods[method]
        if (!Object.hasOwn(methods, method)) {
          return
        }

        // Change the matcher
        const notModifier = fnCall.modifiers.find((mod) => getStringValue(mod) === 'not')

        const isFalsy =
          methodConfig.type === 'boolean' &&
          ((!!fnCall.matcherArgs.length && isBooleanLiteral(fnCall.matcherArgs[0], false)) ||
            fnCall.matcherName === 'toBeFalsy')

        const isInverse = methodConfig.inverse ? notModifier || isFalsy : notModifier && isFalsy

        // Replace the old matcher with the new matcher. The inverse
        // matcher should only be used if the old statement was not a
        // double negation.
        const newMatcher =
          (+!!notModifier ^ +isFalsy && methodConfig.inverse) || methodConfig.matcher

        // Some methods are too complex to autofix, so we just report a warning
        // with a recommendation.
        if (methodConfig.fixable === false) {
          context.report({
            data: { matcher: methodConfig.matcher, method },
            messageId: 'useWebFirstAssertion',
            node: call.callee.property,
          })
          return
        }

        const { callee } = call
        // When the argument was dereferenced from a variable that is used
        // elsewhere, the fixer would rewrite its declaration and break those
        // usages — report without an autofix in that case.
        const fix = isUnsafeDereference(context, argNode, arg)
          ? undefined
          : (fixer: Rule.RuleFixer) => {
              const methodArgs = call.type === 'CallExpression' ? call.arguments : []

              const methodEnd = methodArgs.length
                ? methodArgs.at(-1)!.range![1] + 1
                : callee.property.range![1] + 2

              const fixes = [
                // Add await to the expect call
                fixer.insertTextBefore(expect, 'await '),
                // Remove the await keyword
                fixer.replaceTextRange([arg.range![0], call.range![0]], ''),
                // Remove the old Playwright method and any arguments
                fixer.replaceTextRange([callee.property.range![0] - 1, methodEnd], ''),
              ]

              // Remove not from matcher chain if no longer needed
              if (isInverse && notModifier) {
                const notRange = notModifier.range!
                fixes.push(fixer.removeRange([notRange[0], notRange[1] + 1]))
              }

              // Add not to the matcher chain if no inverse matcher exists
              if (!methodConfig.inverse && !notModifier && isFalsy) {
                fixes.push(fixer.insertTextBefore(fnCall.matcher, 'not.'))
              }

              fixes.push(fixer.replaceText(fnCall.matcher, newMatcher))

              // Remove boolean argument if it exists
              const [matcherArg] = fnCall.matcherArgs ?? []
              if (matcherArg && isBooleanLiteral(matcherArg)) {
                fixes.push(fixer.remove(matcherArg))
              }

              // Add the prop argument if needed
              else if (methodConfig.prop && matcherArg) {
                const propArg = methodConfig.prop
                const variable = getStringValue(matcherArg)
                const args = `{ ${propArg}: ${variable} }`

                fixes.push(fixer.replaceText(matcherArg, args))
              }

              // Add the new matcher arguments if needed
              const hasOtherArgs = !!methodArgs.filter((arg) => !isBooleanLiteral(arg)).length

              if (methodArgs) {
                const range = fnCall.matcher.range!
                const stringArgs = methodArgs
                  .map((arg) => getRawValue(arg))
                  .concat(hasOtherArgs ? '' : [])
                  .join(', ')

                fixes.push(fixer.insertTextAfterRange([range[0], range[1] + 1], stringArgs))
              }

              return fixes
            }

        context.report({
          data: {
            matcher: newMatcher,
            method,
          },
          fix,
          messageId: 'useWebFirstAssertion',
          node: expect,
        })
      },
    }
  },
  meta: {
    docs: {
      description: 'Prefer web first assertions',
      recommended: true,
      url: 'https://github.com/mskelton/eslint-plugin-playwright/tree/main/docs/rules/prefer-web-first-assertions.md',
    },
    fixable: 'code',
    messages: {
      useWebFirstAssertion: 'Replace {{method}}() with {{matcher}}().',
    },
    type: 'suggestion',
  },
})
