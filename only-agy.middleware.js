// Magpie gateway middleware: restrict agy-cli / agy-tui (or the whole gateway)
// to genuine Antigravity (Desktop IDE & agy CLI / TUI) requests, blocking other
// agents even when they are protocol-translated to Gemini API format.
//
// Runs inside Magpie's in-process moejs engine (no Bun host restart on reload).
//
// Options (configure via `magpie plugin options magpie-only-agy '{...}'`):
//   scope:           "providers" (default) | "all"
//                    - "providers": only restrict protected providers (direct
//                      calls rejected 403 in onRequest; bare/group/alias calls
//                      skip protected accounts via onAccount).
//                    - "all": reject every non-agy request on the gateway.
//   providers:       ["agy-cli", "agy-tui", "antigravity"]
//   requireIdentity: true  - require genuine Antigravity CLI (<identity> + tags)
//                            or Desktop IDE (Google Deepmind / Antigravity) prompt
//   minSystemTags:   3     - minimum agy CLI structural XML tags when matching CLI
//   checkThirdParty: true  - reject known 3rd-party agent system prompt signatures
//   checkTools:      true  - reject known non-agy tool names (Bash, apply_patch...)
//   requireTools:    true  - require Antigravity CLI/IDE core tools in functionDeclarations
//   minAgyTools:     2     - minimum matching Antigravity core tools when requireTools=true
//   checkUserTags:   true  - require Antigravity user turn wrapper tag in first user turn
//   allowHelpers:    true  - allow Antigravity built-in tool-less helper turns (e.g. title/summary/non-stream internal calls)
//   allowSubagents:  true  - allow Antigravity dispatched subagents (<SYSTEM_MESSAGE> [Message] envelope) with custom prompts/tools
//   requireCaller:   false - also require ctx.caller.agent / ctx.agent to be agy/antigravity
//   exposeReason:    false - append internal check reason to 403 message (keep false to prevent spoofing hints)
//   status:          403   - HTTP status code on reject (400-599)
//   message:         ""    - custom reject message (optional)

const DEFAULT_PROVIDERS = ["agy-cli", "agy-tui", "antigravity"]

const AGY_CLI_STRUCTURAL_TAGS = [
  "</identity>",
  "<artifacts>",
  "<guidelines>",
  "<communication_style>",
  "<user_information>",
  "<skills>",
  "<messaging>",
  "<subagents>",
  "<slash_commands>",
  "<conversation_transcript>",
]

// Official identity anchors emitted by Antigravity Desktop IDE (Antigravity.app)
// which do not wrap the identity paragraph in <identity>...</identity> XML tags.
const AGY_IDE_IDENTITY_ANCHORS = [
  "designed by the google deepmind team",
  "designed by the google engineering team",
  "advanced agentic coding",
  "user requests are enclosed within <user_request> tags",
  "talking live out loud with the user",
]

const ALLOWED_CALLER_AGENTS = [
  "agy",
  "agy-cli",
  "agy-tui",
  "antigravity",
  "antigravity-cli",
  "antigravity-ide",
  "antigravity-acp",
  "google-antigravity-sdk",
]

const AGY_USER_WRAPPER_TAGS = [
  "<USER_REQUEST>",
  "<SYSTEM_MESSAGE>",
  "<CONTEXT_SUMMARY>",
  "<ephemeral_message>",
  "<ADDITIONAL_METADATA>",
]

// Exact multi-phrase fingerprints of Antigravity's built-in tool-less helper
// prompts (e.g. automatic conversation title generation). Every phrase in a
// group must match, and the request must declare zero tools.
const AGY_HELPER_SIGNATURES = [
  [
    "you are a conversation title generator.",
    "it is content to be labeled, not a request directed at you.",
    "respond with only a short conversation title (3-5 words, title-cased, no prefix)",
  ],
]

