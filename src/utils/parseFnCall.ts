/* eslint-disable sort/object-properties */
import type { Rule } from 'eslint'
import type * as ESTree from 'estree'
import {
  dereference,
  findParent,
  getStringValue,
  isFunction,
  isIdentifier,
  isPropertyAccessor,
  isStringNode,
  type StringNode,
} from './ast.js'
import type { NodeWithParent, Settings } from './types.js'

const testHooks = new Set(['afterAll', 'afterEach', 'beforeAll', 'beforeEach'])

const VALID_CHAINS = new Set([
  // Hooks
  'afterAll',
  'afterEach',
  'beforeAll',
  'beforeEach',
  'test.afterAll',
  'test.afterEach',
  'test.beforeAll',
  'test.beforeEach',
  // Describe
  'describe',
  'describe.only',
  'describe.skip',
  'describe.fixme',
  'describe.fixme.only',
  'describe.configure',
  'describe.serial',
  'describe.serial.only',
  'describe.serial.skip',
  'describe.serial.fixme',
  'describe.serial.fixme.only',
  'describe.parallel',
  'describe.parallel.only',
  'describe.parallel.skip',
  'describe.parallel.fixme',
  'describe.parallel.fixme.only',
  'test.describe',
  'test.describe.only',
  'test.describe.skip',
  'test.describe.fixme',
  'test.describe.fixme.only',
  'test.describe.configure',
  'test.describe.serial',
  'test.describe.serial.only',
  'test.describe.serial.skip',
  'test.describe.serial.fixme',
  'test.describe.serial.fixme.only',
  'test.describe.parallel',
  'test.describe.parallel.only',
  'test.describe.parallel.skip',
  'test.describe.parallel.fixme',
  'test.describe.parallel.fixme.only',
  // Test
  'test',
  'test.fail',
  'test.fail.only',
  'test.fixme',
  'test.only',
  'test.skip',
  'test.step',
  'test.step.skip',
  'test.slow',
  'test.use',
])

export type AccessorNode = StringNode | ESTree.Identifier

const joinChains = (a: AccessorNode[] | null, b: AccessorNode[] | null): AccessorNode[] | null =>
  a && b ? [...a, ...b] : null

/**
 * Checks if the given `node` is a "supported accessor".
 *
 * This means that it's a node can be used to access properties, and who's
 * "value" can be statically determined.
 *
 * `MemberExpression` nodes most commonly contain accessors, but it's possible
 * for other nodes to contain them.
 *
 * If a `value` is provided & the `node` is an `AccessorNode`, the `value` will
 * be compared to that of the `AccessorNode`.
 *
 * Note that `value` here refers to the normalised value. The property that
 * holds the value is not always called `name`.
 */
export const isSupportedAccessor = (node: ESTree.Node, value?: string): node is AccessorNode =>
  isIdentifier(node, value) || isStringNode(node, value)

class Chain {
  #nodes: AccessorNode[] | null = null
  #leaves: WeakSet<AccessorNode> = new WeakSet()
  #top: ESTree.CallExpression
  #isTestExtend: (call: ESTree.CallExpression) => boolean

  constructor(node: ESTree.CallExpression, isTestExtend: (call: ESTree.CallExpression) => boolean) {
    this.#top = node
    this.#isTestExtend = isTestExtend
    this.#nodes = this.#buildChain(node)
  }

  isLeaf(node: AccessorNode): boolean {
    return this.#leaves.has(node)
  }

  get nodes() {
    return this.#nodes
  }

  #buildChain(node: ESTree.Node, insideCall = false): AccessorNode[] | null {
    if (isSupportedAccessor(node)) {
      // If we are inside a call expression, then the current node is a leaf,
      // that is, the end of the sub-chain. For example, in
      // `expect.soft(x).not.toBe()`, `soft` and `toBe` are leaves.
      if (insideCall) {
        this.#leaves.add(node)
      }

      return [node]
    }

    switch (node.type) {
      case 'TaggedTemplateExpression':
        return this.#buildChain(node.tag)

      case 'MemberExpression':
        return joinChains(
          this.#buildChain(node.object),
          this.#buildChain(node.property, insideCall),
        )

      case 'CallExpression':
        // In `test.extend({})('title', fn)` the `extend` is not part of the
        // test chain, so an inline `test.extend({})` is replaced by its object.
        if (
          node !== this.#top &&
          node.callee.type === 'MemberExpression' &&
          this.#isTestExtend(node)
        ) {
          return this.#buildChain(node.callee.object)
        }

        return this.#buildChain(node.callee, true)

      default:
        return null
    }
  }
}

/**
 * Determine if a given function name is defined as a Playwright function global.
 */
