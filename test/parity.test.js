/**
 * Contrast test against the OFFICIAL delegation tool.
 *
 * `lib/tool.js` is a deliberate clone of `@deepseek-ai/dsh-tool-subagent` plus
 * role files. A clone drifts, and drift here is silent: it shows up months later
 * as a worse error message or a schema that no longer matches, never as a test
 * failure. So the official tool is mounted on the same kind of stub host and both
 * are driven with the same fake child run — every contract-level output that is
 * MEANT to be identical is asserted identical, and the two deliberate differences
 * are pinned explicitly: the background render line names this plugin's tool, and
 * the output schema adds the budget-stop variant a `maxToolCalls` role can return.
 *
 * The official package is a devDependency. If it cannot be resolved the suite
 * skips with a reason rather than failing, so a checkout without it still runs.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, test } from 'node:test'
import { Config } from '../lib/config.js'
import { createRoleTool } from '../lib/tool.js'

let official
try {
  official = await import('@deepseek-ai/dsh-tool-subagent')
} catch {
  official = undefined
}
/** Version of the installed official tool, used to decide whether parity applies. */
let officialVersion
try {
  officialVersion = JSON.parse(readFileSync(createRequire(import.meta.url).resolve('@deepseek-ai/dsh-tool-subagent/package.json'), 'utf8')).version
} catch {
  officialVersion = undefined
}

const ROLE = {
  id: 'worker',
  displayName: 'worker',
  description: 'do the work',
  path: '/p/.dsh/roles/worker.md',
  source: 'project',
}
const PARENT_ROUTE = { provider: 'deepseek-official', model: 'deepseek-v4-flash' }

/** An agent shaped like the current Agent API for parent route inheritance. */
function parentAgent() {
  return {
    options: { ...PARENT_ROUTE },
    model: { current: () => ({ ...PARENT_ROUTE }) },
    session: { header: { cwd: '/p' }, requestHeader: () => ({ config: { ...PARENT_ROUTE } }) },
  }
}

function providerStub(inheritsParentContext, result) {
  return {
    name: 'spawn',
    capabilities: { agentOptions: true, outputSchema: true, depthLimit: true, toolFilter: true, persona: true },
    inheritsParentContext,
    continuable: true,
    start: async () => childRun(result),
  }
}

/** A child run that ends with `result`. */
function childRun(result, id = 'run-1') {
  return { id, result: Promise.resolve(result), dispose: async () => {} }
}

/** Mount the OFFICIAL tool on a stub host and return its definition. */
function officialDefinition(options = {}) {
  const provider = providerStub(options.inheritsParentContext === true, options.result)
  const registered = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    on: () => () => {},
    get: () => undefined,
    sessionProjections: { register() {} },
    tools: { register: (definition) => { registered.push(definition); return () => {} }, get: () => undefined },
    // 0.2.0's official tool reads `resolveMaxDepth(config.maxDepth)` while it
    // validates a provider; the stub answers "no depth limit to enforce", which
    // keeps the official tool's remaining checks on their pre-0.2.0 path.
    subagents: { getProvider: () => provider, start: provider.start, resolveMaxDepth: () => undefined },
  }
  official.apply(ctx, { provider: 'spawn' })
  assert.equal(registered.length, 1, 'the official tool did not register exactly one definition')
  return registered[0]
}

/** Mount THIS plugin's tool on the same shape of host. */
function roleDefinition(options = {}) {
  const provider = providerStub(options.inheritsParentContext === true, options.result)
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    get: () => undefined,
    tools: { getAll: () => [{ name: 'read' }] },
    subagents: {
      startActivation: async (spec) => {
        const run = await provider.start()
        return { childId: spec.childId, result: run.result, dispose: run.dispose }
      },
    },
  }
  const loader = { loadSync: () => ({ roles: [ROLE], diagnostics: [] }), projectRootFor: () => '/p' }
  return createRoleTool({ ctx, config: new Config({}), provider, loader })
}

const OFFICIAL_ARGS = { prompt: 'do it', description: 'do it' }
const ROLE_ARGS = { role: 'worker', prompt: 'do it', description: 'do it' }
const toolExec = () => ({ agent: parentAgent(), signal: new AbortController().signal })

/** The message of a rejection, or a failure if the promise resolved. */
async function rejectionMessage(promise) {
  let value
  try {
    value = await promise
  } catch (error) {
    return error.message
  }
  throw new Error(`expected a rejection, but the call resolved with ${JSON.stringify(value)}`)
}

