import test from "node:test"
import assert from "node:assert/strict"
import { onRequest, onAccount } from "./only-agy.middleware.js"

function makeCtx(overrides = {}) {
  let rejected = null
  const ctx = {
    protocol: "gemini",
    model: "agy-cli/gemini-4-neon",
    stream: true,
    path: "/v1beta/models/agy-cli/gemini-4-neon:streamGenerateContent",
    agent: "other",
    caller: { agent: "other", name: "other", via: [] },
    options: {},
    state: {},
    reject(status, message) {
      rejected = { status, message }
    },
    ...overrides,
  }
  return { ctx, getRejected: () => rejected }
}

function genuineAgyBody(overrides = {}) {
  return {
    systemInstruction: {
      role: "user",
      parts: [
        {
          text: [
            "<identity>",
            "You are Antigravity, a powerful agentic AI assistant designed by the Google Deepmind team.",
            "</identity>",
            "<artifacts>Use artifacts for long reports.</artifacts>",
            "<guidelines>Follow behavioral guidelines.</guidelines>",
            "<communication_style>Keep responses concise.</communication_style>",
            "<user_information>OS: mac</user_information>",
          ].join("\n"),
        },
      ],
    },
    contents: [
      {
        role: "user",
        parts: [{ text: "<USER_REQUEST>\nFix the bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>" }],
      },
    ],
    tools: [
      {
        functionDeclarations: [
          { name: "read_file", description: "Read file" },
          { name: "run_command", description: "Run shell" },
          { name: "write_file", description: "Write file" },
          { name: "edit_file", description: "Edit file" },
          { name: "update_steps", description: "Checklist" },
        ],
      },
    ],
    ...overrides,
  }
}

test("allows genuine agy CLI/TUI main session on agy-cli and agy-tui", () => {
  const { ctx, getRejected } = makeCtx({ model: "agy-cli/gemini-4-neon" })
  onRequest(genuineAgyBody(), ctx)
  assert.equal(getRejected(), null)
  assert.equal(ctx.state.isAgy, true)
  assert.equal(onAccount({ provider: "agy-cli", kind: "plugin", model: "gemini-4-neon" }, ctx), undefined)
  assert.equal(onAccount({ provider: "agy-tui", kind: "plugin", model: "gemini-4-neon" }, ctx), undefined)
})

test("allows genuine agy subagent / swarm session with <SYSTEM_MESSAGE>", () => {
  const body = genuineAgyBody({
    contents: [{ role: "user", parts: [{ text: "<SYSTEM_MESSAGE>\nSubagent brief\n</SYSTEM_MESSAGE>" }] }],
  })
  const { ctx, getRejected } = makeCtx({ model: "agy-tui/gemini-4-carbon" })
  onRequest(body, ctx)
  assert.equal(getRejected(), null)
  assert.equal(ctx.state.isAgy, true)
  assert.equal(onAccount({ provider: "agy-tui", kind: "plugin", model: "gemini-4-carbon" }, ctx), undefined)
})

test("rejects non-gemini protocol (Claude Code / OpenAI Chat / Codex) targeting agy-cli directly", () => {
  for (const protocol of ["anthropic", "chat", "responses"]) {
    const { ctx, getRejected } = makeCtx({ protocol, model: "agy-cli/claude-opus" })
    onRequest({ model: "agy-cli/claude-opus", messages: [{ role: "user", content: "hi" }] }, ctx)
    assert.equal(ctx.state.isAgy, false)
    assert.equal(getRejected()?.status, 403)
    assert.match(getRejected()?.message, /protocol must be gemini/)
  }
})

test("allows non-agy clients to use non-protected providers in default scope=providers mode", () => {
  const { ctx, getRejected } = makeCtx({ protocol: "anthropic", model: "claude/claude-sonnet" })
  onRequest({ model: "claude/claude-sonnet", messages: [{ role: "user", content: "hi" }] }, ctx)
  assert.equal(getRejected(), null)
  assert.equal(ctx.state.isAgy, false)
  // Non-protected account passes; protected accounts in routing group are skipped
  assert.equal(onAccount({ provider: "claude", kind: "claude", model: "claude-sonnet" }, ctx), undefined)
  assert.deepEqual(onAccount({ provider: "agy-cli", kind: "plugin", model: "claude-sonnet" }, ctx), { skip: true })
  assert.deepEqual(onAccount({ provider: "agy-tui", kind: "plugin", model: "claude-sonnet" }, ctx), { skip: true })
  assert.deepEqual(onAccount({ provider: "agy-cli-plugin", kind: "plugin", model: "claude-sonnet" }, ctx), { skip: true })
  assert.deepEqual(onAccount({ provider: "antigravity", kind: "antigravity", model: "claude-sonnet" }, ctx), { skip: true })
})