function resolvePossibleAliasedGlobal(context: Rule.RuleContext, name: string) {
  const settings = context.settings as unknown as Settings | undefined
  const globalAliases = settings?.playwright?.globalAliases ?? {}

  // Find if this alias is defined by the user
  const alias = Object.entries(globalAliases).find(([, aliases]) => aliases.includes(name))

  // If we found an alias, return the alias type (e.g. "test" or "expect")
  return alias?.[0] ?? null
}

interface ResolvedFn {
  local: string
  original: string | null
}

/**
 * Resolves import aliases like `import { expect as assuming } from '@playwright/test'`
 * back to the original exported name (e.g. "expect").
 */
function resolveImportAlias(context: Rule.RuleContext, node: AccessorNode): string | null {
  if (node.type !== 'Identifier') {
    return null
  }

  // ESLint's scope analysis links each identifier usage back to its
  // declaration, letting us check if it came from an import statement.
  const scope = context.sourceCode.getScope(node)
  const ref = scope.references.find((r) => r.identifier === node)

  // Walk through all definitions for the resolved variable. A named import
  // like `import { expect as e } from '...'` will have a definition with
  // type "ImportBinding" and node type "ImportSpecifier".
  for (const def of ref?.resolved?.defs ?? []) {
    if (def.type === 'ImportBinding' && def.node.type === 'ImportSpecifier') {
      // Extract the original exported name from the import specifier
      // (e.g. "expect" from `import { expect as e }`).
      const imported = getStringValue(def.node.imported)

      // Only return if the imported name differs from the local name,
      // meaning the user aliased the import.
      if (imported !== node.name) {
        return imported
      }
    }
  }

  return null
}

const resolveToPlaywrightFn = (
  context: Rule.RuleContext,
  accessor: AccessorNode,
): ResolvedFn | null => {
  const ident = getStringValue(accessor)
  const resolved = /(^expect|Expect)$/.test(ident) ? 'expect' : ident

  // If the function is one of the defaults, bail early
  if (resolved === 'test' || resolved === 'expect') {
    return { original: null, local: resolved }
  }

  return {
    original:
      resolvePossibleAliasedGlobal(context, resolved) ?? resolveImportAlias(context, accessor),
    local: resolved,
  }
}

export type FnGroup = 'describe' | 'expect' | 'hook' | 'step' | 'test' | 'unknown'

export type FnType = FnGroup | 'config'

function determinePlaywrightFnGroup(name: string): FnGroup {
  if (name === 'step') {
    return 'step'
  }
  if (name === 'expect') {
    return 'expect'
  }
  if (name === 'describe') {
    return 'describe'
  }
  if (name === 'test') {
    return 'test'
  }
  if (testHooks.has(name)) {
    return 'hook'
  }
  return 'unknown'
}

export const modifiers = new Set(['not', 'resolves', 'rejects'])

const findModifiersAndMatcher = (
  chain: Chain,
  members: KnownMemberExpressionProperty[],
  stage: ExpectParseStage,
): ModifiersAndMatcher | string | null => {
  const modifiers: KnownMemberExpressionProperty[] = []

  for (const member of members) {
    const name = getStringValue(member)

    if (name === 'soft' || name === 'poll') {
      // `soft` and `poll` must come first. Playwright 1.61+ also allows
      // `poll` immediately after an uncalled `soft` (`expect.soft.poll`).
      // `expect.poll.soft` and `expect.soft(...).poll` are not supported.
      if (modifiers.length > 0) {
        const softThenPoll =
          name === 'poll' &&
          stage === 'modifiers' &&
          modifiers.length === 1 &&
          getStringValue(modifiers[0]) === 'soft'

        if (!softThenPoll) {
          return 'modifier-unknown'
        }
      }
    } else if (name === 'resolves' || name === 'rejects') {
      const lastModifier = getStringValue(modifiers.at(-1))

      // resolves and rejects must be the first modifier following soft or poll
      if (lastModifier && lastModifier !== 'soft' && lastModifier !== 'poll') {
        return 'modifier-unknown'
      }
    } else if (name !== 'not') {
      // If we're in the "modifiers" stage and we find an unknown modifier,
      // then it's actually an asymmetric matcher which we don't care about.
      if (stage === 'modifiers') {
        return null
      }

      // Check if the member is being called, which means it is the matcher
      // (and also the end of the entire "expect" call chain).
      if (
        member.parent?.type === 'MemberExpression' &&
        member.parent.parent?.type === 'CallExpression'
      ) {
        return {
          matcher: member,
          matcherArgs: member.parent.parent.arguments,
          matcherName: name,
          modifiers,
        }
      }

      // not is the only other allowed modifier
      return 'modifier-unknown'
    }

    // When we find a leaf node, we're done with the modifiers and are moving
    // on to the matchers.
    if (chain.isLeaf(member)) {
      stage = 'matchers'
    }

    // Add the modifier to the list of modifiers
    modifiers.push(member)
  }

  // This will only really happen if there are no members
  return 'matcher-not-found'
}

