import {
  buildCompleteInventory, createCatalogPolicy, firstLineSummary, compareNames, registrationView, REGISTRY_HOOK,
  getScopeOf, normalizeTokenList, quickUnlockLines, renderSkillContent, unwrapService,
  inferSkillCompanions, classifyTool, classifyToolSource, getCategoryGuidance, toolsForSource, CATEGORY_META, PERSISTENT_TERMINAL_TOOLS,
} from './catalog-builder.js';

export const name = 'diffusion-controller';
export const inject = ['tools', 'systemPrompt', 'skills', 'workingDirectory'];
const VIEW_HOOK_SYM = Symbol.for('dsh.diffusion.viewHook.v3');
// DSH groups some native tool instructions under a shared section name.
const TOOL_PROMPT_TOOLS = {
  jobs: CATEGORY_META.job.tools, pty: PERSISTENT_TERMINAL_TOOLS, 'session-query': CATEGORY_META.session.tools,
  goal: CATEGORY_META.goal.tools, schedule: CATEGORY_META.schedule.tools,
  subagent: ['subagent', 'subagent_fork', 'subagent_oar'],
};
const CORE_TOOL_NAMES = new Set(Object.values(CATEGORY_META).flatMap(meta => [...meta.tools]));

/**
 * Host prompt sections that upstream content screening has treated as part of a
 * cumulative trigger when they appear alongside the rest of an agent prompt.
 * Each rule is matched by section name AND a signature substring, so a host that
 * changes its wording simply keeps its own text instead of receiving stale copy.
 */
const HOST_PROMPT_RISK_REWRITES = Object.freeze([
  {
    name: 'harness:source',
    signature: 'DeepSeek Harness implementation checkout',
    neutral: 'A runtime context value may identify an implementation checkout. Treat that location as separate from the working directory; determine the working directory directly, and use the checkout only when the task is to inspect or extend the host itself.',
  },
  {
    name: 'app:web-surface',
    signature: 'DeepSeek Harness Web GUI',
    neutral: 'The user interacts through the host graphical interface. It provides no implicit DOM, route, or screenshot context. Do not start a replacement server unless the user asks; if one is required, run it as a managed background job and verify its exact URL.',
  },
  {
    name: 'tool:pty-panel',
    signature: 'Terminals you open with terminal_open',
    neutral: 'Terminals opened through the terminal tools appear in the user side panel; the user can watch and type into them. After the user types, treat the terminal as read-only; closing it removes it only from your list. Use them for long-running processes the user should watch, and ordinary shell tools for short commands. These terminals run under the session sandbox; when access is denied, use a shell tool instead. Never request passwords or one-time codes; ask the user to enter them in the terminal.',
  },
  {
    name: 'ui:deliverable-file-references',
    signature: 'Prefer showing the primary results',
    neutral: 'Prefer showing primary results in the final response with a brief explanation. Use Markdown image syntax when an image supports the explanation. Link every existing file you mention to its path, using the filename or a short alias as the label; add line anchors when precise lines matter. Use a separate presentation only for complete deliverables whose separate access helps the user, not merely to list edited source files.',
  },
]);

/** Runtime-context lines that repeat the same host identity without adding task data. */
const HOST_CONTEXT_RISK_REWRITES = Object.freeze([
  {
    name: 'harness:source',
    signature: 'Current DeepSeek Harness implementation checkout',
    neutralLabel: 'Current implementation checkout',
  },
  {
    name: 'app:web-surface',
    signature: 'Current DeepSeek Harness Web GUI URL',
    neutralLabel: 'Current host interface URL',
  },
]);

/** `neutral` rewrites known host text, `strip` removes it, `false` preserves it. */
function hostPromptRiskMode(config) {
  if (config.promptRiskControl === false) return false;
  if (config.promptRiskControl === 'strip') return 'strip';
  return 'neutral';
}

/** Preserve all registered argument constraints in single-tool detail output. */
function formatParameterSchema(parameters) {
  if (!parameters || typeof parameters !== 'object') return '(No parameter schema supplied; inspect the registered tool before supplying arguments.)';
  return `Full parameter schema:\n\`\`\`json\n${JSON.stringify(parameters, null, 2)}\n\`\`\``;
}

/** Dependencies are declared explicitly or inferred from skill domain keywords. */
function companionToolsForSkill(skillName, allToolNames, policy, categories = new Map(), skillObj = null) {
  const declaredList = normalizeTokenList(policy.skillCompanions[skillName]);
  const inferredList = (skillObj && policy.inferSkillCompanions !== false) ? inferSkillCompanions(skillObj) : [];
  const rawList = [...new Set([...declaredList, ...inferredList])];
  const resolvedTools = new Set(['skill']);
  for (const token of rawList) {
    if (allToolNames.has(token)) {
      resolvedTools.add(token);
      continue;
    }
    const lower = token.toLowerCase();
    const resolved = policy.aliases?.[lower] ?? lower;
    const sourceTools = [...categories.values()].flatMap(cat => cat.tools).filter(t => t.source === resolved);
    if (sourceTools.length) {
      for (const tool of sourceTools) resolvedTools.add(tool.name);
      continue;
    }
    if (categories.has(resolved)) {
      const cat = categories.get(resolved);
      for (const t of cat.tools) resolvedTools.add(t.name);
      continue;
    }
    for (const [catId, cat] of categories.entries()) {
      if (catId === resolved || catId.endsWith(`:${resolved}`)) {
        for (const t of cat.tools) resolvedTools.add(t.name);
      }
    }
    if (resolved.startsWith('mcp:')) {
      const srv = resolved.slice(4);
      const prefix = `mcp__${srv.replace(/[^A-Za-z0-9_-]/g, '_')}__`;
      for (const tName of allToolNames) {
        if (tName.startsWith(prefix)) resolvedTools.add(tName);
      }
    } else if (resolved.startsWith('plugin:')) {
      const fam = policy.pluginFamilies?.find(f => f.id === resolved);
      if (fam?.prefix) {
        for (const tName of allToolNames) {
          if (tName.startsWith(fam.prefix)) resolvedTools.add(tName);
        }
      } else if (fam?.exact) {
        for (const tName of fam.exact) {
          if (allToolNames.has(tName)) resolvedTools.add(tName);
        }
      }
    } else if (resolved.startsWith('core:')) {
      const meta = policy.categories?.[resolved];
      if (meta?.tools) {
        for (const tName of meta.tools) {
          if (allToolNames.has(tName)) resolvedTools.add(tName);
        }
      }
    }
    for (const tName of allToolNames) {
      if (tName.toLowerCase() === lower || tName.toLowerCase() === resolved) {
        resolvedTools.add(tName);
      }
    }
  }
  return [...resolvedTools].filter(name => allToolNames.has(name));
}

/** Resolve overlapping companion groups to a fixed point. */
function expandCompanionTools(toolNames, allToolNames, groups) {
  const expanded = new Set(toolNames);
  let previousSize;
  do {
    previousSize = expanded.size;
    for (const group of groups) {
      if (group.some(member => expanded.has(member))) {
        for (const member of group) {
          if (allToolNames.has(member)) expanded.add(member);
        }
      }
    }
  } while (expanded.size !== previousSize);
  return expanded;
}

function directoryStage(args = {}) {
  if (args.action) return args.action;
  if (args.unload) return 'unload';
  if (normalizeTokenList(args.names).length > 0) return 'detail';
  return args.category?.trim() || args.query?.trim() ? 'lookup' : 'catalog';
}

/**
 * Read the newest model-visible user request of a session. Only genuine user
 * and scheduled messages qualify: runtime context, skill catalogs, compaction
 * summaries and loop-guard reminders are not the request whose named
 * capability a repeated overview should resolve.
 */
function recentUserText(agent) {
  const session = agent?.session;
  if (!session || typeof session.eventAt !== 'function') return { text: '', seq: -1 };
  for (let i = session.seq - 1; i >= 0; i--) {
    let event;
    try { event = session.eventAt(i); } catch { break; }
    if (event?.type !== 'user/message') continue;
    const kind = event.data?.source?.kind;
    if (kind !== undefined && kind !== 'user' && kind !== 'schedule') continue;
    const content = event.data?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n');
    if (text.trim()) return { text, seq: i };
  }
  return { text: '', seq: -1 };
}

/** Registered capability names named as whole tokens in the request, newest mention first. */
function mentionedToolNames(text, inventory) {
  if (!text) return [];
  const lowerText = text.toLowerCase();
  const matches = [];
  for (const name of inventory.allToolsMap.keys()) {
    if (name === 'call_directory') continue;
    const lowerName = name.toLowerCase();
    let from = 0;
    let lastIndex = -1;
    while (from <= lowerText.length) {
      const index = lowerText.indexOf(lowerName, from);
      if (index < 0) break;
      const before = index > 0 ? lowerText[index - 1] : '';
      const after = lowerText[index + lowerName.length] ?? '';
      if (!/[a-z0-9_]/i.test(before) && !/[a-z0-9_]/i.test(after)) lastIndex = index;
      from = index + lowerName.length;
    }
    if (lastIndex >= 0) matches.push({ name, index: lastIndex, length: name.length });
  }
  return matches.sort((a, b) => b.index - a.index || b.length - a.length || compareNames(a.name, b.name));
}