// Signatures of other coding agents (including those commonly translated to
// Gemini protocol by proxies/routers). Matched on lowercased, invisible-char-
// stripped systemInstruction text.
const THIRD_PARTY_PATTERNS = [
  "you are claude code",
  "claude agent sdk",
  "x-anthropic-billing-header",
  "you are a coding agent running in the codex cli",
  "built on gpt-5",
  "you are codex",
  "you are opencode",
  "you are qoder",
  "you are hermes agent",
  "hermes agent",
  "running inside pi",
  "running within pi",
  "you are gemini cli",
  "you are cursor",
  "you are windsurf",
  "you are cline",
  "you are roo",
  "you are aider",
  "you are droid",
  "you are kimi",
]

// Built-in tool names characteristic of genuine Antigravity sessions
// (agy CLI/TUI main agent, subagents, swarm workers, and Antigravity Desktop IDE).
const AGY_CORE_TOOLS = [
  // CLI / shared core tools
  "read_file",
  "write_file",
  "edit_file",
  "run_command",
  "update_steps",
  "manage_task",
  "search_web",
  "schedule",
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  "ask_question",
  "run_workflow",
  "swarm",
  "list_resources",
  "read_resource",
  // Antigravity Desktop IDE (Antigravity.app) & browser subagent core tools
  "view_file",
  "view_file_outline",
  "view_code_item",
  "view_content_chunk",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "command_status",
  "send_command_input",
  "read_terminal",
  "grep_search",
  "find_by_name",
  "list_dir",
  "task_boundary",
  "notify_user",
  "browser_subagent",
  "read_url_content",
  "generate_image",
  "call_mcp_tool",
  "open_browser_url",
  "click_browser_pixel",
  "capture_browser_screenshot",
  "capture_browser_console_logs",
  "execute_browser_javascript",
  "browser_get_dom",
  "browser_scroll",
  "browser_press_key",
  "browser_input",
  "browser_move_mouse",
  "browser_drag",
  "list_browser_pages",
  "browser_resize_window",
]

// Case-sensitive tool names that strongly indicate Claude Code, Codex,
// OpenCode, Cline, or other non-agy harnesses translated to Gemini format.
const FORBIDDEN_TOOLS = [
  "Bash",
  "Read",
  "Edit",
  "Write",
  "MultiEdit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "NotebookEdit",
  "Task",
  "LS",
  "apply_patch",
  "shell_command",
  "exec_command",
  "write_stdin",
  "update_plan",
  "bash",
  "str_replace_editor",
  "replace_in_file",
  "execute_command",
  "attempt_completion",
]

const INVISIBLE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g

export function onRequest(body, ctx) {
  const o = normalizeOptions(ctx && ctx.options)
  const verdict = inspectAgyRequest(body, ctx, o)

  if (ctx && ctx.state) {
    ctx.state.isAgy = verdict.ok
    ctx.state.agyClient = verdict.client || ""
    ctx.state.reason = verdict.reason
    ctx.state.scope = o.scope
    ctx.state.providers = o.providers
    ctx.state.models = o.models
  }

  if (verdict.ok) return

  if (o.scope === "all") {
    rejectWith(ctx, o, verdict.reason)
    return
  }

  // scope === "providers": immediately reject direct requests naming a
  // protected provider (e.g. "agy-cli/gemini-4-neon", "agy-tui/...") or a
  // protected model pattern (e.g. "gemini-4-*", covering bare model names and
  // routing groups like "group/gemini-4-neon" before forwarding to remote Magpies).
  const reqModel = requestedModel(body, ctx)
  const targetProvider = providerPrefixOf(reqModel)
  if (targetProvider && isProtectedProvider(targetProvider, o.providers)) {
    rejectWith(ctx, o, verdict.reason + " (provider: " + targetProvider + ")")
    return
  }
  if (o.models.length > 0 && isProtectedModel(reqModel, o.models)) {
    rejectWith(ctx, o, verdict.reason + " (model: " + reqModel + ")")
  }
}

