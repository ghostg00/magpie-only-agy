// Magpie gateway middleware: restrict agy-cli / agy-tui (or the whole gateway)
// to genuine Antigravity (agy CLI / TUI) requests, blocking other agents even
// when they are protocol-translated to Gemini API format.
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
//   requireIdentity: true  - require agy <identity> + You are Antigravity + tags
//   minSystemTags:   3     - minimum agy structural XML tags in systemInstruction
//   checkThirdParty: true  - reject known 3rd-party agent system prompt signatures
//   checkTools:      true  - reject known non-agy tool names (Bash, apply_patch...)
//   requireTools:    true  - require agy core tool names in functionDeclarations
//   minAgyTools:     2     - minimum matching agy core tools when requireTools=true
//   checkUserTags:   true  - require <USER_REQUEST> or <SYSTEM_MESSAGE> in first user turn
//   requireCaller:   false - also require ctx.caller.agent / ctx.agent in ["agy","antigravity"]
//   status:          403   - HTTP status code on reject (400-599)
//   message:         ""    - custom reject message prefix (optional)

const DEFAULT_PROVIDERS = ["agy-cli", "agy-tui", "antigravity"]

const AGY_STRUCTURAL_TAGS = [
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

// Built-in tool names characteristic of genuine agy CLI / TUI sessions
// (main agent, subagents, and swarm workers).
const AGY_CORE_TOOLS = [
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
    ctx.state.reason = verdict.reason
    ctx.state.scope = o.scope
    ctx.state.providers = o.providers
  }

  if (verdict.ok) return

  if (o.scope === "all") {
    rejectWith(ctx, o, verdict.reason)
    return
  }

  // scope === "providers": immediately reject direct requests naming a
  // protected provider (e.g. "agy-cli/gemini-4-neon", "agy-tui/...").
  // Bare model names and routing groups are handled per-candidate in onAccount.
  const reqModel = requestedModel(body, ctx)
  const targetProvider = providerPrefixOf(reqModel)
  if (targetProvider && isProtectedProvider(targetProvider, o.providers)) {
    rejectWith(ctx, o, verdict.reason + " (provider: " + targetProvider + ")")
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
  const status = typeof o.status === "number" && o.status >= 400 && o.status <= 599
    ? Math.floor(o.status)
    : 403
  return {
    scope: o.scope === "all" ? "all" : "providers",
    providers,
    requireIdentity: o.requireIdentity !== false,
    minSystemTags: typeof o.minSystemTags === "number" && o.minSystemTags >= 0 ? o.minSystemTags : 3,
    checkThirdParty: o.checkThirdParty !== false,
    checkTools: o.checkTools !== false,
    requireTools: o.requireTools !== false,
    minAgyTools: typeof o.minAgyTools === "number" && o.minAgyTools >= 0 ? o.minAgyTools : 2,
    checkUserTags: o.checkUserTags !== false,
    requireCaller: o.requireCaller === true,
    status,
    message: typeof o.message === "string" ? o.message.trim() : "",
  }
}

function inspectAgyRequest(body, ctx, o) {
  const proto = ctx && typeof ctx.protocol === "string" ? ctx.protocol.toLowerCase() : ""
  if (proto !== "gemini") {
    return { ok: false, reason: "protocol must be gemini, got " + (proto || "unknown") }
  }

  if (o.requireCaller) {
    const callerAgent = ((ctx && ctx.caller && ctx.caller.agent) || (ctx && ctx.agent) || "").toLowerCase()
    if (callerAgent !== "agy" && callerAgent !== "antigravity") {
      return { ok: false, reason: "caller agent must be agy, got " + (callerAgent || "unknown") }
    }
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

  if (o.requireIdentity) {
    if (!sysLower.includes("<identity>") || !sysLower.includes("you are antigravity")) {
      return { ok: false, reason: "missing Antigravity <identity> header in systemInstruction" }
    }
    let tagHits = 0
    for (const tag of AGY_STRUCTURAL_TAGS) {
      if (sysLower.includes(tag)) tagHits++
    }
    if (tagHits < o.minSystemTags) {
      return { ok: false, reason: "insufficient Antigravity structural tags in systemInstruction (" + tagHits + "/" + o.minSystemTags + ")" }
    }
  }

  if (o.checkTools || o.requireTools) {
    const toolNames = extractToolNames(body)
    if (o.checkTools && toolNames.length > 0) {
      const forbiddenSet = toMap(FORBIDDEN_TOOLS)
      for (const name of toolNames) {
        if (forbiddenSet[name]) {
          return { ok: false, reason: "blocked non-agy tool declaration: " + name }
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
  }

  if (o.checkUserTags) {
    const firstUser = extractFirstUserText(body)
    if (!firstUser.includes("<USER_REQUEST>") && !firstUser.includes("<SYSTEM_MESSAGE>")) {
      return { ok: false, reason: "missing <USER_REQUEST> or <SYSTEM_MESSAGE> wrapper in first user message" }
    }
  }

  return { ok: true, reason: "" }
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

function toMap(list) {
  const m = {}
  for (const x of list) m[x] = true
  return m
}

function rejectWith(ctx, o, reason) {
  if (!ctx || typeof ctx.reject !== "function") return
  const prefix = o.message || "only genuine Antigravity (agy CLI/TUI) requests are allowed"
  ctx.reject(o.status, prefix + ": " + reason)
}