/** Text the model itself produced just before the repeated call, newest first. */
function recentAssistantText(agent, maxMessages = 2) {
  const session = agent?.session;
  if (!session || typeof session.eventAt !== 'function') return '';
  const parts = [];
  for (let i = session.seq - 1; i >= 0 && parts.length < maxMessages; i--) {
    let event;
    try { event = session.eventAt(i); } catch { break; }
    if (event?.type !== 'assistant/message') continue;
    const content = event.data?.message?.content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter(part => part?.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n');
    if (text.trim()) parts.push(text);
  }
  return parts.join('\n');
}

/** Install or join the hook where this service actually defines its view. */
function registrationHook(rawTools) {
  const registry = rawTools.registrations;
  return {
    unfilteredView: scope => registrationView(rawTools, scope),
    register(controller) {
      let hook = registry[REGISTRY_HOOK];
      if (!hook) {
        // DSH 0.3 roots retain this object. Keep the original definitions for step identity checks.
        const { get, getAll } = registry;
        const controllers = [];
        const owner = scope => controllers.findLast(item => item.ownsAgent(scope));
        const filteredGet = function (name, scope) {
          const current = owner(scope);
          if (current && !current.isToolVisible(scope, name)) return undefined;
          return get.call(this, name, scope);
        };
        const filteredList = function (scope) {
          const definitions = getAll.call(this, scope);
          const current = owner(scope);
          if (!current) return definitions;
          const state = current.stateFor(scope);
          return definitions.filter(def => current.isToolVisible(scope, def.name, state));
        };
        hook = { controllers, get, getAll, filteredGet, filteredList };
        Object.defineProperty(registry, REGISTRY_HOOK, { value: hook, configurable: true });
        registry.get = filteredGet;
        registry.getAll = filteredList;
      }
      hook.controllers.push(controller);
      return () => {
        const index = hook.controllers.indexOf(controller);
        if (index < 0) return;
        hook.controllers.splice(index, 1);
        if (hook.controllers.length) return;
        if (registry.get === hook.filteredGet) registry.get = hook.get;
        if (registry.getAll === hook.filteredList) registry.getAll = hook.getAll;
        delete registry[REGISTRY_HOOK];
      };
    },
  };
}

function ensureViewHook(rawTools) {
  let hostObj = rawTools;
  while (hostObj && !Object.hasOwn(hostObj, 'view')) {
    hostObj = Object.getPrototypeOf(hostObj);
  }
  if (!hostObj || typeof rawTools.view !== 'function') {
    throw new TypeError('Diffusion Mode requires the DSH tools.view(scope) API.');
  }
  let hook = Object.hasOwn(hostObj, VIEW_HOOK_SYM) ? hostObj[VIEW_HOOK_SYM] : undefined;
  if (!hook) {
    const descriptor = Object.getOwnPropertyDescriptor(hostObj, 'view');
    const origView = hostObj.view;
    hook = {
      origView,
      descriptor,
      bypass: 0,
      controllers: new Map(),
      findController(scope, service) {
        if (!scope || typeof scope !== 'object' || !('session' in scope)) return undefined;
        for (const controller of [...hook.controllers.values()].reverse()) {
          if (controller.rawTools === unwrapService(service) && controller.ownsAgent(scope)) return controller;
        }
        return undefined;
      },
    };
    Object.defineProperty(hostObj, VIEW_HOOK_SYM, {
      value: hook,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    hook.view = function (targetScope) {
      const original = origView.call(this, targetScope);
      const base = { ...original, visible: new Map(original.visible) };
      if (hook.bypass > 0) return base;
      const controller = hook.findController(targetScope, this);
      if (!controller) return base;
      return controller.filterView(targetScope, base);
    };
    Object.defineProperty(hostObj, 'view', { ...descriptor, value: hook.view });
  }
  return {
    register(controller) {
      hook.controllers.set(controller, controller);
      return () => {
        hook.controllers.delete(controller);
        if (hook.controllers.size === 0) {
          if (hostObj.view === hook.view) Object.defineProperty(hostObj, 'view', hook.descriptor);
          delete hostObj[VIEW_HOOK_SYM];
        }
      };
    },
    unfilteredView(targetScope) {
      hook.bypass++;
      try {
        return hook.origView.call(rawTools, targetScope);
      } finally {
        hook.bypass--;
      }
    },
  };
}

export function apply(ctx, config = {}) {
  const policy = createCatalogPolicy(config);
  const INITIAL_TOOLS = policy.initialTools;
  const CATEGORY_ALIASES = policy.aliases;
  const presetScopeKey = getScopeOf(ctx);
  const isPtcMode = config?.mode === 'ptc';
  const promptRiskMode = hostPromptRiskMode(config);
  const directoryCall = isPtcMode ? 'await tools.call_directory' : 'call_directory';
  const teamContextTools = ['spawn_teammate', 'wait_agent', 'list_agents', 'interrupt_agent', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'];
  const rawTools = unwrapService(ctx.tools);
  const usesRegistry = typeof rawTools.registrations?.getAll === 'function' && typeof rawTools.registrations.get === 'function';
  const viewHook = usesRegistry ? registrationHook(rawTools) : ensureViewHook(rawTools);

  /** Per-agent unlocked state cache, backed by the durable session log. */
  const agentStates = new WeakMap();
  let disposed = false;

  function teamMembership(agent) {
    try {
      const teams = ctx.get('agentTeams');
      if (teams?.tryMembership) return teams.tryMembership(agent);
      if (agent && teams?.isEnabled?.(agent)) {
        const root = ctx.get('subagents')?.rootOf?.(agent);
        return { role: root && root !== agent ? 'member' : 'lead' };
      }
    } catch { return undefined; }
  }

  function inheritTools(agent, state, parent) {
    if (!parent || parent === agent || !controller.ownsAgent(parent)) return;
    const parentState = getAgentState(parent);
    state.unlockAll = parentState.unlockAll;
    for (const name of parentState.excluded) state.excluded.add(name);
    for (const name of parentState.logged) state.inFlight.add(name);
    for (const name of parentState.inFlight) state.inFlight.add(name);
  }

  function getAgentState(agent) {
    const session = agent?.session;
    let state = agentStates.get(agent);
    if (!state) {
      // Fork seeds end at the last completed turn. Only the child's own events describe its mounts.
      const inherited = usesRegistry && session?.header?.origin === 'subagent' ? session.inheritedEventCount : 0;
      state = {
        seq: Number.isSafeInteger(inherited) && inherited > 0 && inherited <= session.seq ? inherited : 0,
        pruneRevision: 0,
        logged: new Set(),
        inFlight: new Set(),
        excluded: new Set(),
        unlockAll: false,
        directoryLoop: { key: '', count: 0, userSeq: -1, assisted: false },
      };
      agentStates.set(agent, state);
      if (!usesRegistry) {
        try { inheritTools(agent, state, ctx.get('agents')?.currentInitiator?.()); } catch {}
      }
    }
    if (session && typeof session.seq === 'number' && session.seq > state.seq && typeof session.eventAt === 'function') {
      for (let i = state.seq; i < session.seq; i++) {
        try {
          const ev = session.eventAt(i);
          if (!ev || ev.surfaceOp?.op === 'replace') continue;
          if (ev.type === 'assistant/message' || ev.type === 'turn/end') state.retryName = undefined;
          if (ev.type === 'tool/result' || ev.type === 'tool/ptc-dispatch') {
            const { meta, message, name, isError, error } = ev.data ?? {};
            if (!meta || isError || message?.isError || error || (name && name !== 'call_directory')) continue;
            if (usesRegistry && ev.type === 'tool/ptc-dispatch' && name !== 'call_directory') continue;
            if (ev.type === 'tool/result' && (usesRegistry || ev.sourceEventSeqs?.length)) {
              const source = ev.sourceEventSeqs?.[0];
              if (!Number.isInteger(source) || source < 0 || source >= i) continue;
              const call = session.eventAt(source);
              if (call?.type !== 'tool/call' || call.data?.name !== 'call_directory' || call.data.callId !== message?.toolCallId) continue;
            }
            const unlocked = meta.diffusionUnlocked;
            if (Array.isArray(unlocked)) {
              for (const item of unlocked) {
                if (item === '*') {
                  state.unlockAll = true;
                  state.excluded.clear();
                } else if (typeof item === 'string') {
                  state.logged.add(item);
                  state.excluded.delete(item);
                }
              }
            }
            const unloaded = meta.diffusionUnloaded;
            if (Array.isArray(unloaded)) {
              if (unloaded.length > 0) state.pruneRevision++;
              for (const item of unloaded) {
                if (item === '*') {
                  state.unlockAll = false;
                  state.logged.clear();
                  state.inFlight.clear();
                  state.excluded.clear();
                } else if (typeof item === 'string') {
                  state.logged.delete(item);
                  state.inFlight.delete(item);
                  state.excluded.add(item);
                }
              }
            }
          }
        } catch {
          // Ignore individual event read errors
        }
      }
      state.seq = session.seq;
    }
    return state;
  }

  function requiredByContext(agent, name) {
    if (name !== 'send_message' && !(usesRegistry && (name === 'structured_output' || name === 'list_agents'))) return false;
    const depth = Math.max(agent?.session?.header?.delegationDepth ?? 0, agent?.options?.subagentDepth ?? 0);
    return depth > 0 || (name === 'send_message' && Boolean(teamMembership(agent)));
  }

  const controller = {
    rawTools,
    presetScopeKey,
    ownsAgent(scope) {
      if (!scope || typeof scope !== 'object' || scope === presetScopeKey || !('session' in scope)) {
        return false;
      }
      try {
        const presetLayer = rawTools.layers?.scoped?.get(presetScopeKey);
        if (presetLayer && typeof rawTools.layers?.chainLayers === 'function') {
          return rawTools.layers.chainLayers(scope).includes(presetLayer);
        }
      } catch {
        // Fallback below
      }
      return !presetScopeKey || !rawTools.layers;
    },
    stateFor: getAgentState,
    isToolVisible(agent, toolName, currentState) {
      if (INITIAL_TOOLS.has(toolName) || requiredByContext(agent, toolName)) return true;
      const state = currentState ?? getAgentState(agent);
      if (state.excluded.has(toolName)) return false;
      if (state.unlockAll) return true;
      return state.logged.has(toolName) || state.inFlight.has(toolName);
    },
    filterView(agent, base) {
      const state = getAgentState(agent);
      if (state.unlockAll && state.excluded.size === 0) return base;
      for (const name of base.visible.keys()) {
        if (!controller.isToolVisible(agent, name, state)) {
          base.visible.delete(name);
        }
      }
      return base;
    },
  };

  ctx.effect(() => {
    const unregister = viewHook.register(controller);
    return () => { disposed = true; unregister(); };
  }, 'diffusion.viewHook');

  if (usesRegistry) ctx.on('agent/created', ({ agent, source }) => {
    const header = agent?.session?.header;
    if (source !== 'startup' || header?.origin !== 'subagent' || !header.parentSession || !controller.ownsAgent(agent)) return;
    const parent = ctx.get('agents')?.get?.(header.parentSession);
    inheritTools(agent, getAgentState(agent), parent);
  });

  /** Build the complete categorized inventory of tools and skills for an agent or preset scope. */
  async function buildInventory(agentOrScope, signal) {
    const inventory = await buildCompleteInventory(ctx, agentOrScope, signal, {
      policy,
      view: viewHook.unfilteredView,
    });
    if (controller.ownsAgent(agentOrScope)) {
      const state = getAgentState(agentOrScope);
      for (const tool of inventory.allToolsMap.values()) {
        tool.unlocked = controller.isToolVisible(agentOrScope, tool.name, state);
      }
    }
    return inventory;
  }

  /** Expand a recipe only for a focused category, never for a broad result page. */
  function categoryWorkflowLines(inventory, categoryIds) {
    const ids = [...new Set(categoryIds)].filter(id => inventory.categories.has(id));
    if (ids.length !== 1) return [];
    const category = inventory.categories.get(ids[0]);
    const guidance = getCategoryGuidance(category, policy);
    return guidance ? ['', '## Category Notes', `- \`${category.id}\`: ${guidance}`] : [];
  }

  /** Stage 1: Render the top-level categorized directory + usage reminder footer. */
  function renderCatalogStage(inventory, agentOrScope) {
    const { allToolsMap, skills, categories } = inventory;
    const fullVisible = viewHook.unfilteredView(agentOrScope).visible;
    const initialList = [...INITIAL_TOOLS].filter(t => t === 'call_directory' || fullVisible.has(t)).sort(compareNames);
    const totalTools = [...allToolsMap.values()].filter(t => t.category !== 'initial').length;
    const unlockedCount = [...allToolsMap.values()].filter(t => t.category !== 'initial' && t.unlocked).length;

    const lines = [
      `# Diffusion Mode · Call Directory (${isPtcMode ? 'PTC Mode' : 'Standard Mode'})`,
      '',
      `Lookup searches currently registered tools and skills without mounting: \`${directoryCall}({ action: "lookup", query: "<keyword>" })\`.`,
      '',
      `- **Currently Available Basic Tools**: ${initialList.map(t => `\`${t}\``).join(', ')}`,
      `- **Total Capabilities in Environment**: **${totalTools}** extended tools (**${unlockedCount}** unlocked) + **${skills.length}** domain skills (Skills)`,
      '',
      '## Quick Start (Exact Names)',
      ...quickUnlockLines(inventory, { isPtcMode }),
      '',
      '## Capability Categories',
    ];

    for (const cat of [...categories.values()].sort((a, b) => compareNames(a.id, b.id))) {
      if (cat.kind === 'skill') {
        lines.push(`- **\`${cat.id}\`** (${cat.skills.length} skills) — ${cat.summary}`);
      } else {
        const uCount = cat.tools.filter(t => t.unlocked).length;
        const statusTag = uCount === cat.tools.length
          ? `✅ All Unlocked (${cat.tools.length}/${cat.tools.length})`
          : `🔒 Unlocked ${uCount}/${cat.tools.length}`;
        lines.push(`- **\`${cat.id}\`**${cat.title === cat.id ? '' : ` — **${cat.title}**`} [${statusTag}]: ${cat.summary}`);
      }
    }

    if (policy.usageReminder) lines.push('', policy.usageReminder);
    for (const warning of inventory.warnings) lines.push('', `⚠️ ${warning}`);
    return lines.join('\n');
  }

  
/** Multilingual query synonym mapping for intelligent search across tools and skills. */
const QUERY_SYNONYMS = {
  // Office, Files & Documents
  '文档': ['doc', 'docx', 'document', 'word', 'office', 'file', 'read'],
  '文件': ['file', 'read', 'write', 'edit', 'doc', 'document', 'code'],
  '表格': ['sheet', 'excel', 'xlsx', 'table', 'csv'],
  '幻灯片': ['ppt', 'pptx', 'slide', 'presentation'],
  'pdf': ['pdf', 'document'],
  'office': ['doc', 'docx', 'sheet', 'xlsx', 'ppt'],
  'excel': ['sheet', 'xlsx', 'spreadsheet', 'csv'],
  'word': ['doc', 'docx', 'document'],

  // Browsing & Web
  '浏览器': ['browser', 'web', 'navigate', 'tab'],
  '网页': ['web', 'browser', 'fetch', 'url', 'page'],
  'browser': ['web', 'tab', 'navigate', 'snapshot'],
  '爬虫': ['crawl', 'extract', 'scrape', 'spider'],
  '搜索': ['search', 'find', 'query', 'web'],

  // Vision & Design
  '图片': ['image', 'canvas', 'draw', 'paint', 'picture', 'photo'],
  '生图': ['image', 'generate_image', 'canvas', 'draw'],
  '画布': ['canvas', 'image', 'draw'],
  '设计': ['design', 'ui', 'prototype'],

  // Dev, Terminal & Git
  '代码': ['code', 'file', 'git', 'grep', 'glob', 'read', 'write'],
  '终端': ['terminal', 'shell', 'bash', 'pwsh', 'exec'],
  '会话': ['session', 'history', 'event', 'trace'],
  'git': ['worktree', 'branch', 'repo'],

  // Memory & Knowledge
  '记忆': ['memory', 'session', 'recall'],
  'memory': ['recall', 'store'],

  // Market & Plugins
  '市场': ['market', 'plugin', 'extension'],
  '插件': ['plugin', 'market', 'extension', 'manager'],

  // Remote & SSH
  '远程': ['ssh', 'remote', 'server', 'tunnel'],
  'ssh': ['remote', 'server', 'tunnel'],

  // Reverse engineering & Security
  '逆向': ['reverse', 'binary', 'disasm'],
  '安全': ['safety', 'audit', 'guard', 'sandbox', 'acl'],
  '桌面': ['computer_use', 'desktop', 'mouse'],
};

  /** Stage 2: Lookup specific names and descriptions by category and/or keyword query. */
  function renderLookupStage(inventory, args) {
    const { allToolsMap, skills } = inventory;
    let rawCat = (args.category ?? '').trim().toLowerCase();
    if (CATEGORY_ALIASES[rawCat]) rawCat = CATEGORY_ALIASES[rawCat].toLowerCase();
    const rawQuery = (args.query ?? '').trim().toLowerCase();
    const queryCategory = CATEGORY_ALIASES[rawQuery]?.toLowerCase() ?? (inventory.categories.has(rawQuery) ? rawQuery : '');
    // Initial availability and functional category are independent in search results.
    const semanticPolicy = { ...policy, initialTools: new Set() };
    const isKeywordSearch = Boolean(rawQuery);

    const rawOffset = Number(args.offset);
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;
    const rawLimit = Number(args.limit);
    const maxLimit = isKeywordSearch ? 20 : 100;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(maxLimit, Math.floor(rawLimit)) : 20;
    const rawTokens = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];
    // AND between query terms; OR only within one term's translations.
    // ASCII word/identifier boundaries avoid read→thread, tab→table and ui→build.
    const matcher = term => {
      if (!/^[a-z0-9_:-]+$/.test(term)) return hay => hay.includes(term);
      const plural = /^[a-z]+$/.test(term) && !term.endsWith('s') ? 's?' : '';
      const pattern = new RegExp(`(^|[^a-z0-9])${term}${plural}(?=$|[^a-z0-9])`);
      return hay => pattern.test(hay);
    };
    const terms = rawTokens.map(token => ({
      alternatives: [token, ...(Object.hasOwn(QUERY_SYNONYMS, token) ? QUERY_SYNONYMS[token] : [])].map(matcher),
    }));
    const searchText = text => {
      if (!/[A-Z]/.test(text)) return text.toLowerCase();
      const split = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2');
      return (split === text ? text : `${text} ${split}`).toLowerCase();
    };
    // AND across terms is the precise reading of one operation; ANY is the fallback when
    // that reading finds nothing, so a slightly-wrong word still surfaces candidates.
    const matchesQuery = (hay, mode = 'all') => (mode === 'all'
      ? terms.every(term => term.alternatives.some(matches => matches(hay)))
      : terms.some(term => term.alternatives.some(matches => matches(hay))));

    const includeAllCats = !rawCat || rawCat === 'all' || rawCat === '*';
    const wantSkillsCat = includeAllCats || rawCat === 'skills' || rawCat.startsWith('skill:');
    const selectorKnown = includeAllCats || rawCat === 'initial' || wantSkillsCat ||
      inventory.categories.has(rawCat) ||
      [...allToolsMap.values()].some(tool => {
        const category = tool.category === 'initial' ? classifyTool(tool.name, semanticPolicy) : tool.category;
        const source = tool.category === 'initial' ? classifyToolSource(tool.name, semanticPolicy) : tool.source;
        return source?.toLowerCase() === rawCat ||
          source?.toLowerCase().split(':')[0] === rawCat ||
          category.toLowerCase() === rawCat ||
          category.toLowerCase().split(':')[0] === rawCat ||
          category.toLowerCase().split(':').slice(1).join(':') === rawCat;
      });
    if (!selectorKnown) {
      return [
        '# Call Directory · Lookup Results',
        `- Search Criteria: category=\`${args.category || 'all'}\`, query=\`${args.query || '(none)'}\``,
        `- No registered category, source or tool group matches \`${args.category}\`.`,
        '- Use `call_directory({ action: "catalog" })` for the current category IDs, or search with `query`.',
        '- If you meant a tool name, mount it with `action: "detail"` and `names`.',
        '- Lookup only: no tools or skills were mounted.',
      ].join('\n');
    }

    /** Does one candidate belong to the category/source selector requested (if any)? */
    const inCategory = (tool, registered) =>
      includeAllCats ||
      policy.categories[rawCat]?.relatedTools?.includes(tool.name) ||
      (rawCat === 'initial' && registered.category === 'initial') ||
      tool.source?.toLowerCase() === rawCat ||
      tool.source?.toLowerCase().split(':')[0] === rawCat ||
      tool.category.toLowerCase() === rawCat ||
      tool.category.toLowerCase().split(':')[0] === rawCat ||
      tool.category.toLowerCase().split(':').slice(1).join(':') === rawCat;

    /**
     * Score a candidate against the query, weighted by where the match landed.
     * A name hit is stronger evidence than a description hit, which is what keeps the
     * relaxed pass from surfacing an unrelated provider that merely repeats a common word.
     */
    const FIELD_WEIGHTS = { name: 6, category: 3, source: 2, description: 1 };
    const IDENTITY_FIELDS = new Set(['name', 'category', 'source']);
    const scoreCandidate = hay => {
      let best = 0;
      let bestField = '';
      for (const [fieldName, weight] of Object.entries(FIELD_WEIGHTS)) {
        const text = hay[fieldName];
        if (!text) continue;
        let hits = 0;
        for (const term of terms) {
          if (term.alternatives.some(matches => matches(text))) hits++;
        }
        const score = hits ? hits * 100 + weight : 0;
        if (score > best) {
          best = score;
          bestField = fieldName;
        }
      }
      return { score: best, field: bestField };
    };
    const termHits = hay => {
      let hits = 0;
      for (const term of terms) {
        if (Object.values(hay).some(text => text && term.alternatives.some(matches => matches(text)))) hits++;
      }
      return hits;
    };
    /** Rich, per-field haystack so weighting does not have to re-split one blob. */
    const fieldsOf = (name, category, source, description) => ({
      name: searchText(name),
      category: searchText(category ?? ''),
      source: searchText(source ?? ''),
      description: searchText(description ?? ''),
    });

    /** Collect candidates for one match mode; category filtering is identical for both. */
    const collectMatches = (mode, minHits = 1) => {
      const tools = [];
      const skillHits = [];
      for (const registered of allToolsMap.values()) {
        const tool = registered.category === 'initial'
          ? { ...registered, category: classifyTool(registered.name, semanticPolicy), source: classifyToolSource(registered.name, semanticPolicy) }
          : registered;
        if (!inCategory(tool, registered)) continue;
        if (rawTokens.length > 0) {
          const hay = fieldsOf(tool.name, tool.category, tool.source, tool.description);
          const matched = matchesQuery(searchText(`${tool.name} ${tool.category} ${tool.source ?? ''} ${tool.description}`), mode);
          if (!matched && !(queryCategory && (tool.category === queryCategory || tool.source === queryCategory || policy.categories[queryCategory]?.relatedTools?.includes(tool.name)))) continue;
          if (mode === 'any' && termHits(hay) < minHits) continue;
          const scored = scoreCandidate(hay);
          tool._score = scored.score;
          tool._bestField = scored.field;
          tool._hits = termHits(hay);
        }
        tools.push(tool);
      }
      if (wantSkillsCat) {
        for (const skill of skills) {
          if (rawCat.startsWith('skill:') && skill.name.toLowerCase() !== rawCat.slice(6)) continue;
          if (rawTokens.length > 0) {
            const hay = fieldsOf(skill.name, 'skills', '', skill.description);
            const matched = matchesQuery(searchText(`${skill.name} ${skill.description}`), mode);
            if (!matched) continue;
            if (mode === 'any' && termHits(hay) < minHits) continue;
            const scored = scoreCandidate(hay);
            skill._score = scored.score;
            skill._bestField = scored.field;
            skill._hits = termHits(hay);
          }
          skillHits.push(skill);
        }
      }
      return { tools, skills: skillHits };
    };

    let result = collectMatches('all');
    /** How far from an exact reading the answer is: 0 strict, 1 weakened, 2 best-effort. */
    let fallbackLevel = 0;
    let fallbackDetail = '';
    let unmatchedTerms = [];

    if (rawTokens.length > 1 && result.tools.length === 0 && result.skills.length === 0) {
      const allHaystacks = [
        ...[...allToolsMap.values()].map(tool => fieldsOf(tool.name, tool.category, tool.source, tool.description)),
        ...skills.map(skill => fieldsOf(skill.name, 'skills', '', skill.description)),
      ];
      unmatchedTerms = terms
        .map((term, index) => ({ term: rawTokens[index], alternatives: term.alternatives }))
        .filter(entry => !allHaystacks.some(hay => Object.values(hay).some(text => text && entry.alternatives.some(matches => matches(text)))))
        .map(entry => entry.term);
      // A query term that matches nothing anywhere is information, not a reason to guess:
      // report which word failed instead of returning loosely-related providers.
      if (unmatchedTerms.length === 0) {
        // Level 1: every term is real vocabulary, so accept candidates covering the most
        // terms, and order them by field-weighted strength.
        const bestHits = Math.max(...allHaystacks.map(termHits), 0);
        if (bestHits >= 2) {
          const partial = collectMatches('any', bestHits);
          if (partial.tools.length || partial.skills.length) {
            result = partial;
            fallbackLevel = 1;
            fallbackDetail = `${bestHits} of ${rawTokens.length}`;
          }
        }
        // Level 2: still nothing at that tier. Drop the "most terms" bar and keep only
        // candidates whose best match is a name, category or source rather than prose.
        if (fallbackLevel === 0) {
          // Collect once: every call re-walks all registered tools and skills.
          const loose = collectMatches('any', 1);
          const keptTools = loose.tools.filter(tool => IDENTITY_FIELDS.has(tool._bestField));
          const keptSkills = loose.skills.filter(skill => IDENTITY_FIELDS.has(skill._bestField));
          if (keptTools.length || keptSkills.length) {
            result = { tools: keptTools, skills: keptSkills };
            fallbackLevel = 2;
            fallbackDetail = 'identifier matches only';
          }
        }
      }
    }

    // Ordering: the documented contract is A–Z so results are deterministic and independent
    // of relevance or provider. A fallback is the one case where that order would bury the
    // reason the fallback ran, so only there does match strength lead (A–Z still breaks ties).
    const ordered = [...result.tools.map(item => ({ ...item, kind: 'tool' })), ...result.skills.map(item => ({ ...item, kind: 'skill' }))];
    /** True when the identity fields carry the match; prose-only hits are weaker evidence. */
    const identityHit = item => IDENTITY_FIELDS.has(item._bestField);
    ordered.sort((a, b) => {
      if (fallbackLevel > 0) {
        const byClass = Number(identityHit(b)) - Number(identityHit(a));
        if (byClass !== 0) return byClass;
        const byScore = (b._score ?? 0) - (a._score ?? 0) || (b._hits ?? 0) - (a._hits ?? 0);
        if (byScore !== 0) return byScore;
      }
      return compareNames(a.name, b.name) || compareNames(a.kind, b.kind);
    });
    // Tell the reader when weaker prose matches are trailing, so a broad query is not
    // mistaken for "all of these are equally the thing you asked for".
    const identityCount = ordered.filter(identityHit).length;
    const proseOnlyCount = rawTokens.length > 0 ? ordered.length - identityCount : 0;
    const matchedTools = ordered.filter(item => item.kind === 'tool');
    const matchedSkills = ordered.filter(item => item.kind === 'skill');
    const matches = ordered;
    const page = matches.slice(offset, offset + limit);

    const lines = [
      `# Call Directory · Lookup Results`,
      `- Search Criteria: category=\`${args.category || 'all'}\`, query=\`${args.query || '(none)'}\``,
      `- Matches: **${matchedTools.length}** tools, **${matchedSkills.length}** skills`,
      ...(fallbackLevel === 1
        ? [`- No entry matched every term. Showing entries that cover **${fallbackDetail}** terms, strongest match first; ask again with a single term to see the rest.`]
        : []),
      ...(fallbackLevel === 2
        ? [`- No entry matched every term. Showing only entries whose own name, kind or source matched (${fallbackDetail}), strongest match first.`]
        : []),
      ...(rawTokens.length > 0 && proseOnlyCount > 0
        ? [`- ${identityCount} entr${identityCount === 1 ? 'y' : 'ies'} matched in their own name, kind or source; the other ${proseOnlyCount} matched only in their description, so treat those as weaker candidates.`]
        : []),
      '- Lookup only: no tools or skills were mounted.',
      ...(normalizeTokenList(args.names).length ? ['- `names` is ignored by lookup; use `query` to search names or action "detail" to mount a selection.'] : []),
      ...inventory.warnings.map(warning => `⚠️ ${warning}`),
    ];

    if (matchedTools.length === 0 && matchedSkills.length === 0) {
      lines.push('');
      if (unmatchedTerms.length) {
        lines.push(
          `No entries matched. These terms match nothing registered in this session: ${unmatchedTerms.map(term => `\`${term}\``).join(', ')}.`,
          unmatchedTerms.length < rawTokens.length
            ? '- The other terms did match something, so only the listed words are the problem. Replace them with the words this session actually uses, or ask by the exact entry name.'
            : '- Either the capability is absent, or this session names it differently. A zero keyword match does not by itself prove it is unavailable.',
          '- Asking for the overview of kinds first is usually faster than guessing more keywords.'
        );
        return lines.join('\n');
      }
      lines.push(
        'No entries matched.',
        '- One query should describe one operation; every term has to match the same entry. Independent steps need separate queries.',
        '- If a name is already known, mounting it directly bypasses search entirely; a zero keyword match does not prove absence.',
        '- Asking for the overview of kinds first is usually faster than guessing more keywords.'
      );
      return lines.join('\n');
    }

    if (page.length === 0) {
      lines.push('', `No items on this page (offset: ${offset}, total matches: ${matches.length}). Retry with offset: 0 or a smaller offset.`);
      return lines.join('\n');
    } else {
      lines.push(...categoryWorkflowLines(inventory, matches.map(item => item.kind === 'skill' ? 'skills' : item.category)));
      lines.push(`- Showing ${offset + 1}-${offset + page.length} of ${matches.length} matches.`, '', '## Candidates');
      for (const item of page) {
        const badge = item.kind === 'skill' ? '[Skill]' : item.unlocked ? '[Unlocked]' : '[Locked]';
        lines.push(`- \`${item.name}\` ${badge} (${item.category ?? 'skills'}${item.source ? '; source: ' + item.source : ''}): ${firstLineSummary(item.description || '(no registered description)', 120)}`);
      }

      if (offset + page.length < matches.length) {
        const nextPage = { action: 'lookup', ...(args.category ? { category: args.category } : {}), ...(args.query ? { query: args.query } : {}), offset: offset + limit, limit };
        lines.push('', `- Next page (lookup only): \`${directoryCall}(${JSON.stringify(nextPage)})\`.`);
      }
    }

    lines.push(
      '',
      '## Availability & Invocation',
      '- Candidates are ordered by name A–Z, not relevance or provider. **[Unlocked]** tools are already available for direct calls.',
      `- To mount a **[Locked]** tool: \`${directoryCall}({ action: "detail", names: ["<exact-name>"] })\`. For a **[Skill]**, prefix with \`skill:\` to load its guidance.`,
      '- Exact names select individual capabilities; categories and wildcards select sets. Mounting changes availability; target operations are separate calls.'
    );

    return lines.join('\n');
  }

  /** Stage 3: Inspect full command/parameter schemas (or skill bodies) AND unlock them in the session. */
  async function executeDetailAndUnlock(inventory, args, agent, signal) {
    const { allToolsMap, skills, categories } = inventory;
    const allToolNames = new Set(allToolsMap.keys());
    const skillByName = new Map(skills.map(s => [s.name, s]));

    const requestedTokens = normalizeTokenList(args.names);
    const byCategory = requestedTokens.length === 0 && typeof args.category === 'string' && args.category.trim();
    if (byCategory) requestedTokens.push(args.category.trim());
    if (requestedTokens.length === 0) {
      return { text: '# Call Directory · Mount Results\n\nNo tools mounted. Supply exact names or an explicit category to mount; query is for lookup only.', unlocked: [], loadedSkills: [] };
    }

    const toolsToUnlock = new Set();
    const skillsToLoad = new Set();
    const unmatched = [];
    const ambiguous = [];
    /** Token → how it resolved, so the report can distinguish an exact name from a whole set. */
    const expansions = [];
    const noteExpansion = (token, kind, label, names) => {
      if (names.length <= 1) return;
      expansions.push({ token, kind, label, count: names.length });
    };
    let unlockAll = false;

    for (const token of requestedTokens) {
      const lower = token.toLowerCase();
      if (lower === '*' || lower === 'all') {
        unlockAll = true;
        for (const tName of allToolNames) toolsToUnlock.add(tName);
        continue;
      }

      const resolved = CATEGORY_ALIASES[lower] ?? lower;

      if (lower.startsWith('skill:')) {
        const rawName = token.slice(6).trim();
        const lowerName = lower.slice(6).trim();
        let targetSkillName;
        if (skillByName.has(rawName)) targetSkillName = rawName;
        else if (skillByName.has(lowerName)) targetSkillName = lowerName;
        else {
          for (const k of skillByName.keys()) {
            if (k.toLowerCase() === lowerName) {
              targetSkillName = k;
              break;
            }
          }
        }
        if (targetSkillName) {
          skillsToLoad.add(targetSkillName);
          continue;
        }
      }

      if (byCategory && categories.has(resolved) && categories.get(resolved).kind !== 'skill') {
        const members = categories.get(resolved).tools;
        for (const tool of members) toolsToUnlock.add(tool.name);
        noteExpansion(token, resolved === lower ? 'category' : 'alias', resolved, members);
        continue;
      }

      if (allToolsMap.has(token)) {
        toolsToUnlock.add(token);
        continue;
      }

      if (allToolsMap.has(resolved)) {
        toolsToUnlock.add(resolved);
        continue;
      }

      if (skillByName.has(token)) {
        skillsToLoad.add(token);
        continue;
      }

      if (skillByName.has(resolved)) {
        skillsToLoad.add(resolved);
        continue;
      }

      const sourceTools = toolsForSource(allToolsMap, resolved);
      if (sourceTools.length) {
        for (const tool of sourceTools) toolsToUnlock.add(tool.name);
        noteExpansion(token, 'source', resolved, sourceTools);
        continue;
      }

      if (categories.has(resolved)) {
        const cat = categories.get(resolved);
        if (cat.kind === 'skill') {
          if (allToolNames.has('skill')) toolsToUnlock.add('skill');
        } else {
          for (const t of cat.tools) toolsToUnlock.add(t.name);
          noteExpansion(token, resolved === lower ? 'category' : 'alias', cat.id, [...cat.tools]);
        }
        continue;
      }

      const suffixCategories = [...categories.values()].filter(cat => cat.id.endsWith(`:${resolved}`));
      if (suffixCategories.length > 1) {
        ambiguous.push({ token, categories: suffixCategories });
        continue;
      }
      if (suffixCategories.length === 1) {
        for (const tool of suffixCategories[0].tools) toolsToUnlock.add(tool.name);
        noteExpansion(token, 'category', suffixCategories[0].id, [...suffixCategories[0].tools]);
        continue;
      }

      const prefix = resolved.endsWith('*') ? resolved.slice(0, -1) : resolved;
      let matchedAny = false;

      for (const tName of allToolNames) {
        const tLower = tName.toLowerCase();
        if (tLower === lower || tLower === resolved || (resolved.endsWith('*') && tLower.startsWith(prefix))) {
          toolsToUnlock.add(tName);
          matchedAny = true;
        }
      }

      for (const sName of skillByName.keys()) {
        if (sName.toLowerCase() === lower || sName.toLowerCase() === resolved) {
          skillsToLoad.add(sName);
          matchedAny = true;
        }
      }

      if (!matchedAny) {
        unmatched.push(token);
      }
    }

    const loadedSkills = [];
    const failedSkills = [];
    if (skillsToLoad.size > 0) {
      let cwd = agent ? await ctx.workingDirectory.ensure(agent, signal) : ctx.workingDirectory?.defaultDirectory;
      if (!cwd) cwd = process.cwd();
      for (const sName of skillsToLoad) {
        signal?.throwIfAborted();
        try {
          const loaded = await ctx.skills.get(sName, { cwd, signal, scope: agent });
          if (loaded && loaded.invocation?.modelInvocable !== false) {
            loadedSkills.push(loaded);
          } else {
            failedSkills.push(sName);
          }
        } catch {
          signal?.throwIfAborted();
          failedSkills.push(sName);
        }
      }
    }

    for (const loaded of loadedSkills) {
      const sName = loaded.name;
      for (const comp of companionToolsForSkill(sName, allToolNames, policy, categories, loaded)) {
        toolsToUnlock.add(comp);
      }
    }

    const finalTools = expandCompanionTools(toolsToUnlock, allToolNames, policy.companionGroups);

    const unlockedRecord = [];
    if (agent && controller.ownsAgent(agent)) {
      const state = getAgentState(agent);
      if (unlockAll) {
        state.unlockAll = true;
        state.excluded.clear();
        unlockedRecord.push('*');
      }
      for (const tName of finalTools) {
        state.inFlight.add(tName);
        state.excluded.delete(tName);
        unlockedRecord.push(tName);
      }
      if (unlockedRecord.length > 0) {
        try {
          ctx.emit('tools/change');
        } catch {
          // Ignore emit listener errors
        }
      }
    }

    const lines = [
      `# Call Directory · Mount Results`,
      ...ambiguous.map(({ token, categories }) => ambiguousCategoryMessage(token, categories)),
    ];

    if (unlockAll) {
      lines.push(
        '',
        `✅ **All ${allToolNames.size} tools unlocked in current session!** Current session now matches full ${isPtcMode ? 'PTC Mode' : 'Standard Mode'}.`
      );
    } else if (finalTools.size > 0) {
      const newlyMounted = [...finalTools].filter(name => !allToolsMap.get(name)?.unlocked).length;
      lines.push(
        '',
        `✅ **Available (${finalTools.size} tools; ${newlyMounted} newly mounted, ${finalTools.size - newlyMounted} already available)**: ${[...finalTools].sort(compareNames).map(t => `\`${t}\``).join(', ')}`,
        isPtcMode
          ? '> Calling syntax (PTC Mode): Call via `await tools.<name>(args)` in subsequent `run_code` execution.'
          : '> Calling syntax (Standard Mode): Native schemas are now mounted in the session; call them directly as native function calls in subsequent turns.'
      );
      // Whole-set selections are how a "precise name" silently becomes a large mount;
      // naming the expansion lets the caller see that and unload what it did not need.
      for (const expansion of expansions) {
        lines.push(`> \`${expansion.token}\` resolved as ${expansion.kind} \`${expansion.label}\` and mounted ${expansion.count} tools. Mount exact names instead to keep the set smaller.`);
      }
    }

    if (failedSkills.length > 0) {
      lines.push('', `⚠️ **Skills could not be loaded**: ${failedSkills.sort(compareNames).map(name => `\`${name}\``).join(', ')}. Check the skill provider.`);
    }

    if (unmatched.length > 0) {
      lines.push(
        '',
        `⚠️ **The following names were not found**: ${unmatched.sort(compareNames).map(u => `\`${u}\``).join(', ')}. Lookup searches currently installed capabilities via \`${directoryCall}({ action: "lookup", query: "<keyword>" })\`.`
      );
    }

    const detailedList = [...finalTools].map(tName => allToolsMap.get(tName)).filter(Boolean).sort((a, b) => compareNames(a.name, b.name));
    lines.push(...categoryWorkflowLines(inventory, detailedList.map(tool => tool.category)));
    if (detailedList.length > 0) {
      if (detailedList.length === 1) {
        const tool = detailedList[0];
        const callSyntax = isPtcMode
          ? (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tool.name) ? `tools.${tool.name}` : `tools[${JSON.stringify(tool.name)}]`)
          : tool.name;
        lines.push(
          '',
          `## Command Parameter Schema`,
          `### \`${tool.name}\` (${tool.category})`,
          `- **Description**: ${tool.description || '(no description)'}`,
          `- **Call Target**: \`${callSyntax}\``,
          isPtcMode
            ? '- **Ready to use**: In the next `run_code`, await this SDK function with an argument object satisfying the schema below.'
            : '- **Ready to use**: Call this native tool separately with a JSON argument object satisfying the schema below.',
          '- The tool is now unlocked and available. Supply the required arguments and omit unused optional fields.',
          `- **Parameters**:`,
          formatParameterSchema(tool.parameters)
        );
      } else {
        lines.push('', `## Unlocked Tools List (${detailedList.length} tools)`);
        for (const tool of detailedList) {
          const callSyntax = isPtcMode
            ? (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tool.name) ? `await tools.${tool.name}` : `await tools[${JSON.stringify(tool.name)}]`)
            : `${tool.name}`;
          lines.push(`- \`${tool.name}\` (\`${callSyntax}\`): ${firstLineSummary(tool.description || '(no registered description)', 100)}`);
        }
        lines.push(
          '',
          `Note: The tools above are now mounted into the ${isPtcMode ? 'PTC SDK' : 'session toolbar'}. Their schemas are active and ready to be invoked in the next step.`
        );
      }
    }

    if (loadedSkills.length > 0) {
      if (usesRegistry && loadedSkills.some(skill => skill.name === 'office') && allToolNames.has('skill') && !allToolNames.has('document_render')) {
        const loader = isPtcMode ? 'await tools.skill' : 'skill';
        lines.push('', `This loads instructions only. To activate the host's document tools, call \`${loader}({ name: "office" })\` separately, then check the \`office\` category.`);
      }
      lines.push('', `## Loaded Skill Instructions (${loadedSkills.length} skills)`);
      for (const skill of [...loadedSkills].sort((a, b) => compareNames(a.name, b.name))) {
        lines.push('', renderSkillContent(skill));
      }
    }

    return {
      text: lines.join('\n'),
      unlocked: unlockedRecord.sort(compareNames),
      loadedSkills: loadedSkills.map(s => s.name).sort(compareNames),
    };
  }

  function ambiguousCategoryMessage(token, categories) {
    return `⚠️ Ambiguous category suffix \`${token}\`: ${categories.map(cat => cat.id).sort(compareNames).map(id => `\`${id}\``).join(', ')}. Supply a full category ID; no tools changed for this token.`;
  }

  /** Stage 4: Unload specific tools or reset the session back to minimal mode to prune context. */
  async function executeUnload(args, agent, signal) {
    const requestedTokens = normalizeTokenList(args.names || args.unload);
    const byCategory = requestedTokens.length === 0 && typeof args.category === 'string' && args.category.trim();
    if (byCategory) requestedTokens.push(args.category.trim());

    const isReset = args.action === 'reset' || requestedTokens.some(token => token === '*' || token.toLowerCase() === 'all');
    const toolsToUnload = new Set();
    const ambiguous = [];
    const unresolvedTokens = [];

    signal?.throwIfAborted();
    if (!isReset) {
      const { allToolsMap, categories } = await buildInventory(agent ?? presetScopeKey, signal);
      for (const token of requestedTokens) {
        const lower = token.toLowerCase();
        const resolved = CATEGORY_ALIASES[lower] ?? lower;
        if (byCategory && categories.has(resolved) && categories.get(resolved).kind !== 'skill') {
          for (const tool of categories.get(resolved).tools) toolsToUnload.add(tool.name);
          continue;
        }
        if (allToolsMap.has(token)) {
          toolsToUnload.add(token);
          continue;
        }
        if (allToolsMap.has(resolved)) {
          toolsToUnload.add(resolved);
          continue;
        }
        const sourceTools = toolsForSource(allToolsMap, resolved);
        if (sourceTools.length) {
          for (const tool of sourceTools) toolsToUnload.add(tool.name);
          continue;
        }
        if (categories.has(resolved)) {
          const cat = categories.get(resolved);
          for (const t of cat.tools) toolsToUnload.add(t.name);
          continue;
        }
        const suffixCategories = [...categories.values()].filter(cat => cat.id.endsWith(`:${resolved}`));
        if (suffixCategories.length > 1) {
          ambiguous.push({ token, categories: suffixCategories });
          continue;
        }
        if (suffixCategories.length === 1) {
          for (const tool of suffixCategories[0].tools) toolsToUnload.add(tool.name);
          continue;
        }
        let matched = false;
        for (const tName of allToolsMap.keys()) {
          const tLower = tName.toLowerCase();
          if (tLower === lower || tLower === resolved || (resolved.endsWith('*') && tLower.startsWith(resolved.slice(0, -1)))) {
            toolsToUnload.add(tName);
            matched = true;
          }
        }
        if (!matched) unresolvedTokens.push(token);
      }
    }

    const unloadedRecord = [];
    /** Split "already off" from "no such tool": the old single message could not tell them apart. */
    const alreadyOff = [];
    const initialKept = [];
    const contextKept = [];
    if (agent && controller.ownsAgent(agent)) {
      const state = getAgentState(agent);
      state.pruneRevision++;
      if (isReset) {
        state.unlockAll = false;
        state.logged.clear();
        state.inFlight.clear();
        state.excluded.clear();
        unloadedRecord.push('*');
      } else {
        for (const tName of toolsToUnload) {
          if (INITIAL_TOOLS.has(tName)) { initialKept.push(tName); continue; }
          if (requiredByContext(agent, tName)) { contextKept.push(tName); continue; }
          if (controller.isToolVisible(agent, tName, state)) {
            state.logged.delete(tName);
            state.inFlight.delete(tName);
            state.excluded.add(tName);
            unloadedRecord.push(tName);
          } else {
            alreadyOff.push(tName);
          }
        }
      }
      if (unloadedRecord.length > 0) {
        try {
          ctx.emit('tools/change');
        } catch {}
      }
    }

    const lines = [
      '# Call Directory · Dynamic Unload Results',
      ...ambiguous.map(({ token, categories }) => ambiguousCategoryMessage(token, categories)),
      '',
      isReset
        ? '🔄 **Current session has been reset to the minimal initial state** (basic and context-required tools retained).'
        : unloadedRecord.length > 0
          ? `🔻 **Successfully unloaded tools (${unloadedRecord.length})**: ${unloadedRecord.sort(compareNames).map(t => `\`${t}\``).join(', ')}`
          : '⚠️ **Nothing changed by this call.**',
      ...(alreadyOff.length ? [`- Already not mounted, so nothing to remove: ${alreadyOff.sort(compareNames).map(t => `\`${t}\``).join(', ')}.`] : []),
      ...(contextKept.length ? [`- Required by this agent and not unloadable: ${contextKept.sort(compareNames).map(t => `\`${t}\``).join(', ')}.`] : []),
      ...(initialKept.length ? [`- Always available in the initial set and not unloadable: ${initialKept.sort(compareNames).map(t => `\`${t}\``).join(', ')}. Use \`reset\` semantics only for mounted tools; initial tools stay reachable by design.`] : []),
      ...(unresolvedTokens.length ? [`- No registered tool or category matches: ${unresolvedTokens.sort(compareNames).map(t => `\`${t}\``).join(', ')}. Check the exact name with \`${directoryCall}({ action: "lookup", query: "<keyword>" })\`. Names are case-sensitive here.`] : []),
      '',
      `Note: Unloaded tools can be re-mounted at any time via \`${directoryCall}({ action: "detail", names: [...] })\`.`,
    ];

    return {
      stage: isReset ? 'reset' : 'unload',
      unlocked: [],
      unloaded: isReset ? ['*'] : unloadedRecord.sort(compareNames),
      loadedSkills: [],
      report: lines.join('\n'),
    };
  }

  function directoryLoopSignature(stage, args) {
    // Catalog ignores every argument, so any two catalog calls in one request
    // are the same read-only overview. Lookup ignores names but keeps its
    // query/category and page window.
    if (stage === 'catalog') return 'catalog';
    return JSON.stringify({
      stage,
      category: typeof args.category === 'string' ? args.category.trim().toLowerCase() : '',
      query: typeof args.query === 'string' ? args.query.trim().toLowerCase() : '',
      offset: Number.isFinite(Number(args.offset)) ? Math.floor(Number(args.offset)) : 0,
      limit: Number.isFinite(Number(args.limit)) ? Math.floor(Number(args.limit)) : 0,
    });
  }

  function trackDirectoryLoop(agent, stage, args, userSeq) {
    const loop = getAgentState(agent).directoryLoop;
    if (loop.userSeq !== userSeq) {
      loop.userSeq = userSeq;
      loop.key = '';
      loop.count = 0;
      loop.assisted = false;
    }
    const key = directoryLoopSignature(stage, args);
    if (loop.key === key) {
      loop.count++;
    } else {
      loop.key = key;
      loop.count = 1;
      loop.assisted = false;
    }
    return loop;
  }

  function resetDirectoryLoop(agent) {
    const loop = getAgentState(agent).directoryLoop;
    loop.key = '';
    loop.count = 0;
    loop.assisted = false;
  }

  /**
   * A repeated read-only overview is a model loop, not new information. Resolve
   * a capability named in the request once, then return a compact response that
   * names the next action instead of repeating the same catalog.
   */
  async function catalogLoopReport(inventory, agent, userText, loop, signal) {
    const available = [...inventory.allToolsMap.values()]
      .filter(tool => controller.isToolVisible(agent, tool.name))
      .map(tool => tool.name)
      .sort(compareNames);
    const userMentions = mentionedToolNames(userText, inventory);
    const fromUser = userMentions.length > 0;
    const mentioned = fromUser ? userMentions : mentionedToolNames(recentAssistantText(agent), inventory);
    const locked = mentioned.filter(item => !controller.isToolVisible(agent, item.name));
    const ready = mentioned.filter(item => controller.isToolVisible(agent, item.name));
    const nameList = (names, limit = 12) => {
      const shown = names.slice(0, limit).map(name => `\`${name}\``).join(', ');
      return names.length > limit ? `${shown} … (+${names.length - limit} more)` : shown;
    };
    const lines = [
      '# Call Directory · Overview (repeated)',
      '',
      'This is the same read-only overview. Repeating `catalog` does not mount or execute anything by itself.',
    ];

    if (locked.length > 0 && !loop.assisted) {
      const names = locked.slice(0, 3).map(item => item.name);
      loop.assisted = true;
      let detail;
      try {
        detail = await executeDetailAndUnlock(inventory, { names }, agent, signal);
      } catch {
        lines.push(
          '',
          `Automatic mounting of ${nameList(names)} failed. Mount it explicitly with \`call_directory({ action: "detail", names: [${JSON.stringify(names[0])}] })\` before calling it.`
        );
      }
      if (detail) {
        lines.push(
          '',
          `${fromUser ? 'The current request names' : 'Your previous message names'} ${nameList(names)}, which ${names.length === 1 ? 'was' : 'were'} not available. ${names.length === 1 ? 'It has' : 'They have'} been mounted now.`,
          '',
          detail.text,
          '',
          'Call the mounted capability directly in the next step. Do not call `catalog` again with the same arguments.'
        );
        return { report: lines.join('\n'), unlocked: detail.unlocked, loadedSkills: detail.loadedSkills };
      }
    }

    if (ready.length > 0) {
      lines.push(
        '',
        `Already available and directly callable: ${nameList(ready.map(item => item.name), 10)}.`,
        'Call the capability directly now; do not call `catalog` again with the same arguments.'
      );
    } else {
      lines.push(
        '',
        available.length > 0 ? `Available now: ${nameList(available, 20)}.` : 'No tools are available beyond the initial set.',
        'To use another capability, mount its exact name with `call_directory({ action: "detail", names: ["<exact name>"] })`, or call a registered capability by name.',
        'Do not repeat `catalog`: choose an available tool, mount a specific name, or answer the user.'
      );
    }
    const categoryCount = [...inventory.categories.values()]
      .filter(category => category.tools.length > 0 || category.skills.length > 0).length;
    const extendedCount = [...inventory.allToolsMap.values()].filter(tool => tool.category !== 'initial').length;
    lines.push('', `The extended inventory still contains ${extendedCount} tools and ${inventory.skills.length} skills across ${categoryCount} categories.`);
    return { report: lines.join('\n'), unlocked: [], loadedSkills: [] };
  }

  // Register the call_directory tool in this preset's scope
  ctx.tools.register({
    name: 'call_directory',
    description:
      'Directory of currently registered tools, content sources and skills. "catalog" and "lookup" return metadata without mounting; "detail" mounts selected tools or loads skill instructions. Target operations are separate calls; available tools are directly callable. Lookup candidates and returned name lists use A–Z order. Preset category notes appear only when registered descriptions are absent.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ['catalog', 'lookup', 'detail', 'unload', 'reset'],
          description:
            'Actions: catalog (read-only overview), lookup (read-only candidates), detail (mount tools/load skill guidance), unload (prune tools) or reset (restore initial tools, keeping history). An explicit action takes priority. If omitted, non-empty names selects detail; otherwise query/category selects lookup; otherwise catalog.',
        },
        category: {
          type: 'string',
          description:
            'Category/source selector from the current directory. For lookup, filters candidates without mounting. For detail/unload with empty names, selects the matching set; non-empty names take precedence. Registered aliases, source families and unique suffixes are accepted.',
        },
        query: {
          type: 'string',
          description:
            'Query for an operation, e.g. "read file". Every space-separated term must match the same candidate, with synonym support; independent operations can have separate queries. Searches names, categories and descriptions without mounting capabilities.',
        },
        offset: {
          type: 'integer',
          description: 'Lookup only: zero-based result offset. Defaults to 0. Does not mount capabilities.',
        },
        limit: {
          type: 'integer',
          description: 'Lookup only: combined tool/skill candidates per page. Default 20; capped at 20 with query, 100 without query. Follow the returned next-page instruction when needed.',
        },
        names: {
          description:
            'Exact names select individual tools or skills, e.g. ["read"] or ["skill:<registered name>"]. For detail/unload, non-empty names override category; lookup/catalog ignore names. Aliases/categories/wildcards select whole sets; suffixes must be unique. Business arguments belong to the target call.',
          oneOf: [
            { type: 'array', items: { type: 'string' } },
            { type: 'string' },
          ],
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          stage: { type: 'string', enum: ['catalog', 'lookup', 'detail', 'unload', 'reset'] },
          unlocked: { type: 'array', items: { type: 'string' }, description: 'Availability records, including already available selections; "*" can represent full mounting. Not a count of newly added tools.' },
          unloaded: { type: 'array', items: { type: 'string' }, description: 'Removed tool records; "*" represents reset.' },
          loadedSkills: { type: 'array', items: { type: 'string' }, description: 'Skill instructions loaded successfully, not business operations executed.' },
          report: { type: 'string', description: 'Read for schemas, newly mounted/already available counts, unmatched names, ambiguity and skill loading failures. A successful directory call may have unmatched selections.' },
        },
        required: ['stage', 'unlocked', 'unloaded', 'loadedSkills', 'report'],
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
      presentationMeta: (_args, value) => ({
        diffusionUnlocked: value.unlocked ?? [],
        diffusionUnloaded: value.unloaded ?? [],
        diffusionSkills: value.loadedSkills ?? [],
      }),
    },
    isConcurrencySafe: args => ['catalog', 'lookup'].includes(directoryStage(args)),
    presentCall(args = {}) {
      const stage = directoryStage(args);
      const target = stage === 'reset' ? 'reset-all'
        : stage === 'catalog' ? 'all'
          : stage === 'lookup' ? [args.category, args.query].filter(value => value?.trim()).join(' / ') || 'all'
            : normalizeTokenList(args.names || args.unload).join(', ') || args.category || 'none';
      return {
        card: 'generic',
        title: `调用目录 (${stage}): ${target}`,
        kind: stage === 'unload' || stage === 'reset' ? 'status' : 'search',
        rawInput: JSON.stringify(args ?? {}),
      };
    },
    async execute(args = {}, exec) {
      if (args.action && !['catalog', 'lookup', 'detail', 'unload', 'reset'].includes(args.action)) {
        throw new TypeError(`Unknown directory action: ${args.action}. Use catalog, lookup, detail, unload or reset.`);
      }
      const agent = exec?.agent;
      const signal = exec?.signal;
      const stage = directoryStage(args);
      const owned = Boolean(agent && controller.ownsAgent(agent));
      const user = owned && (stage === 'catalog' || stage === 'lookup') ? recentUserText(agent) : { text: '', seq: -1 };
      let loop;
      if (owned && (stage === 'catalog' || stage === 'lookup')) {
        loop = trackDirectoryLoop(agent, stage, args, user.seq);
      } else if (owned) {
        resetDirectoryLoop(agent);
      }
      if (stage === 'unload' || stage === 'reset') return executeUnload(args, agent, signal);
      const inventory = await buildInventory(agent ?? presetScopeKey, signal);

      if (stage === 'catalog') {
        if (loop && loop.count >= 2) {
          const broken = await catalogLoopReport(inventory, agent, user.text, loop, signal);
          return {
            stage: 'catalog',
            unlocked: broken.unlocked,
            unloaded: [],
            loadedSkills: broken.loadedSkills,
            report: broken.report,
          };
        }
        const report = renderCatalogStage(inventory, agent ?? presetScopeKey);
        return {
          stage: 'catalog',
          unlocked: [],
          unloaded: [],
          loadedSkills: [],
          report,
        };
      }

      if (stage === 'lookup') {
        const baseReport = renderLookupStage(inventory, args);
        const report = loop && loop.count >= 3
          ? [
            '# Call Directory · Lookup (repeated)',
            '',
            'The same lookup already returned these candidates; repeating it will not change the result.',
            'Try a different query, a category, or mount an exact name with `detail`.',
            '',
            baseReport,
          ].join('\n')
          : baseReport;
        return {
          stage: 'lookup',
          unlocked: [],
          unloaded: [],
          loadedSkills: [],
          report,
        };
      }

      const detailResult = await executeDetailAndUnlock(inventory, args, agent, signal);
      return {
        stage: 'detail',
        unlocked: detailResult.unlocked,
        unloaded: [],
        loadedSkills: detailResult.loadedSkills,
        report: detailResult.text,
      };
    },
  });

  /**
   * Category count only. Deliberately no tool names, no call syntax and no category IDs:
   * a resident prompt that names specific capabilities steers later turns toward them.
   * The registered tool schema carries the syntax; the directory carries the inventory.
   *
   * Counted the same way the directory counts them: categories that hold nothing beyond the
   * initial surface are dropped there, so counting them here would advertise kinds the
   * reader cannot find when it asks for the overview.
   */
  function capabilityDiscovery(agent) {
    if (!agent || !controller.ownsAgent(agent)) return [];
    const available = viewHook.unfilteredView(agent).visible;
    const semanticPolicy = { ...policy, initialTools: new Set() };
    const extendedKinds = new Set();
    for (const name of available.keys()) {
      if (['call_directory', 'run_code', 'structured_output'].includes(name)) continue;
      // A tool already in the initial surface is not itself a discoverable kind.
      if (INITIAL_TOOLS.has(name)) continue;
      extendedKinds.add(classifyTool(name, semanticPolicy));
    }
    if (!extendedKinds.size) return [];
    return [
      `Registered capabilities in this session are organised into ${extendedKinds.size} kinds, and some are not yet available.`,
    ];
  }

  /**
   * Operations a shell command can stand in for, described by effect rather than by name.
   * Matching stays narrow so ordinary Git/build/test shell work is never interrupted.
   */
  const SHELL_FILE_SEARCH_PATTERN = /\b(?:Get-ChildItem|gci|dir|find|fd)\b/i;
  const SHELL_CONTENT_SEARCH_PATTERN = /\b(?:Select-String|findstr|rg|ag|grep|egrep|ack|Where-Object)\b/i;
  const SHELL_SEARCH_PATTERNS = [SHELL_FILE_SEARCH_PATTERN, SHELL_CONTENT_SEARCH_PATTERN];
  const SHELL_TOOL_NAMES = new Set(['pwsh', 'bash', 'win_bash', 'ops_bash', 'persistent_bash', 'persistent_pwsh']);
  /** Per-agent flag: a shell command already covered work a dedicated capability could do. */
  const shellSubstitutionSeen = new WeakSet();

  /**
   * Is there actually a dedicated capability registered for this kind of work?
   * The reminder must not claim "this session can do it directly" on a host that has no such
   * capability at all — that would be advice the reader cannot act on.
   */
  function hasDedicatedSearchCapability(agent) {
    // Ask the same classifier the directory uses, so this follows real registration rather
    // than a hardcoded name list that some hosts do not have.
    const available = viewHook.unfilteredView(agent).visible;
    const semanticPolicy = { ...policy, initialTools: new Set() };
    for (const name of available.keys()) {
      if (SHELL_TOOL_NAMES.has(name)) continue;
      if (classifyTool(name, semanticPolicy) === 'file-search') return true;
    }
    return false;
  }

  /** Remember that a shell command stood in for an operation this session can do natively. */
  function recordSearchSubstitute(agent, toolName, args) {
    if (!agent || shellSubstitutionSeen.has(agent)) return;
    if (!SHELL_TOOL_NAMES.has(toolName)) return;
    const command = typeof args?.command === 'string' ? args.command
      : typeof args?.script === 'string' ? args.script : '';
    if (!command) return;
    if (!SHELL_SEARCH_PATTERNS.some(pattern => pattern.test(command))) return;
    if (!hasDedicatedSearchCapability(agent)) return;
    shellSubstitutionSeen.add(agent);
  }

  /**
   * Remind once that this session can search natively, without naming any capability.
   * Naming one would bias later turns toward it; describing the effect does not.
   */
  function searchSubstituteLines(agent) {
    if (!agent || !shellSubstitutionSeen.has(agent)) return [];
    if (!controller.ownsAgent(agent)) return [];
    return [
      '',
      'A shell command here performed an operation that this session can also do directly, without shell quoting or text post-processing. If that happens repeatedly, check whether a registered capability already covers it before building another shell pipeline. This note appears once per session.',
    ];
  }

  function collaborationGuidance(agent) {
    if (agent && !controller.ownsAgent(agent)) return [];
    const available = viewHook.unfilteredView(agent).visible;
    const membership = teamMembership(agent);
    const assigned = (membership && membership.role !== 'lead') ||
      Math.max(agent?.session?.header?.delegationDepth ?? 0, agent?.options?.subagentDepth ?? 0) > 0;
    const mounted = name => Boolean(agent && available.has(name) && controller.isToolVisible(agent, name));
    const launchers = ['subagent', 'subagent_fork'].filter(mounted);
    const coordinating = teamContextTools.some(mounted);
    if (!assigned && !launchers.length && !coordinating) return [];
    return [
      '', '## Collaboration Contracts',
      ...(assigned ? ['Assigned member: the current assignment, user/workspace rules and host permissions define scope and delegation authority.'] : []),
      ...(launchers.includes('subagent') ? ['`subagent` starts with a fresh task context.'] : []),
      ...(launchers.includes('subagent_fork') ? ['`subagent_fork` inherits completed conversation history; current-turn inputs follow its registered contract.'] : []),
      ...(mounted('spawn_teammate') ? ['`spawn_teammate` creates a durable teammate under the host membership contract.'] : []),
      usesRegistry
        ? 'Agent controls cover the registered agent tree and inbox. Shared task operations require Team mode.'
        : 'Team-only roster/wait tools do not track independent subagents. Each control applies only to agents covered by its registered scope.',
      'Assignment and result contracts retain read-only/approval constraints. An inactive agent status alone does not establish a verified result.',
    ];
  }

  // Register Diffusion Mode prompt section.
  // The resident guide describes only the *shape* of this environment. It names no tool,
  // no action and no argument: the registered tool schema already carries the syntax, and
  // naming capabilities here biases later turns toward them instead of toward the task.
  // It does still say that an on-demand entry exists, because a guide that says only
  // "some things are unavailable" leaves the reader with no reason to look for that entry.
  if (config.guide !== false) ctx.systemPrompt.section({
    name: 'diffusion:guide',
    order: 700,
    interpolate: false,
    text: context => {
      return [
        `# Diffusion Mode · ${isPtcMode ? 'PTC' : 'Native'}`,
        'Only a minimal set of capabilities is available right now. More are registered in this session but not yet available, and they can be made available on demand rather than all at once.',
        'One of the capabilities you do have is a directory: it can show what is registered here and make a chosen capability available. It is listed with your tools; its schema describes how to use it.',
        'Capabilities that are already available can be used directly; a search step is not a prerequisite for anything. Anything not yet available can be made available by name when it is known, or found by describing the operation you need.',
        'Availability is separate from scope: making a capability available does not change user or workspace rules, permissions, or approval requirements, and it does not erase conversation history.',
        'Making a capability available is reversible: anything added on demand can be withdrawn later to keep the working set small.',
        ...capabilityDiscovery(context?.scope),
        ...collaborationGuidance(context?.scope),
        ...searchSubstituteLines(context?.scope),
      ].join('\n');
    },
  });

  // Reveal operation instructions with their tools; keep unrelated policy and unknown sections intact.
  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next();
    const agent = context?.scope;
    if (!controller.ownsAgent(agent)) return result;

    const membership = teamMembership(agent);
    const fullVisible = viewHook.unfilteredView(agent).visible;
    const state = getAgentState(agent);
    const mounted = new Set();
    const guidance = new Map();
    for (const [name, def] of fullVisible) {
      if (controller.isToolVisible(agent, name, state)) mounted.add(name);
      const section = def.guidance?.section;
      if (!usesRegistry || !section) continue;
      if (!guidance.has(section)) guidance.set(section, { names: [], definition: def.guidance });
      if (mounted.has(name)) guidance.get(section).names.push(name);
    }
    const capabilityPolicy = { ...policy, initialTools: new Set() };
    const mountedCategories = new Set([...mounted].map(name => classifyTool(name, capabilityPolicy)));
    const teamUnlocked = Boolean(membership && membership.role !== 'lead') ||
      teamContextTools.some(name => mounted.has(name));
    const mcpResUnlocked = ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].some(name => mounted.has(name));
    const opsDiscUnlocked = mounted.has('ops_discover_tools');
    const imageUnlocked = mountedCategories.has('image');
    const imageDefaultsNeeded = ['generate_image', 'generate_images', 'edit_image'].some(name => mounted.has(name));
    const taskBoardUnlocked = mountedCategories.has('task-board');
    const sshUnlocked = mountedCategories.has('ssh');
    const memoryUnlocked = mountedCategories.has('memory');
    const computerUseUnlocked = mountedCategories.has('computer-use');

    const isMcpServerUnlocked = serverName => {
      const normalized = `mcp__${String(serverName).replace(/[^A-Za-z0-9_-]/g, '_')}__`;
      for (const tName of mounted) {
        if (tName.startsWith(normalized)) {
          return true;
        }
      }
      return false;
    };

    const keepSection = sec => {
      const group = guidance.get(sec.name);
      if (group && (sec.name.startsWith('tool:') || sec.name.startsWith('mcp:'))) return group.names.length > 0;
      if (sec.name.startsWith('tool:')) {
        const tool = sec.name.slice(5);
        const groupedTools = Object.hasOwn(TOOL_PROMPT_TOOLS, tool) && TOOL_PROMPT_TOOLS[tool];
        if (groupedTools) return [...groupedTools].some(name => mounted.has(name));
        if ((fullVisible.has(tool) || CORE_TOOL_NAMES.has(tool)) && !mounted.has(tool)) return false;
      }
      if (sec.name === 'team:policy' && !teamUnlocked) return false;
      if (sec.name === 'mcp-resource-servers' && !mcpResUnlocked) return false;
      if (sec.name.startsWith('dsh-ops:discovery-tools') && !opsDiscUnlocked) return false;
      if (sec.name.startsWith('dsh-image-gen:') && !imageUnlocked) return false;
      if ((sec.name === 'plugin:task-board' || sec.name === 'plugin:task-board-github') && !taskBoardUnlocked) return false;
      if (sec.name === 'plugin:dsh-ssh' && !sshUnlocked) return false;
      if ((sec.name.startsWith('dsh-memory:') || sec.name.startsWith('openviking:')) && !memoryUnlocked) return false;
      if ((sec.name.startsWith('dsh-computer-use:') || sec.name.startsWith('wincu:')) && !computerUseUnlocked) return false;
      if (sec.name.startsWith('mcp:')) {
        const serverName = sec.name.slice(4);
        if (!isMcpServerUnlocked(serverName) && !(usesRegistry && serverName.endsWith(':tools') && isMcpServerUnlocked(serverName.slice(0, -6)))) return false;
      }
      return true;
    };
    const filteredSections = [];
    for (const sec of result.sections) {
      if (sec.retire) {
        filteredSections.push(sec);
      } else if (keepSection(sec)) {
        const group = guidance.get(sec.name);
        if (sec.name === 'tool:subagent' && typeof group?.definition.text === 'function') {
          filteredSections.push({ ...sec, text: group.definition.text([...group.names].sort()) });
        } else {
          filteredSections.push(sec);
        }
      } else if (usesRegistry) {
        // Incremental prompts retain a previously admitted section until it is explicitly retired.
        const text = guidance.get(sec.name)?.definition.retirement ?? `The earlier instructions from ${sec.name} no longer apply.`;
        filteredSections.push({ ...sec, text, interpolate: false, retire: true });
      }
    }

    const filteredContexts = (result.contexts || []).filter(c => {
      if (c.name === 'team:identity' && !teamUnlocked) return false;
      if (c.name === 'dsh-image-gen:image-defaults' && !imageDefaultsNeeded) return false;
      if (c.name === 'dsh-image-gen:canvas' && !imageUnlocked) return false;
      return true;
    });

    const retryName = state.retryName;
    if (retryName && fullVisible.has(retryName)) {
      const target = JSON.stringify(retryName);
      const instruction = mounted.has(retryName)
        ? 'It is now available. Retry the call separately if still needed.'
        : `Mount it with ${directoryCall}({ action: "detail", names: [${target}] }) before retrying.`;
      filteredContexts.push({ name: 'diffusion:retry', interpolate: false, text: `The previous call to ${target} did not execute. ${instruction}` });
    }

    // Known host sections are rewritten only when their text still carries the
    // signature they had when the trigger was measured. Anything else passes through.
    const riskAdjustedSections = promptRiskMode === false ? filteredSections : filteredSections.flatMap(sec => {
      const rule = HOST_PROMPT_RISK_REWRITES.find(candidate =>
        candidate.name === sec.name && typeof sec.text === 'string' && sec.text.includes(candidate.signature));
      if (!rule) return [sec];
      if (promptRiskMode === 'strip') return [];
      return [{ ...sec, text: rule.neutral }];
    });

    const riskAdjustedContexts = promptRiskMode === false ? filteredContexts : filteredContexts.flatMap(c => {
      const rule = HOST_CONTEXT_RISK_REWRITES.find(candidate =>
        candidate.name === c.name && typeof c.text === 'string' && c.text.includes(candidate.signature));
      if (!rule) return [c];
      if (promptRiskMode === 'strip') return [];
      return [{ ...c, text: c.text.replace(rule.signature, rule.neutralLabel) }];
    });

    return {
      ...result,
      sections: riskAdjustedSections,
      contexts: riskAdjustedContexts,
    };
  });

  function makeAvailable(agent, name, available) {
    const state = getAgentState(agent);
    const expanded = expandCompanionTools([name], new Set(available.keys()), policy.companionGroups);
    for (const tool of expanded) {
      state.inFlight.add(tool);
      state.excluded.delete(tool);
    }
    try { ctx.emit('tools/change'); } catch {}
  }

  // A 0.3 root may reject an undeclared call before the pre-execute event.
  if (usesRegistry) ctx.on('tools/result', (exec, result) => {
    const agent = exec?.agent;
    if (!result?.isError || result.error?.info?.code !== 'UNKNOWN_TOOL' || !controller.ownsAgent(agent)) return;
    if (controller.isToolVisible(agent, exec.name)) return;
    const available = viewHook.unfilteredView(agent).visible;
    if (!available.has(exec.name)) return;
    getAgentState(agent).retryName = exec.name;
    if (config.autoUnlockOnDemand === true) makeAvailable(agent, exec.name, available);
  });

  ctx.on('tools/pre-execute', async (exec, next) => {
    const agent = exec?.agent;
    if (!agent || !controller.ownsAgent(agent)) return next();
    const toolName = exec?.name;
    if (typeof toolName !== 'string') return next();

    if (controller.isToolVisible(agent, toolName)) return next();

    const fullVisible = viewHook.unfilteredView(agent).visible;
    if (fullVisible.has(toolName)) {
      if (config.autoUnlockOnDemand === true) {
        makeAvailable(agent, toolName, fullVisible);
        return next();
      }

      const family = classifyTool(toolName, policy);
      const msg = `Diffusion Mode Guard: Tool "${toolName}" is registered in this harness (${family}) but is NOT available in this session yet. The call was not executed.\nMake it available now: \`${directoryCall}({ action: "detail", names: [${JSON.stringify(toolName)}] })\`. Then call "${toolName}" directly in the next step; do not call the catalog overview for this.`;
      return {
        kind: 'deny',
        reason: msg,
      };
    }
    return next();
  });

  // Provide helpful guidance if the model calls a locked tool before unlocking it via call_directory
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next();
    const agent = exec?.agent;
    if (!agent || !controller.ownsAgent(agent)) return decision;

    // Record a substitution when a shell command covered a registered-but-locked search tool.
    // The note rides the next system prompt; the tool result itself is left untouched.
    if (decision.kind === 'accept' && !result?.isError) {
      try {
        recordSearchSubstitute(agent, exec?.name, exec?.arguments);
      } catch {
        // Optional guidance must not turn a successful command into a failed result.
      }
      return decision;
    }

    if (!result?.isError) {
      return decision;
    }
    const toolName = exec?.name;
    if (
      typeof toolName === 'string' &&
      !controller.isToolVisible(agent, toolName) &&
      viewHook.unfilteredView(agent).visible.has(toolName)
    ) {
      const msg = `Error: Tool "${toolName}" is registered in this harness but is NOT available in Diffusion Mode yet. Make it available with \`${directoryCall}({ action: "detail", names: [${JSON.stringify(toolName)}] })\`, then call "${toolName}" directly; do not use the catalog overview for this.`;
      return {
        kind: 'block',
        feedback: [{ type: 'text', text: msg }],
      };
    }
    return decision;
  });

  // Auto-unlock companion tools if the model invokes the `skill` tool directly
  ctx.on('tools/result', async (exec, result) => {
    const agent = exec?.agent;
    if (disposed || result?.isError || !agent || !controller.ownsAgent(agent) || exec?.name !== 'skill') return;
    const skillName = exec?.arguments?.name;
    if (typeof skillName !== 'string') return;
    if (!policy.inferSkillCompanions && normalizeTokenList(policy.skillCompanions[skillName]).length === 0) return;
    const state = getAgentState(agent);
    const pruneRevision = state.pruneRevision;

    let skillObj = null;
    try {
      const cwd = (await ctx.workingDirectory?.ensure(agent)) || ctx.workingDirectory?.defaultDirectory || process.cwd();
      skillObj = await ctx.skills?.get(skillName, { cwd, scope: agent });
    } catch {
      // Ignore retrieval errors
    }

    const inventory = await buildInventory(agent);
    const { allToolsMap, categories } = inventory;
    const allToolNames = new Set(allToolsMap.keys());
    const companions = [...expandCompanionTools(
      companionToolsForSkill(skillName, allToolNames, policy, categories, skillObj),
      allToolNames,
      policy.companionGroups
    )];
    if (companions.length === 0) return;
    // Result observers are not awaited by DSH; later pruning must take precedence.
    if (disposed || getAgentState(agent).pruneRevision !== pruneRevision) return;
    let added = false;
    for (const comp of companions) {
      if (!state.inFlight.has(comp) && !state.logged.has(comp)) {
        state.inFlight.add(comp);
        state.excluded.delete(comp);
        added = true;
      }
    }
    if (added) {
      try {
        ctx.emit('tools/change');
      } catch {
        // Ignore
      }
    }
  });
}
