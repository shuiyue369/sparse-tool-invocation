// Standalone smoke test for the query-entry plugin: no DSH runtime required.
import assert from 'node:assert/strict'
import { apply } from './entry.js'

const registrations = []
const restrictions = []
const loadedTools = []
let disposedLoads = 0

const answers = [
  '```json\n{"kind":"tool","name":"read","description":"Reads a UTF-8 text file and returns numbered lines.","keyArguments":"file_path (required), offset, limit"}\n```',
  'Here you go: {"kind":"skill","name":"office-xlsx","description":"Creates and edits Excel workbooks."}',
  '{"kind":"none","description":"No capability matches."}',
  'plain prose without json',
  '{"kind":"tool","name":"read","description":"Reads again."}',
  '{"kind":"tool","name":"read","description":"Missing definition."}',
]

const fakeDefinition = name => ({
  name,
  description: `${name} tool`,
  parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'string' }, render: () => [] },
  execute: async () => '',
})

const agent = {
  id: 'agent',
  ctx: {
    tools: {
      register(definition) {
        loadedTools.push(definition.name)
        return () => {
          disposedLoads += 1
        }
      },
    },
    effect(factory) {
      factory()
      return () => {}
    },
  },
}

let call = 0
const ctx = {
  effect(factory) {
    const dispose = factory()
    return dispose
  },
  on() {},
  logger: { info() {}, warn() {} },
  get(service) {
    if (service === 'agentPresets') {
      return {
        async acquireScope() {
          return { key: {}, [Symbol.asyncDispose]: async () => {} }
        },
      }
    }
    if (service === 'workingDirectory') {
      return { async ensure() { return '/workspace' } }
    }
    if (service === 'skills') {
      return {
        async get(name) {
          return { name, invocation: { modelInvocable: true }, content: '# Skill body' }
        },
      }
    }
    return undefined
  },
  tools: {
    register(definition) {
      registrations.push(definition)
      return () => {}
    },
    definitions() {
      return [{ name: 'team_task_create' }, { name: 'read' }]
    },
    restrict(filter) {
      restrictions.push(filter)
      return () => {}
    },
    get(name) {
      return name === 'read' || name === 'skill' ? fakeDefinition(name) : undefined
    },
  },
  subagents: {
    getProvider: () => ({}),
    async startActivation(spec) {
      assert.equal(spec.delivery, 'caller')
      assert.equal(spec.agentPreset, 'standard')
      assert.equal(spec.provider, 'spawn')
      assert.ok(spec.prompt[0].text.includes('REQUESTED CAPABILITY'))
      const text = answers[Math.min(call, answers.length - 1)]
      call += 1
      return {
        dispose: async () => {},
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text }] }),
      }
    },
  },
}

apply(ctx, { childPreset: 'standard' })

assert.equal(registrations.length, 1)
const tool = registrations[0]
assert.equal(tool.name, 'query')
assert.deepEqual(restrictions[0], { deny: ['team_task_create', 'read'] })

const signal = new AbortController().signal
const exec = { agent, signal }

const first = await tool.execute({ need: 'read a file' }, exec)
assert.deepEqual(first, {
  kind: 'tool',
  name: 'read',
  description: 'Reads a UTF-8 text file and returns numbered lines.',
  keyArguments: 'file_path (required), offset, limit',
  loaded: true,
  loadNote: '`read` is now loaded in this session: call it directly in your next step.',
  content: '',
})
assert.equal(loadedTools.at(-1), 'read')
assert.match(tool.output.render({}, first)[0].text, /Selected tool: `read`/)

const second = await tool.execute({ need: 'make an xlsx', kind: 'skill' }, exec)
assert.equal(second.kind, 'skill')
assert.equal(second.name, 'office-xlsx')
assert.equal(second.loaded, true)
assert.equal(second.content, '# Skill body')
assert.match(second.loadNote, /included below/)
assert.equal(loadedTools.length, 1)
assert.match(tool.output.render({}, second)[0].text, /<skill_content name="office-xlsx">/)

const third = await tool.execute({ need: 'impossible' }, exec)
assert.equal(third.kind, 'none')
assert.equal(third.loaded, false)

const fourth = await tool.execute({ need: 'anything' }, exec)
assert.equal(fourth.kind, 'text')
assert.equal(fourth.description, 'plain prose without json')
assert.equal(fourth.loaded, false)

const repeated = await tool.execute({ need: 'read again' }, exec)
assert.equal(repeated.loaded, true)
assert.equal(loadedTools.filter(name => name === 'read').length, 2)
assert.equal(disposedLoads, 1)

ctx.tools.get = () => undefined
const missing = await tool.execute({ need: 'missing' }, exec)
assert.equal(missing.loaded, false)
assert.match(missing.loadNote, /exposes no tool named `read`/)

await assert.rejects(() => tool.execute({ need: '' }, exec), /need must describe/)

console.log('query-entry smoke test: ok')