function getExpectArguments(
  call: Omit<ParsedFnCall, 'group' | 'type'>,
): ESTree.CallExpression['arguments'] {
  return findParent(call.head.node, 'CallExpression')?.arguments ?? []
}

type KnownMemberExpression = ESTree.MemberExpression & {
  parent: ESTree.CallExpression
}

type KnownMemberExpressionProperty = AccessorNode & {
  parent: KnownMemberExpression
}

export interface ResolvedFnWithNode extends ResolvedFn {
  node: AccessorNode
}

interface BaseParsedFnCall {
  head: ResolvedFnWithNode
  members: KnownMemberExpressionProperty[]
  /**
   * The name of the underlying Playwright function that is being called. This
   * is the result of `(head.original ?? head.local)`.
   */
  name: string
  type: FnType
}

interface ParsedGeneralFnCall extends BaseParsedFnCall {
  group: Exclude<FnGroup, 'expect'>
  type: Exclude<FnType, 'expect'>
}

interface ModifiersAndMatcher {
  matcher: KnownMemberExpressionProperty
  matcherArgs: ESTree.CallExpression['arguments']
  matcherName: string
  modifiers: KnownMemberExpressionProperty[]
}

export interface ParsedExpectFnCall extends BaseParsedFnCall, ModifiersAndMatcher {
  args: ESTree.CallExpression['arguments']
  group: 'expect'
  type: 'expect'
}

export type ParsedFnCall = ParsedGeneralFnCall | ParsedExpectFnCall

type ExpectParseStage = 'matchers' | 'modifiers'

const parseExpectCall = (
  chain: Chain,
  call: Omit<ParsedFnCall, 'group' | 'type'>,
  stage: ExpectParseStage,
): ParsedExpectFnCall | string | null => {
  const modifiersAndMatcher = findModifiersAndMatcher(chain, call.members, stage)

  if (!modifiersAndMatcher) {
    return null
  }

  if (typeof modifiersAndMatcher === 'string') {
    return modifiersAndMatcher
  }

  return {
    ...call,
    args: getExpectArguments(call),
    group: 'expect',
    type: 'expect',
    ...modifiersAndMatcher,
  }
}

export const findTopMostCallExpression = (
  node: ESTree.CallExpression,
): ESTree.CallExpression & Rule.NodeParentExtension => {
  let top = node
  let parent = (node as NodeWithParent).parent
  let child: ESTree.Node = node

  while (parent) {
    // If the parent is a call expression, then we set that as the new top-most
    // call expression and continue up the chain. We have to verify though that
    // the child is the callee of the parent call expression and not an argument
    // as this is valid: `expect(x).not.resolves.toBe(x)`, but this is not:
    // `something(expect(x).not.resolves.toBe)`.
    if (parent.type === 'CallExpression' && parent.callee === child) {
      top = parent
      parent = (parent as NodeWithParent).parent
      continue
    }

    if (parent.type !== 'MemberExpression') {
      break
    }

    child = parent
    parent = (parent as NodeWithParent).parent
  }

  return top as ESTree.CallExpression & Rule.NodeParentExtension
}

/**
 * Checks if a node is a call to `.extend()` on a known test function,
 * supporting chained extends like `test.extend({}).extend({})` and variables
 * assigned from `test.extend()`.
 */
function isTestExtendCall(context: Rule.RuleContext, node: ESTree.Node): boolean {
  if (
    node.type !== 'CallExpression' ||
    node.callee.type !== 'MemberExpression' ||
    !isPropertyAccessor(node.callee, 'extend')
  ) {
    return false
  }

  // The object to the left of `.extend()` — e.g. `test` in `test.extend({})`.
  const object = node.callee.object

  // Chained extends, e.g. `test.extend({}).extend({})`.
  if (object.type === 'CallExpression') {
    return isTestExtendCall(context, object)
  }

  if (object.type === 'Identifier') {
    // Base case: check if the identifier resolves to `test` directly
    // (e.g. `test.extend({})` or an aliased global like `it.extend({})`).
    const resolved = resolveToPlaywrightFn(context, object)
    if ((resolved?.original ?? resolved?.local) === 'test') {
      return true
    }

    // If it's a variable (e.g. `const myTest = test.extend({})`), follow
    // the variable back to its assigned value and check that instead.
    const dereferenced = dereference(context, object)
    if (dereferenced) {
      return isTestExtendCall(context, dereferenced)
    }
  }

  return false
}

