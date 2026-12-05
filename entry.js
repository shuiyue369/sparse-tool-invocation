/**
 * query-entry — the single model-facing entry of the 「查询模式」 preset.
 *
 * WHAT IT DOES
 * ------------
 * The mode mounts no capability of its own besides this plugin: it registers
 * exactly one tool, `query`, and hides every Host-global tool from the preset's
 * scope. A model in this mode starts with a one-tool catalog and no skill
 * catalog.
 *
 * CALLING `query` starts an independent child agent under the `standard` preset
 * (configurable), which DOES see the complete tool catalog and the complete
 * skill catalog. The child selects one match and replies with its exact name,
 * what it does, and its key arguments. This tool returns that answer AND loads
 * the selected capability into the calling agent's own scope:
 *
 * - a tool selection registers the selected `ToolDefinition` (resolved from the
 *   selector preset's scope) as an agent-scoped tool, so the caller can call it
 *   directly in its next step;
 * - a skill selection registers that preset's `skill` tool, so the caller can
 *   call `skill(name)` and read the full instructions.
 *
 * Loading is per agent and survives for that agent's lifetime; selecting the
 * same name again replaces the earlier registration. Nothing is registered
 * until a query selects it, so an agent that only browses capabilities keeps
 * the one-tool catalog.
 *
 * WHY THE RESTRICTION IS TOPPED UP
 * --------------------------------
 * `ctx.tools.restrict({ deny })` can only name global tools that already exist
 * when it runs. The preset is activated eagerly at boot, possibly before every
 * Host tool row has registered, so the plugin re-scans the global view on
 * `tools/change` and appends a restriction for newly appeared names. Scoped
 * registrations (this mode's `query` and any loaded tool) are never affected
 * by a restriction.
 */

/** Plugin name shown in load diagnostics. */
export const name = 'query-entry'

/** Services that must be present before this row activates. */
export const inject = ['tools', 'subagents', 'agentPresets']

/** The longest selector answer retained in a tool result. */
const MAX_ANSWER_CHARS = 4000

/** The longest skill body returned in one tool result. */
const MAX_SKILL_CHARS = 32000

/** Disposers for the tools this plugin loaded into each agent scope. */
const loadedIntoAgents = new WeakMap()

/**
 * @param {string | undefined} value - a configured or caller-supplied string.
 * @returns the trimmed value, or undefined when empty.
 */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * @param {unknown} error - a caught value.
 * @returns its message, or a string form.
 */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Join the text blocks of a child's final assistant message.
 * @param {readonly unknown[]} blocks - content blocks from `SubagentResult.output`.
 * @returns the plain text, trimmed.
 */
function textOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block !== null && typeof block === 'object'
      && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Cut a value to the retained length with an explicit ellipsis.
 * @param {string} value - the text to bound.
 * @param {number} limit - maximum characters.
 * @returns the bounded text.
 */