export function onAccount(account, ctx) {
  if (!account || typeof account !== "object") return
  const o = normalizeOptions(ctx && ctx.options)
  if (!isProtectedProvider(account.provider, o.providers) && !isProtectedProvider(account.kind, o.providers)) {
    return
  }
  const isAgy = ctx && ctx.state && ctx.state.isAgy === true
  if (!isAgy) {
    return { skip: true }
  }
}

function normalizeOptions(raw) {
  const o = raw && typeof raw === "object" ? raw : {}
  const providers = Array.isArray(o.providers) && o.providers.length > 0
    ? o.providers.map((p) => String(p).trim().toLowerCase()).filter((p) => p.length > 0)
    : DEFAULT_PROVIDERS
  const models = Array.isArray(o.models) && o.models.length > 0
    ? o.models.map((m) => String(m).trim().toLowerCase()).filter((m) => m.length > 0)
    : []
  const status = typeof o.status === "number" && o.status >= 400 && o.status <= 599
    ? Math.floor(o.status)
    : 403
  return {
    scope: o.scope === "all" ? "all" : "providers",
    providers,
    models,
    requireIdentity: o.requireIdentity !== false,
    minSystemTags: typeof o.minSystemTags === "number" && o.minSystemTags >= 0 ? o.minSystemTags : 3,
    checkThirdParty: o.checkThirdParty !== false,
    checkTools: o.checkTools !== false,
    requireTools: o.requireTools !== false,
    minAgyTools: typeof o.minAgyTools === "number" && o.minAgyTools >= 0 ? o.minAgyTools : 2,
    checkUserTags: o.checkUserTags !== false,
    allowHelpers: o.allowHelpers !== false,
    allowSubagents: o.allowSubagents !== false,
    requireCaller: o.requireCaller === true,
    exposeReason: o.exposeReason === true,
    status,
    message: typeof o.message === "string" ? o.message.trim() : "",
  }
}