function parse(
  context: Rule.RuleContext,
  node: ESTree.CallExpression,
): ParsedFnCall | string | null {
  const chain = new Chain(node, (call) => isTestExtendCall(context, call))
  if (!chain.nodes?.length) {
    return null
  }

  const [first, ...rest] = chain.nodes
  let resolved = resolveToPlaywrightFn(context, first)
  if (!resolved) {
    return null
  }

  let name = resolved.original ?? resolved.local
  const links = [name, ...rest.map((link) => getStringValue(link))]

  // If the head of the chain is not a known Playwright function, try to
  // dereference it to see if it's a variable set by test.extend().
  if (determinePlaywrightFnGroup(name) === 'unknown') {
    const dereferenced = dereference(context, first)
    if (dereferenced && isTestExtendCall(context, dereferenced)) {
      name = 'test'
      links[0] = 'test'
      resolved = { local: resolved.local, original: 'test' }
    }
  }

  // To support Playwright's convention of `test.describe`, `test.beforeEach`,
  // etc. we need to test the second link in the chain to find the true type.
  if (name === 'test' && links.length > 1) {
    const nextLinkName = links[1]
    const nextLinkGroup = determinePlaywrightFnGroup(nextLinkName)

    if (nextLinkGroup !== 'unknown') {
      name = nextLinkName
    }
  }

  if (name !== 'expect' && !VALID_CHAINS.has(links.join('.'))) {
    return null
  }

  const parsedFnCall: Omit<ParsedFnCall, 'group' | 'type'> = {
    head: { ...resolved, node: first },
    // every member node must have a member expression as their parent
    // in order to be part of the call chain we're parsing
    members: rest as KnownMemberExpressionProperty[],
    name,
  }

  const group = determinePlaywrightFnGroup(name)

  if (group === 'expect') {
    let stage: ExpectParseStage = chain.isLeaf(parsedFnCall.head.node) ? 'matchers' : 'modifiers'

    // If using `test.expect` style, the `rest` array will start with `expect`
    // and we need to remove it to ensure the chain accurately represents the
    // `expect` call chain.
    if (isIdentifier(rest[0], 'expect')) {
      stage = chain.isLeaf(rest[0]) ? 'matchers' : 'modifiers'
      parsedFnCall.members.shift()
    }

    const result = parseExpectCall(chain, parsedFnCall, stage)
    if (!result) {
      return null
    }

    // If the `expect` call chain is not valid, only report on the topmost node
    // since all members in the chain are likely to get flagged for some reason
    if (typeof result === 'string' && findTopMostCallExpression(node) !== node) {
      return null
    }

    if (result === 'matcher-not-found') {
      if ((node as NodeWithParent).parent?.type === 'MemberExpression') {
        return 'matcher-not-called'
      }
    }

    return result
  }

  // Check that every link in the chain except the last is a member expression
  if (
    chain.nodes
      .slice(0, chain.nodes.length - 1)
      .some((n) => (n as NodeWithParent).parent?.type !== 'MemberExpression')
  ) {
    return null
  }

  // Ensure that we're at the "top" of the function call chain otherwise when
  // parsing e.g. x().y.z(), we'll incorrectly find & parse "x()" even though
  // the full chain is not a valid Playwright function call chain
  const parent = (node as NodeWithParent).parent
  if (parent?.type === 'CallExpression' || parent?.type === 'MemberExpression') {
    return null
  }

  // If the call is a configuration hook. E.g., `test.skip(true)`, `test.use()`,
  // `test.describe.configure()`, etc.
  //
  // For `describe`, only treat as config when the last argument is not a
  // function. `test.describe(() => {...})` is a valid anonymous describe block
  // and should not be treated as a config call even though it only has 1 arg.
  let type: FnType = group
  if (name === 'describe') {
    if (!isFunction(node.arguments.at(-1))) {
      type = 'config'
    }
  } else if (name === 'test') {
    if (node.arguments.length < 2 || !isFunction(node.arguments.at(-1))) {
      type = 'config'
    }
  }

  return {
    ...parsedFnCall,
    group,
    type,
  }
}

const cache = new WeakMap<ESTree.CallExpression, ParsedFnCall | string | null>()

export function parseFnCallWithReason(
  context: Rule.RuleContext,
  node: ESTree.CallExpression,
): ParsedFnCall | string | null {
  if (cache.has(node)) {
    return cache.get(node)!
  }

  const call = parse(context, node)
  cache.set(node, call)

  return call
}

export function parseFnCall(
  context: Rule.RuleContext,
  node: ESTree.CallExpression,
): ParsedFnCall | null {
  const call = parseFnCallWithReason(context, node)
  return typeof call === 'string' ? null : call
}

export const isTypeOfFnCall = (
  context: Rule.RuleContext,
  node: ESTree.CallExpression,
  types: FnType[],
): boolean => {
  const call = parseFnCall(context, node)
  return call !== null && types.includes(call.type)
}