function cut(value, limit) {
  const text = String(value ?? '').trim()
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`
}

/**
 * Find the JSON object in a selector answer, tolerating prose and code fences.
 * @param {string} text - the child's final answer.
 * @returns the parsed object, or undefined when no object parses.
 */
function extractJson(text) {
  let body = String(text ?? '').trim()
  const fence = body.match(/```[A-Za-z0-9_-]*\s*([\s\S]*?)```/)
  if (fence !== null) body = fence[1].trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return undefined
  try {
    const value = JSON.parse(body.slice(start, end + 1))
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Normalize the selector's answer into the tool's canonical output value.
 * @param {string} text - the child's final answer.
 * @returns {{ kind: string, name: string, description: string, keyArguments: string }} the canonical value.
 */
function interpret(text) {
  const parsed = extractJson(text)
  if (parsed !== undefined) {
    const rawKind = parsed.kind
    if (rawKind === 'tool' || rawKind === 'skill') {
      const selectedName = String(parsed.name ?? '').trim()
      const description = String(parsed.description ?? '').trim()
      if (selectedName !== '' && description !== '') {
        return {
          kind: rawKind,
          name: selectedName,
          description: cut(description, MAX_ANSWER_CHARS),
          keyArguments: cut(String(parsed.keyArguments ?? parsed.arguments ?? ''), MAX_ANSWER_CHARS),
        }
      }
    }
    if (rawKind === 'none') {
      return {
        kind: 'none',
        name: '',
        description: cut(String(parsed.description ?? parsed.reason ?? 'No single tool or skill matches this need.'), MAX_ANSWER_CHARS),
        keyArguments: '',
      }
    }
  }
  return { kind: 'text', name: '', description: cut(text, MAX_ANSWER_CHARS), keyArguments: '' }
}

/**
 * Register one tool definition in the calling agent's scope, replacing any
 * earlier registration of the same name for that agent.
 * @param {{ ctx?: object }} agent - the calling agent; its `ctx` carries the tool service.
 * @param {string} loadName - the model-facing tool name.
 * @param {object} definition - the definition resolved from the selector preset's scope.
 */
function registerIntoAgent(agent, loadName, definition) {
  const host = agent?.ctx
  if (host === undefined || typeof host.effect !== 'function') {
    throw new Error('the calling agent has no scoped context')
  }
  const tools = host.tools
  if (tools === undefined || typeof tools.register !== 'function') {
    throw new Error('the calling agent has no tool registry')
  }
  let loaded = loadedIntoAgents.get(agent)
  if (loaded === undefined) {
    loaded = new Map()
    loadedIntoAgents.set(agent, loaded)
  }
  const previous = loaded.get(loadName)
  if (previous !== undefined) {
    previous()
    loaded.delete(loadName)
  }
  const dispose = tools.register(definition)
  loaded.set(loadName, dispose)
  host.effect(() => () => {
    if (loaded.get(loadName) === dispose) loaded.delete(loadName)
  })
}

/**
 * Load one skill's full instructions through the selector preset's scope.
 *
 * The skill registry is scope-layered: a provider registered by the selector
 * preset is not visible from the calling agent's scope. Installing the
 * `skill` tool there would therefore look up the name in the wrong layer and
 * report it unknown. Reading the body with the selector preset's `ScopeKey`
 * keeps the lookup and the delivered instructions aligned.
 * @param {object} ctx - this plugin's context.
 * @param {string} name - the selected skill name.
 * @param {object} scopeKey - the selector preset's scope key.
 * @param {{ ctx?: object }} agent - the calling agent.
 * @param {AbortSignal} signal - the tool call's cancellation.
 * @returns {Promise<{ loaded: boolean, content: string, loadNote: string }>} the load outcome.
 */
async function loadSkill(ctx, name, scopeKey, agent, signal) {
  const skills = ctx.get('skills')
  if (skills === undefined) {
    return { loaded: false, content: '', loadNote: 'It was not loaded: the skills service is unavailable.' }
  }
  let cwd
  const workingDirectory = ctx.get('workingDirectory')
  if (workingDirectory !== undefined) {
    try {
      cwd = await workingDirectory.ensure(agent, signal)
    } catch (error) {
      return { loaded: false, content: '', loadNote: `It was not loaded: ${messageOf(error)}.` }
    }
  }
  let skill
  try {
    skill = await skills.get(name, {
      ...cwd === undefined ? {} : { cwd },
      signal,
      scope: scopeKey,
    })
  } catch (error) {
    return { loaded: false, content: '', loadNote: `It was not loaded: ${messageOf(error)}.` }
  }
  if (skill === undefined) {
    return { loaded: false, content: '', loadNote: `It was not loaded: the selector preset does not expose skill \`${name}\`.` }
  }
  if (skill.invocation?.modelInvocable === false) {
    return { loaded: false, content: '', loadNote: `It was not loaded: skill \`${name}\` is not available for model invocation.` }
  }
  const truncated = skill.content.length > MAX_SKILL_CHARS
  return {
    loaded: true,
    content: cut(skill.content, MAX_SKILL_CHARS),
    loadNote: `The full instructions of \`${name}\` are included below; follow them.`
      + (truncated ? ` (Truncated to ${MAX_SKILL_CHARS} characters.)` : ''),
  }
}

/**
 * Load the selected capability for the calling agent.
 * @param {object} ctx - this plugin's preset-scoped context.
 * @param {{ ctx?: object }} agent - the calling agent.
 * @param {{ kind: string, name: string }} selection - the normalized selection.
 * @param {string | undefined} childPreset - preset whose scope supplies the definition.
 * @param {string} toolName - this plugin's own tool name, never loaded again.
 * @param {AbortSignal} signal - the tool call's cancellation.
 * @returns {Promise<{ loaded: boolean, content: string, loadNote: string }>} the load outcome.
 */