test("blocks protocol-translated Claude Code in Gemini format (system prompt & PascalCase tools)", () => {
  const translatedClaude = {
    systemInstruction: {
      parts: [{ text: "You are Claude Code, Anthropic's official CLI for Claude." }],
    },
    contents: [{ role: "user", parts: [{ text: "Fix this repo" }] }],
    tools: [{ functionDeclarations: [{ name: "Bash" }, { name: "Read" }, { name: "Edit" }] }],
  }
  const { ctx, getRejected } = makeCtx({ protocol: "gemini", model: "agy-cli/gemini-4-neon" })
  onRequest(translatedClaude, ctx)
  assert.equal(ctx.state.isAgy, false)
  assert.equal(getRejected()?.status, 403)
  assert.match(getRejected()?.message, /third-party agent signature/)
})

test("blocks zero-width obfuscated third-party signature even if agy tags are copied", () => {
  const body = genuineAgyBody()
  body.systemInstruction.parts[0].text += "\nYou\u200B are\u200B Claude\u200B Code"
  const { ctx, getRejected } = makeCtx({ model: "agy-tui/gemini-4-neon" })
  onRequest(body, ctx)
  assert.equal(ctx.state.isAgy, false)
  assert.equal(getRejected()?.status, 403)
  assert.match(getRejected()?.message, /third-party agent signature/)
})

test("blocks protocol-translated Gemini request that copies agy prompt but sends Codex/Claude tools", () => {
  const body = genuineAgyBody({
    tools: [{ functionDeclarations: [{ name: "read_file" }, { name: "write_file" }, { name: "apply_patch" }] }],
  })
  const { ctx, getRejected } = makeCtx({ model: "agy-cli/gemini-4-neon" })
  onRequest(body, ctx)
  assert.equal(ctx.state.isAgy, false)
  assert.equal(getRejected()?.status, 403)
  assert.match(getRejected()?.message, /blocked non-agy tool declaration: apply_patch/)
})

test("blocks raw Gemini SDK / curl script without agy identity, tools, or user wrapper", () => {
  const rawGemini = {
    systemInstruction: { parts: [{ text: "You are a helpful assistant." }] },
    contents: [{ role: "user", parts: [{ text: "hello" }] }],
  }
  const { ctx, getRejected } = makeCtx({ protocol: "gemini", model: "agy-cli/gemini-4-neon" })
  onRequest(rawGemini, ctx)
  assert.equal(ctx.state.isAgy, false)
  assert.equal(getRejected()?.status, 403)
})

test("blocks bare model name / routing group from reaching agy-cli via onAccount", () => {
  const rawGemini = {
    contents: [{ role: "user", parts: [{ text: "hello" }] }],
  }
  const { ctx, getRejected } = makeCtx({ protocol: "gemini", model: "group/smart" })
  onRequest(rawGemini, ctx)
  // Does not 403 the whole group in scope=providers mode so fallback providers can serve
  assert.equal(getRejected(), null)
  assert.equal(ctx.state.isAgy, false)
  // Skips agy-cli and agy-tui accounts inside the group
  assert.deepEqual(onAccount({ provider: "agy-cli", kind: "plugin", model: "gemini-4-neon" }, ctx), { skip: true })
  assert.deepEqual(onAccount({ provider: "agy-tui", kind: "plugin", model: "gemini-4-neon" }, ctx), { skip: true })
  assert.equal(onAccount({ provider: "google", kind: "gemini", model: "gemini-4-neon" }, ctx), undefined)
})

test("scope=all rejects any non-agy request regardless of target model", () => {
  const { ctx, getRejected } = makeCtx({
    protocol: "chat",
    model: "deepseek/deepseek-chat",
    options: { scope: "all" },
  })
  onRequest({ model: "deepseek/deepseek-chat", messages: [{ role: "user", content: "hi" }] }, ctx)
  assert.equal(getRejected()?.status, 403)
})

test("requireCaller=true enforces agy caller agent", () => {
  const { ctx: badCtx, getRejected: getBad } = makeCtx({
    model: "agy-cli/gemini-4-neon",
    agent: "other",
    caller: { agent: "other", name: "other", via: [] },
    options: { requireCaller: true },
  })
  onRequest(genuineAgyBody(), badCtx)
  assert.equal(getBad()?.status, 403)

  const { ctx: goodCtx, getRejected: getGood } = makeCtx({
    model: "agy-cli/gemini-4-neon",
    agent: "agy",
    caller: { agent: "agy", name: "Antigravity CLI", via: [] },
    options: { requireCaller: true },
  })
  onRequest(genuineAgyBody(), goodCtx)
  assert.equal(getGood(), null)
  assert.equal(goodCtx.state.isAgy, true)
})