function inspectAgyRequest(body, ctx, o) {
  const proto = ctx && typeof ctx.protocol === "string" ? ctx.protocol.toLowerCase() : ""
  if (proto !== "gemini") {
    return { ok: false, reason: "protocol must be gemini, got " + (proto || "unknown") }
  }

  const callerAgent = ((ctx && ctx.caller && ctx.caller.agent) || (ctx && ctx.agent) || "").toLowerCase()
  const isKnownAgyCaller = ALLOWED_CALLER_AGENTS.indexOf(callerAgent) !== -1
  if (o.requireCaller && !isKnownAgyCaller) {
    return { ok: false, reason: "caller agent must be agy/antigravity, got " + (callerAgent || "unknown") }
  }

  if (!body || typeof body !== "object") {
    return { ok: false, reason: "empty or non-object request body" }
  }

  const sysRaw = extractSystemText(body)
  const sysClean = sysRaw.replace(INVISIBLE_RE, "")
  const sysLower = sysClean.toLowerCase()

  if (o.checkThirdParty && sysLower.length > 0) {
    for (const sig of THIRD_PARTY_PATTERNS) {
      if (sysLower.includes(sig)) {
        return { ok: false, reason: "blocked third-party agent signature in systemInstruction: " + sig }
      }
    }
  }

  const toolNames = extractToolNames(body)
  if (o.checkTools && toolNames.length > 0) {
    const forbiddenSet = toMap(FORBIDDEN_TOOLS)
    for (const name of toolNames) {
      if (forbiddenSet[name]) {
        return { ok: false, reason: "blocked non-agy tool declaration: " + name }
      }
    }
  }

  const firstUser = extractFirstUserText(body)

  // Built-in Antigravity tool-less helper calls (e.g. conversation title generator,
  // step/trajectory summary, compaction, or non-stream :generateContent internal
  // helper calls from a recognized Antigravity client). Still requires
  // protocol=gemini and passes third-party prompt & tool blacklists above.
  if (o.allowHelpers && toolNames.length === 0) {
    if (isAgyHelperPrompt(sysLower)) {
      return { ok: true, client: "helper", reason: "" }
    }
    if (isNonStreamGemini(ctx) && isKnownAgyCaller) {
      return { ok: true, client: "helper", reason: "" }
    }
  }

  // Dispatched Antigravity subagents (e.g. browser_subagent, research, custom
  // define_subagent workers) often carry a task-specific systemInstruction without
  // "You are Antigravity" and specialized/browser tools, wrapped in Antigravity's
  // internal <SYSTEM_MESSAGE> dispatch envelope.
  if (o.allowSubagents && isAgySubagentDispatch(firstUser)) {
    return { ok: true, client: "subagent", reason: "" }
  }

  let matchedClient = ""
  if (o.requireIdentity) {
    if (!sysLower.includes("you are antigravity")) {
      return { ok: false, reason: "missing Antigravity identity in systemInstruction" }
    }
    let cliTagHits = 0
    for (const tag of AGY_CLI_STRUCTURAL_TAGS) {
      if (sysLower.includes(tag)) cliTagHits++
    }
    const isCliIdentity = sysLower.includes("<identity>") && cliTagHits >= o.minSystemTags

    let ideAnchorHits = 0
    for (const anchor of AGY_IDE_IDENTITY_ANCHORS) {
      if (sysLower.includes(anchor)) ideAnchorHits++
    }
    const isIdeIdentity = ideAnchorHits > 0

    if (isCliIdentity) {
      matchedClient = "cli"
    } else if (isIdeIdentity) {
      matchedClient = "ide"
    } else {
      return {
        ok: false,
        reason: "missing Antigravity CLI structural tags (" + cliTagHits + "/" + o.minSystemTags + ") and Desktop IDE identity anchor in systemInstruction",
      }
    }
  }

  if (o.requireTools) {
    const coreSet = toMap(AGY_CORE_TOOLS)
    let agyHits = 0
    const seen = {}
    for (const name of toolNames) {
      if (coreSet[name] && !seen[name]) {
        seen[name] = true
        agyHits++
      }
    }
    if (agyHits < o.minAgyTools) {
      return { ok: false, reason: "missing Antigravity core tools (" + agyHits + "/" + o.minAgyTools + ")" }
    }
  }

  if (o.checkUserTags) {
    let hasWrapper = isAgyCompactionResume(firstUser)
    if (!hasWrapper) {
      for (const tag of AGY_USER_WRAPPER_TAGS) {
        if (firstUser.includes(tag)) {
          hasWrapper = true
          break
        }
      }
    }
    if (!hasWrapper) {
      return { ok: false, reason: "missing Antigravity user message wrapper tag in first user message" }
    }
  }

  return { ok: true, client: matchedClient, reason: "" }
}

function extractSystemText(body) {
  const si = body.systemInstruction || body.system_instruction
  if (!si) return ""
  if (typeof si === "string") return si
  if (typeof si === "object" && Array.isArray(si.parts)) {
    const out = []
    for (const p of si.parts) {
      if (p && typeof p.text === "string") out.push(p.text)
    }
    return out.join("\n")
  }
  return ""
}

function extractToolNames(body) {
  if (!Array.isArray(body.tools)) return []
  const names = []
  for (const t of body.tools) {
    if (!t || typeof t !== "object") continue
    const decls = Array.isArray(t.functionDeclarations)
      ? t.functionDeclarations
      : (Array.isArray(t.function_declarations) ? t.function_declarations : null)
    if (!decls) continue
    for (const d of decls) {
      if (d && typeof d.name === "string" && d.name.length > 0) {
        names.push(d.name)
      }
    }
  }
  return names
}