async function loadSelection(ctx, agent, selection, childPreset, toolName, signal) {
  if (selection.kind !== 'tool' && selection.kind !== 'skill') {
    return { loaded: false, content: '', loadNote: '' }
  }
  if (selection.kind === 'tool' && selection.name === toolName) {
    return {
      loaded: false,
      content: '',
      loadNote: `\`${toolName}\` is already this mode's entry tool; no extra load is needed.`,
    }
  }
  if (childPreset === undefined) {
    return { loaded: false, content: '', loadNote: 'It was not loaded: no selector preset is configured (set childPreset).' }
  }
  const presets = ctx.get('agentPresets')
  if (presets === undefined) {
    return { loaded: false, content: '', loadNote: 'It was not loaded: the agent-presets service is unavailable.' }
  }

  let lease
  try {
    lease = await presets.acquireScope(childPreset)
  } catch (error) {
    return {
      loaded: false,
      content: '',
      loadNote: `It was not loaded: the "${childPreset}" preset could not be mounted (${messageOf(error)}).`,
    }
  }
  try {
    if (selection.kind === 'skill') {
      return await loadSkill(ctx, selection.name, lease.key, agent, signal)
    }
    const definition = ctx.tools.get(selection.name, lease.key)
    if (definition === undefined) {
      return {
        loaded: false,
        content: '',
        loadNote: `It was not loaded: the "${childPreset}" preset exposes no tool named \`${selection.name}\`.`,
      }
    }
    try {
      registerIntoAgent(agent, selection.name, definition)
    } catch (error) {
      return { loaded: false, content: '', loadNote: `It was not loaded: ${messageOf(error)}.` }
    }
    return {
      loaded: true,
      content: '',
      loadNote: `\`${selection.name}\` is now loaded in this session: call it directly in your next step.`,
    }
  } finally {
    try {
      await lease[Symbol.asyncDispose]?.()
    } catch {
      // A lease disposal failure must not replace the selector's answer.
    }
  }
}

/**
 * Render the canonical value as the model-facing tool result.
 * @param {{ kind: string, name: string, description: string, keyArguments: string, content: string, loadNote: string }} value - the canonical value.
 * @returns the result text.
 */
function renderResult(value) {
  const lines = []
  if (value.kind === 'tool') {
    lines.push(`Selected tool: \`${value.name}\``, value.description)
    if (value.keyArguments !== '') lines.push(`Key arguments: ${value.keyArguments}`)
  } else if (value.kind === 'skill') {
    lines.push(`Selected skill: \`${value.name}\``, value.description)
    if (value.keyArguments !== '') lines.push(`Key arguments: ${value.keyArguments}`)
  } else if (value.kind === 'none') {
    lines.push(`No matching tool or skill: ${value.description}`)
  } else {
    lines.push(value.description)
  }
  if (value.loadNote !== '') lines.push('', value.loadNote)
  if (value.content !== '') {
    lines.push('', `<skill_content name="${value.name}">`, value.content, '</skill_content>')
  }
  return lines.join('\n')
}

/**
 * Build the child selector's task prompt.
 * @param {string} need - the requested capability.
 * @param {'auto' | 'tool' | 'skill'} kind - requested catalog filter.
 * @returns the standalone prompt.
 */
function buildPrompt(need, kind) {
  const scope = kind === 'tool'
    ? 'Consider only tools; do not return a skill.'
    : kind === 'skill'
      ? 'Consider only skills; do not return a tool.'
      : 'Consider both tools and skills.'
  return [
    'You are the capability selector for another DSH agent. That agent starts with only the `query` tool and no skill catalog; it cannot read files, run commands, browse, or execute tasks until a match is loaded for it. You can see this Harness\'s complete tool catalog and its complete skill catalog.',
    '',
    'REQUESTED CAPABILITY',
    need,
    '',
    'SCOPE',
    scope,
    '',
    'RULES',
    '- Select exactly one capability: the single tool or skill that best satisfies the request.',
    '- Prefer a tool when the request is an operation an agent performs directly. Prefer a skill when the request is a task-specific procedure, workflow, or instruction set the agent should follow.',
    '- Use the exact registered tool or skill name. Never invent, translate, shorten, or pluralize a name.',
    '- Select from the catalogs you can already see. Do not call any tool, do not ask the user, do not read files, and do not execute the task.',
    '- If no single capability matches, return kind "none" with a short reason.',
    '',
    'OUTPUT',
    'Reply with exactly one JSON object and no other text, no code fence:',
    '{"kind":"tool"|"skill"|"none","name":"<exact registered name>","description":"<what it does and when to use it, one or two sentences, in the language of the request>","keyArguments":"<the arguments that matter and what they mean; empty string when the capability takes none>"}',
  ].join('\n')
}

