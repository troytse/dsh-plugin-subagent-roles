/**
 * Remaining behavioural edges that the orchestration tests do not reach:
 * result rendering, disposal failures, the background job callback, and the
 * malformed-document branches of role parsing.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { Config } from '../lib/config.js'
import { createRoleLoader, parseRoleDocument } from '../lib/roles.js'
import { createRoleListTool, createRoleTool, readModelSelection, renderDelegationResult } from '../lib/tool.js'

const roots = []
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'subagent-roles-edges-'))
  roots.push(dir)
  return dir
}
after(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

const ROLE = {
  id: 'web-verifier',
  displayName: 'Web 验证者',
  description: 'verify pages',
  toolFilter: { allow: ['read'] },
  persona: '你是验证者。',
  path: '/p/.dsh/roles/web-verifier.md',
  source: 'project',
}

function toolFor(startBehaviour, options = {}) {
  const calls = { warnings: [], jobs: [], subscriptions: [] }
  const child = {
    ctx: {
      systemPrompt: { getSectionOrder: () => 1, section() {} },
      tools: { restrict() {} },
    },
  }
  const ctx = {
    logger: { info() {}, warn: (m) => calls.warnings.push(String(m)), error: (m) => calls.warnings.push(String(m)) },
    get: (name) => {
      if (name === 'jobs') return { start: (spec) => { calls.jobs.push(spec); return 'job-1' } }
      if (name === 'agents') return { get: () => child }
      return undefined
    },
    tools: { getAll: () => [{ name: 'read' }, { name: 'grep' }] },
    on: (name, listener) => {
      const entry = { name, listener }
      calls.subscriptions.push(entry)
      return () => {
        const at = calls.subscriptions.indexOf(entry)
        if (at >= 0) calls.subscriptions.splice(at, 1)
      }
    },
    effect: (run) => {
      run()
      return () => {}
    },
    subagents: {
      startActivation: async (spec) => {
        // Publish the child before the activation resolves, as the host does.
        for (const entry of [...calls.subscriptions]) {
          if (entry.name === 'subagent/start') entry.listener({ id: spec.childId })
        }
        return startBehaviour(spec)
      },
    },
  }
  const provider = { name: 'spawn', capabilities: { agentOptions: true, depthLimit: true }, continuable: true }
  const loader = { loadSync: () => ({ roles: [ROLE], diagnostics: [] }), projectRootFor: () => '/p' }
  return { definition: createRoleTool({ ctx, config: new Config(options.config ?? {}), provider, loader }), calls }
}

const exec = () => ({ agent: { session: { header: { cwd: '/p' } } }, signal: new AbortController().signal })
const args = { role: 'web-verifier', prompt: 'x', description: 'd' }

describe('result rendering', () => {
  test('renders every result kind', () => {
    assert.equal(renderDelegationResult({ kind: 'background', jobId: 'j1' }, 'subagent_role'), 'started background subagent_role task j1')
    assert.equal(renderDelegationResult({ kind: 'continuable', name: 's1' }, 'subagent_role'), 'started subagent s1')
    assert.equal(renderDelegationResult({ kind: 'foreground', runId: 'r', output: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }, 'subagent_role'), 'ab')
  })

  test('tolerates a missing or malformed output list', () => {
    assert.equal(renderDelegationResult({ kind: 'foreground', output: undefined }, 'x'), '')
    assert.equal(renderDelegationResult({ kind: 'foreground', output: [null, 'text'] }, 'x'), '')
  })
})

describe('disposal handling', () => {
  test('a dispose failure surfaces instead of being swallowed', async () => {
    const { definition } = toolFor(async () => ({
      childId: 'r1',
      result: Promise.resolve({ stopReason: 'completed', output: [] }),
      dispose: async () => { throw new Error('dispose exploded') },
    }))
    await assert.rejects(definition.execute(args, exec()), /dispose exploded/)
  })

  test('a run failure plus a dispose failure aggregates both', async () => {
    const { definition } = toolFor(async () => ({
      childId: 'r2',
      result: Promise.resolve({ stopReason: 'error', output: [] }),
      dispose: async () => { throw new Error('dispose exploded') },
    }))
    await assert.rejects(definition.execute(args, exec()), (error) => {
      assert.ok(error instanceof AggregateError)
      assert.match(String(error.message), /dispose failed/)
      return true
    })
  })
})

describe('background job callback', () => {
  test('a failed start settles the job as failed', async () => {
    const { definition, calls } = toolFor(async () => { throw new Error('start blew up') })
    await definition.execute({ ...args, run_in_background: true }, exec())
    const settled = await calls.jobs[0].run().done
    assert.deepEqual(settled, { status: 'failed', detail: 'Error: start blew up' })
  })

  test('a cancelled job reports killed', async () => {
    // The real registry rejects a start whose signal aborts; the fake must too,
    // otherwise the job callback would wait forever.
    const abortAware = (spec) => new Promise((_resolve, reject) => {
      if (spec.signal.aborted) reject(new Error('aborted'))
      else spec.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    const { definition, calls } = toolFor(abortAware)
    await definition.execute({ ...args, run_in_background: true }, exec())
    const job = calls.jobs[0].run()
    job.cancel('stop')
    const settled = await job.done
    assert.deepEqual(settled, { status: 'killed' })
  })

  test('a completed job resolves the run', async () => {
    const { definition, calls } = toolFor(async () => ({
      childId: 'bg',
      result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
      dispose: async () => {},
    }))
    await definition.execute({ ...args, run_in_background: true }, exec())
    const settled = await calls.jobs[0].run().done
    // The plugin's own activation settle normalizes the result; the job outcome
    // carries the child's final text under `result`.
    assert.equal(settled.status, 'completed')
    assert.equal(settled.result ?? settled.output, 'done')
  })
})

describe('continuable capability', () => {
  test('a provider without continuable refuses continuable mode', async () => {
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      get: () => undefined,
      tools: { getAll: () => [{ name: 'read' }] },
      subagents: { start: async () => { throw new Error('unused') }, startContinuable: async () => ({ childId: 'c' }) },
    }
    const provider = { name: 'spawn', capabilities: { persona: true, toolFilter: true } }
    const loader = { loadSync: () => ({ roles: [ROLE], diagnostics: [] }) }
    const definition = createRoleTool({ ctx, config: new Config({ backgroundMode: 'continuable' }), provider, loader })
    await assert.rejects(definition.execute(args, exec()), /does not support backgroundMode: continuable/)
  })
})

describe('model selection seam', () => {
  const ctxWith = (selection) => ({ get: (name) => (name === 'subagentModelSelection' ? selection : undefined) })

  test('a missing service, a throwing getter, and a non-object service all mean "no constraint"', () => {
    assert.deepEqual(readModelSelection({ get: () => undefined }), { sectionPresent: false, allowedRoutes: undefined })
    assert.deepEqual(readModelSelection({ get: () => { throw new Error('unknown namespace') } }), { sectionPresent: false, allowedRoutes: undefined })
    assert.deepEqual(readModelSelection(ctxWith('nope')), { sectionPresent: false, allowedRoutes: undefined })
  })

  test('the service route list is normalized and only constrains when usable', () => {
    const entries = [{ provider: 'p', model: 'm' }, { provider: 'p' }, null]
    assert.equal(readModelSelection(ctxWith({ allowedRoutes: () => undefined })).allowedRoutes, undefined)
    assert.equal(readModelSelection(ctxWith({ allowedRoutes: () => entries })).allowedRoutes.length, 1)
    assert.equal(readModelSelection(ctxWith({ allowedRoutes: () => [] })).allowedRoutes, undefined)
    assert.equal(readModelSelection(ctxWith({ allowedRoutes: () => { throw new Error('bad settings') } })).allowedRoutes, undefined)
  })
})

describe('diagnostic tool: gaps', () => {
  test('a role with no policy, no persona and no route is described as such', async () => {
    const bare = { id: 'bare', displayName: 'bare', description: 'd', path: '/p/.dsh/roles/bare.md', source: 'global' }
    const ctx = {
      logger: { info() {}, warn() {}, error() {} },
      get: () => undefined,
      tools: { getAll: () => [{ name: 'read' }] },
      subagents: {},
    }
    const loader = { loadSync: () => ({ roles: [bare], diagnostics: [] }), projectRootFor: () => '/p' }
    const definition = createRoleListTool({ ctx, config: new Config({}), loader })
    const text = await definition.execute({}, exec())
    assert.match(text, /- bare \[global\] \(inherits parent\)/)
    assert.match(text, /persona: \(none\)/)
    assert.match(text, /tool policy: \(none — inherits every visible tool\)/)
  })

  test('the loader project root is reported when there is no cwd', async () => {
    const ctx = { logger: { info() {}, warn() {}, error() {} }, get: () => undefined, tools: { getAll: () => [] }, subagents: {} }
    const loader = { loadSync: () => ({ roles: [], diagnostics: [] }), projectRootFor: () => undefined }
    const definition = createRoleListTool({ ctx, config: new Config({}), loader })
    const text = await definition.execute({}, { agent: undefined, signal: new AbortController().signal })
    assert.match(text, /cwd: \(none\)/)
    assert.match(text, /projectRoot: \(none\)/)
    assert.match(text, /roles: 0/)
  })
})

describe('malformed role documents', () => {
  const cases = [
    ['invalid YAML', '---\ndescription: [unclosed\n---\np', /not valid YAML/],
    ['frontmatter is a list', '---\n- a\n- b\n---\np', /must be a YAML mapping/],
    ['toolFilter is a string', '---\ndescription: d\ntoolFilter: nope\n---\np', /must be an object/],
    ['toolFilter unknown key', '---\ndescription: d\ntoolFilter:\n  only: [read]\n---\np', /not supported/],
    ['blank displayName', '---\ndescription: d\ndisplayName: "  "\n---\np', /`displayName` must be a non-empty string/],
    ['blank whenToUse', '---\ndescription: d\nwhenToUse: ""\n---\np', /`whenToUse` must be a non-empty string/],
    ['blank reasoningEffort', '---\ndescription: d\nreasoningEffort: " "\n---\np', /`reasoningEffort` must be a non-empty string/],
    ['empty frontmatter block', '---\n---\np', /`description` is required/],
  ]
  for (const [name, raw, pattern] of cases) {
    test(`refuses ${name}`, () => {
      assert.match(parseRoleDocument('worker', raw).error, pattern)
    })
  }

  test('an unreadable role directory is treated as empty, not fatal', () => {
    const project = sandbox()
    mkdirSync(join(project, '.git'), { recursive: true })
    // A FILE where the roles directory would be: readdir must fail softly.
    writeFileSync(join(project, '.dsh'), 'not a directory')
    const loader = createRoleLoader({ dshHome: sandbox() })
    const { roles, diagnostics } = loader.loadSync(project)
    assert.deepEqual(roles, [])
    assert.deepEqual(diagnostics, [])
  })

  test('an unreadable role file is reported and skipped', () => {
    const project = sandbox()
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(project, '.dsh', 'roles'), { recursive: true })
    const loader = createRoleLoader({ dshHome: sandbox() })
    // A dangling symlink: stat fails, so the file is diagnosed rather than read.
    const link = join(project, '.dsh', 'roles', 'ghost.md')
    symlinkSync(join(project, 'missing-target.md'), link)
    const { roles, diagnostics } = loader.loadSync(project)
    assert.deepEqual(roles, [])
    assert.equal(diagnostics.length, 1)
    assert.match(diagnostics[0].reason, /cannot stat role file/)
  })

  test('a role file that is a symlink to a FIFO is refused instead of hanging', () => {
    // readFileSync on a FIFO blocks until a writer appears — synchronously, inside
    // prompt assembly, with no timeout that can break it. The type guard is the
    // only thing standing between a cloned repository and a frozen host.
    const project = sandbox()
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(project, '.dsh', 'roles'), { recursive: true })
    const fifo = join(sandbox(), 'pipe')
    try {
      execFileSync('mkfifo', [fifo])
    } catch {
      return // no mkfifo here; the directory case below covers the same guard
    }
    symlinkSync(fifo, join(project, '.dsh', 'roles', 'hang.md'))
    const loader = createRoleLoader({ dshHome: sandbox() })
    const { roles, diagnostics } = loader.loadSync(project)
    assert.deepEqual(roles, [])
    assert.equal(diagnostics.length, 1)
    assert.match(diagnostics[0].reason, /not a regular file/)
  })

  test('a role path that resolves to a directory is refused by type', () => {
    const project = sandbox()
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(project, '.dsh', 'roles', 'inner.md'), { recursive: true })
    symlinkSync(join(project, '.dsh', 'roles', 'inner.md'), join(project, '.dsh', 'roles', 'link.md'))
    const loader = createRoleLoader({ dshHome: sandbox() })
    const { roles, diagnostics } = loader.loadSync(project)
    // The real directory is not listed; only the symlink is, and it is refused.
    assert.deepEqual(roles, [])
    assert.equal(diagnostics.length, 1)
    assert.match(diagnostics[0].reason, /not a regular file \(directory\)/)
  })

  test('an oversized role file is refused before it is read', () => {
    const project = sandbox()
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(project, '.dsh', 'roles'), { recursive: true })
    writeFileSync(join(project, '.dsh', 'roles', 'huge.md'), `---\ndescription: d\n---\n${'A'.repeat(1024 * 1024)}`)
    const loader = createRoleLoader({ dshHome: sandbox(), maxBodyBytes: 64 })
    const { roles, diagnostics } = loader.loadSync(project)
    assert.deepEqual(roles, [])
    assert.equal(diagnostics.length, 1)
    assert.match(diagnostics[0].reason, /role file is \d+ bytes, over the 64-byte persona limit/)
    // A size diagnostic, NOT a parsed-body one: the file never reached the reader.
    assert.doesNotMatch(diagnostics[0].reason, /persona body is/)
  })

  test('a large frontmatter still fits inside the read allowance', () => {
    const project = sandbox()
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(project, '.dsh', 'roles'), { recursive: true })
    const padding = Array.from({ length: 400 }, (_, index) => `# ${index} ${'x'.repeat(60)}`).join('\n')
    writeFileSync(join(project, '.dsh', 'roles', 'ok.md'), `---\ndescription: d\n---\n${padding}`)
    const loader = createRoleLoader({ dshHome: sandbox(), maxBodyBytes: 1024 * 1024 })
    const { roles, diagnostics } = loader.loadSync(project)
    assert.deepEqual(diagnostics, [])
    assert.equal(roles.length, 1)
  })
})