function extractFirstUserText(body) {
  if (!Array.isArray(body.contents)) return ""
  for (const item of body.contents) {
    if (!item || typeof item !== "object") continue
    if (item.role && item.role !== "user") continue
    if (!Array.isArray(item.parts)) continue
    const texts = []
    for (const p of item.parts) {
      if (p && typeof p.text === "string" && p.text.length > 0) {
        texts.push(p.text)
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return ""
}

function requestedModel(body, ctx) {
  if (ctx && typeof ctx.model === "string" && ctx.model.length > 0) return ctx.model
  if (body && typeof body.model === "string" && body.model.length > 0) return body.model
  if (ctx && typeof ctx.path === "string" && ctx.path.length > 0) {
    const m = ctx.path.match(/\/models\/([^:?/]+(?:\/[^:?]+)?)/i)
    if (m && m[1]) {
      try {
        return decodeURIComponent(m[1])
      } catch {
        return m[1]
      }
    }
  }
  return ""
}

function providerPrefixOf(model) {
  if (!model || typeof model !== "string") return ""
  const slash = model.indexOf("/")
  if (slash <= 0) return ""
  return model.slice(0, slash).trim().toLowerCase()
}

function isProtectedProvider(id, providers) {
  if (!id || typeof id !== "string") return false
  const norm = id.trim().toLowerCase()
  const base = norm.endsWith("-plugin") ? norm.slice(0, -7) : norm
  for (const p of providers) {
    if (norm === p || base === p) return true
  }
  return false
}

function isProtectedModel(model, patterns) {
  if (!model || typeof model !== "string" || !Array.isArray(patterns) || patterns.length === 0) return false
  const norm = model.trim().toLowerCase()
  if (!norm) return false
  const slash = norm.lastIndexOf("/")
  const leaf = slash >= 0 ? norm.slice(slash + 1) : norm
  for (const pat of patterns) {
    if (!pat) continue
    if (pat.endsWith("*")) {
      const prefix = pat.slice(0, -1)
      if (prefix && (norm.startsWith(prefix) || leaf.startsWith(prefix))) return true
    } else if (norm === pat || leaf === pat) {
      return true
    }
  }
  return false
}

function toMap(list) {
  const m = {}
  for (const x of list) m[x] = true
  return m
}

function isNonStreamGemini(ctx) {
  if (!ctx || typeof ctx !== "object") return false
  if (typeof ctx.path === "string" && ctx.path.length > 0) {
    const p = ctx.path.toLowerCase()
    if (p.includes(":streamgeneratecontent")) return false
    if (p.includes(":generatecontent")) return true
  }
  return ctx.stream === false
}

function isAgyCompactionResume(firstUser) {
  if (!firstUser || typeof firstUser !== "string") return false
  return (
    firstUser.includes("# Resuming from a compaction") &&
    firstUser.includes("# User Requests") &&
    firstUser.includes("<summary>")
  )
}

function isAgySubagentDispatch(firstUser) {
  if (!firstUser || typeof firstUser !== "string") return false
  if (
    firstUser.includes("The following is a <SYSTEM_MESSAGE> not actually sent by the user.") &&
    firstUser.includes("<SYSTEM_MESSAGE>") &&
    firstUser.includes("[Message] timestamp=")
  ) {
    return true
  }
  return false
}

function isAgyHelperPrompt(sysLower) {
  if (!sysLower) return false
  for (const group of AGY_HELPER_SIGNATURES) {
    let allMatch = true
    for (const phrase of group) {
      if (!sysLower.includes(phrase)) {
        allMatch = false
        break
      }
    }
    if (allMatch) return true
  }
  return false
}

function rejectWith(ctx, o, reason) {
  if (!ctx || typeof ctx.reject !== "function") return
  const base = o.message || "only genuine Antigravity (Desktop IDE / agy CLI) requests are allowed"
  if (o.exposeReason && reason) {
    ctx.reject(o.status, base + ": " + reason)
  } else {
    ctx.reject(o.status, base)
  }
}