/**
 * Register the single query tool and mask every Host-global tool in this
 * preset's scope.
 * @param {object} ctx - the preset-scoped Cordis context.
 * @param {{ toolName?: string, childPreset?: string, provider?: string }} [config] - row configuration.
 */
export function apply(ctx, config = {}) {
  const toolName = nonEmpty(config.toolName) ?? 'query'
  const childPreset = nonEmpty(config.childPreset)
  const provider = nonEmpty(config.provider) ?? 'spawn'

  const definition = {
    name: toolName,
    description:
      'The single entry point to this Harness\'s capabilities. Describe what the user needs; '
      + 'a subagent that can see every tool and every skill selects the single best match, '
      + 'returns its exact name and function, and loads it for this session: a tool becomes '
      + 'callable in your next step, and a skill\'s full instructions are returned in this '
      + 'result. Use it whenever a needed capability is not loaded yet.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        need: {
          type: 'string',
          description:
            'The capability the user needs, concretely: the operation, its input, the expected '
            + 'output, and any constraints. Describe the task, not a suspected tool name. '
            + 'Example: "edit a UTF-8 text file in the workspace by replacing one exact line".',
        },
        kind: {
          type: 'string',
          enum: ['auto', 'tool', 'skill'],
          default: 'auto',
          description: 'Limit the search to tools, skills, or both (default auto).',
        },
      },
      required: ['need'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
          keyArguments: { type: 'string' },
          loaded: { type: 'boolean' },
          loadNote: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['kind', 'name', 'description', 'keyArguments', 'loaded', 'loadNote', 'content'],
      },
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
    },
    timeoutMs: 300000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent
      if (parent === undefined) {
        throw new Error('query requires a calling agent')
      }
      const need = nonEmpty(args?.need)
      if (need === undefined) {
        throw new Error('need must describe the capability to find')
      }
      const kind = args?.kind === 'tool' || args?.kind === 'skill' ? args.kind : 'auto'
      if (ctx.subagents.getProvider(provider) === undefined) {
        throw new Error(`the "${provider}" subagent provider is not available in this profile`)
      }

      exec.signal.throwIfAborted()
      const activation = await ctx.subagents.startActivation({
        provider,
        label: 'capability query',
        prompt: [{ type: 'text', text: buildPrompt(need, kind) }],
        parent,
        signal: exec.signal,
        delivery: 'caller',
        ...childPreset === undefined ? {} : { agentPreset: childPreset },
      })

      const onAbort = () => {
        void activation.dispose().catch(() => {})
      }
      exec.signal.addEventListener('abort', onAbort, { once: true })
      let result
      try {
        result = await activation.result
      } finally {
        exec.signal.removeEventListener('abort', onAbort)
      }

      const diagnostic = typeof result.diagnostic === 'string' && result.diagnostic.trim() !== ''
        ? `: ${result.diagnostic.trim()}`
        : ''
      if (result.stopReason !== 'completed') {
        throw new Error(`the capability selector ended with ${result.stopReason}${diagnostic}`)
      }
      const answer = textOf(result.output)
      if (answer === '') {
        throw new Error('the capability selector returned no answer')
      }

      const selection = interpret(answer)
      const loaded = await loadSelection(ctx, parent, selection, childPreset, toolName, exec.signal)
      return { ...selection, ...loaded }
    },
  }

  ctx.effect(() => ctx.tools.register(definition), 'query-entry: tool registration')

  // Mask the Host-global tools so this preset's catalog contains only `query`.
  // Names must be global when `restrict()` runs, so record them before the call:
  // a synchronous `tools/change` emission during `restrict()` must not re-enter
  // with the same names still absent from the set.
  const masked = new Set()
  const maskGlobals = () => {
    let globals
    try {
      globals = ctx.tools.definitions().map(entry => entry.name)
    } catch {
      return
    }
    const fresh = globals.filter(globalName => globalName !== toolName && !masked.has(globalName))
    if (fresh.length === 0) return
    for (const globalName of fresh) masked.add(globalName)
    try {
      ctx.effect(() => ctx.tools.restrict({ deny: fresh }), 'query-entry: global tool mask')
    } catch (error) {
      for (const globalName of fresh) masked.delete(globalName)
      ctx.logger?.warn?.(`query-entry: could not mask global tools [${fresh.join(', ')}]: ${messageOf(error)}`)
    }
  }
  maskGlobals()
  ctx.on('tools/change', maskGlobals)

  ctx.logger?.info?.(`query-entry: preset "查询模式" exposes only "${toolName}" (child preset: ${childPreset ?? 'parent composition'})`)
}