describe('parity with the official delegation tool', {
  skip: official === undefined
    ? 'the official @deepseek-ai/dsh-tool-subagent is not installed'
    : officialVersion?.startsWith('0.2.1') === true || officialVersion?.startsWith('0.3') === true || officialVersion?.startsWith('0.4') === true
      ? 'DSH 0.2.1+ changed the official tool to fire-and-return activation names; this plugin deliberately keeps the wait-and-return contract, so byte parity no longer applies'
      : false,
}, () => {
  test('the output schema is the official one plus the pinned budget-stop variant', () => {
    const ours = roleDefinition().output.schema
    const theirs = officialDefinition().output.schema
    // A budgeted role can stop its child, which the official tool has no
    // counterpart for; that is the ONE schema addition, and the shared variants
    // must stay byte-identical.
    assert.equal(ours.oneOf.length, theirs.oneOf.length + 1)
    assert.deepEqual(ours.oneOf.slice(0, theirs.oneOf.length), theirs.oneOf)
    assert.deepEqual(ours.oneOf[theirs.oneOf.length], {
      type: 'object',
      additionalProperties: false,
      properties: {
        kind: { type: 'string', const: 'budget-exceeded' },
        status: { type: 'string', const: 'tool-call-budget-exceeded' },
        reason: { type: 'string', const: 'tool-call-budget' },
        role: { type: 'string' },
        used: { type: 'integer' },
        limit: { type: 'integer' },
        scope: { type: 'string' },
        mode: { type: 'string' },
        // The only OPTIONAL member: a stopped child may have produced no text.
        partialOutput: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['kind', 'status', 'reason', 'role', 'used', 'limit', 'scope', 'mode', 'note'],
    })
  })

  test('foreground output renders identically', () => {
    const value = { kind: 'foreground', runId: 'r', output: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }
    assert.deepEqual(
      roleDefinition().output.render(OFFICIAL_ARGS, value),
      officialDefinition().output.render(OFFICIAL_ARGS, value),
    )
  })

  test('continuable output renders identically', () => {
    const value = { kind: 'continuable', name: 's1' }
    assert.deepEqual(
      roleDefinition().output.render(OFFICIAL_ARGS, value),
      officialDefinition().output.render(OFFICIAL_ARGS, value),
    )
  })

  test('the background line is the ONE deliberate divergence, and it is pinned', () => {
    const value = { kind: 'background', jobId: 'j1' }
    const ours = roleDefinition().output.render(OFFICIAL_ARGS, value)[0].text
    const theirs = officialDefinition().output.render(OFFICIAL_ARGS, value)[0].text
    assert.equal(ours, 'started background subagent_role task j1')
    assert.equal(theirs, 'started background subagent job j1')
  })

  test('every non-completed stop reason yields the identical message', async () => {
    const cases = ['aborted', 'error', 'max-tokens', 'refusal', 'something-new']
    for (const stopReason of cases) {
      const result = {
        stopReason,
        diagnostic: 'adapter said no',
        output: [{ type: 'text', text: 'partial answer' }],
      }
      const ours = await rejectionMessage(roleDefinition({ result }).execute(ROLE_ARGS, toolExec()))
      const theirs = await rejectionMessage(officialDefinition({ result }).execute(OFFICIAL_ARGS, toolExec()))
      assert.equal(ours, theirs, `stop reason "${stopReason}" diverged from the official tool`)
    }
  })

  test('a fresh transport produces the identical prompt parameter description', () => {
    assert.equal(
      roleDefinition().parameters.properties.prompt.description,
      officialDefinition().parameters.properties.prompt.description,
    )
  })

  test('a fork transport produces the identical prompt parameter description', () => {
    assert.equal(
      roleDefinition({ inheritsParentContext: true }).parameters.properties.prompt.description,
      officialDefinition({ inheritsParentContext: true }).parameters.properties.prompt.description,
    )
    // …and it really is the fork wording, not the same string twice.
    assert.match(roleDefinition({ inheritsParentContext: true }).parameters.properties.prompt.description, /already sees this conversation/)
  })

  test('run_in_background is advertised identically for a one-shot row', () => {
    const ours = roleDefinition().parameters.properties.run_in_background
    const theirs = officialDefinition().parameters.properties.run_in_background
    // The official tool ships TWO wordings across release lines — the 0.2.0 line
    // and the desktop bundle say "Run as a background job … (collect with …)",
    // while the 0.1.5 line says "Whether to run as a background job …; collect
    // with …". A single pinned string cannot match both, so parity means: same
    // shape, and the plugin advertises ONE of the official texts. A THIRD wording
    // appearing upstream still reddens this test, which is the point of it.
    const OFFICIAL_WORDINGS = new Set([
      'Run as a background job and return its id (collect with job_output, stop with job_kill). Defaults to false.',
      'Whether to run as a background job and return its id. Defaults to false; collect with job_output or stop with job_kill.',
    ])
    assert.equal(ours.type, theirs.type)
    assert.ok(OFFICIAL_WORDINGS.has(theirs.description), `unrecognised official wording: ${theirs.description}`)
    assert.ok(OFFICIAL_WORDINGS.has(ours.description), `unrecognised plugin wording: ${ours.description}`)
  })

  test('both declare the same concurrency safety and no tool-level timeout', () => {
    assert.equal(roleDefinition().isConcurrencySafe(), officialDefinition().isConcurrencySafe())
    assert.equal(roleDefinition().timeoutMs, undefined)
    assert.equal(officialDefinition().timeoutMs, undefined)
  })
})
