import { describe, expect, test } from "bun:test"
import { AISDKProvisional } from "@opencode/core/aisdk-provisional"
import { ConvertClaudeStream } from "@opencode/core/plugin/provider/claude-agent/language-model/convert-claude-stream"
import { ConvertToClaudeMessage } from "@opencode/core/plugin/provider/claude-agent/language-model/convert-to-claude-message"
import { ClaudeSystemPrompt } from "@opencode/core/plugin/provider/claude-agent/language-model/system-prompt"
import type { LanguageModelV3FunctionTool, LanguageModelV3Prompt, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk"
import { Recorder } from "../lib/recorder"
import { Checkpoints } from "@opencode/core/plugin/provider/claude-agent/sync/checkpoints"
import { SyncDecision } from "@opencode/core/plugin/provider/claude-agent/sync/decide"
import { Fingerprint } from "@opencode/core/plugin/provider/claude-agent/sync/fingerprint"
import { SignatureFixtures } from "../lib/signatures"
import { TestTools } from "../lib/tools"

// The recorded first reply calls lookup twice.
function firstToolReply(tools: readonly LanguageModelV3FunctionTool[]) {
  const convert = ConvertClaudeStream.make(tools, () => {})
  const parts: LanguageModelV3StreamPart[] = []
  for (const line of Recorder.load("tools")) {
    if (line.from !== "claude" || line.message.type === "control_response") continue
    parts.push(...convert(line.message as SDKMessage))
    if (line.message.type === "stream_event" && line.message.event.type === "message_stop") break
  }
  return parts
}

describe("Claude conversions", () => {
  test("calls to tools we did not offer are left to Claude Code and do not end the step", () => {
    const offered = firstToolReply(TestTools.tools)
    expect(offered.filter((part) => part.type === "tool-call")).toHaveLength(2)
    expect(offered.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
    const unknown = firstToolReply(TestTools.tools.filter((tool) => tool.name !== "lookup"))
    expect(unknown.some((part) => part.type === "tool-call" || part.type === "finish")).toBe(false)
  })

  test("a step's finish carries the plan usage Claude Code reported during it", () => {
    const recorded = Recorder.load("tools").find(
      (line) => line.from === "claude" && line.message.type === "rate_limit_event",
    )
    if (recorded?.from !== "claude" || recorded.message.type !== "rate_limit_event")
      throw new Error("Expected a recorded rate limit event")
    expect(firstToolReply(TestTools.tools).at(-1)).toMatchObject({
      type: "finish",
      providerMetadata: { "claude-agent": { rateLimit: recorded.message.rate_limit_info } },
    })
    expect(ConvertClaudeStream.make([], () => {})(Recorder.result("text")).at(-1)).toMatchObject({
      type: "finish",
      providerMetadata: undefined,
    })
  })

  test("utility calls keep system instructions separate from conversation content and omit thinking", () => {
    const prompt: LanguageModelV3Prompt = [
      { role: "system", content: "Summarize this conversation." },
      { role: "system", content: "Use one sentence." },
      { role: "user", content: [{ type: "text", text: "First question" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "Private reasoning" },
          { type: "text", text: "First answer" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "Follow-up" }] },
    ]
    expect(ClaudeSystemPrompt.utility(prompt)).toBe("Summarize this conversation.\n\nUse one sentence.")
    expect(ConvertToClaudeMessage.content(prompt)).toEqual([
      { type: "text", text: "<user>" },
      { type: "text", text: "First question" },
      { type: "text", text: "</user>" },
      { type: "text", text: "<assistant>" },
      { type: "text", text: "First answer" },
      { type: "text", text: "</assistant>" },
      { type: "text", text: "<user>" },
      { type: "text", text: "Follow-up" },
      { type: "text", text: "</user>" },
    ])
  })

  describe("progress updates", () => {
    const tool = TestTools.tools.find((tool) => tool.name === "lookup")!
    const { narration, thinking, unknown } = SignatureFixtures
    const reasoning = { type: "thinking", thinking: "Reasoning summary", signature: thinking }
    const update = { type: "thinking", thinking: "Note for the user", signature: narration }
    const call = { type: "tool_use", id: "call", name: tool.name, input: {} }
    type Block = { type: string; thinking?: string; signature?: string }

    const stream = (event: unknown) =>
      ({ type: "stream_event", parent_tool_use_id: null, session_id: "s", uuid: "0-0-0-0-0", event }) as SDKMessage
    // The API streams a thinking block's text first and its signature just before the block ends.
    const events = (blocks: Block[]) => [
      stream({ type: "message_start", message: { id: "m", model: "claude-opus-5-5", usage: {} } }),
      ...blocks.flatMap((block, index) =>
        block.type !== "thinking"
          ? []
          : [
              stream({
                type: "content_block_start",
                index,
                content_block: { type: "thinking", thinking: "", signature: "" },
              }),
              ...(block.thinking
                ? [
                    stream({
                      type: "content_block_delta",
                      index,
                      delta: { type: "thinking_delta", thinking: block.thinking },
                    }),
                  ]
                : []),
              ...(block.signature
                ? [
                    stream({
                      type: "content_block_delta",
                      index,
                      delta: { type: "signature_delta", signature: block.signature },
                    }),
                  ]
                : []),
              stream({ type: "content_block_stop", index }),
            ],
      ),
    ]
    const complete = (content: Block[]) =>
      ({
        type: "assistant",
        parent_tool_use_id: null,
        session_id: "s",
        uuid: "u",
        message: { id: "unstreamed", model: "claude-opus-5-5", content, usage: {} },
      }) as unknown as SDKMessage
    const shape = (parts: LanguageModelV3StreamPart[]) =>
      parts.flatMap((part) => ("delta" in part && part.delta ? [[part.type, part.delta]] : []))

    // Converts the blocks both ways, checks that both give the same parts, and returns those and the warnings.
    function convert(blocks: Block[]) {
      const streamedWarnings: unknown[] = []
      const streamed = ConvertClaudeStream.make(
        TestTools.tools,
        (message, fields) => streamedWarnings.push({ message, ...fields }),
        { shown: false },
      )
      const streamedParts = events(blocks).flatMap((message) => streamed(message))
      const completeWarnings: unknown[] = []
      const completeParts = ConvertClaudeStream.make(
        TestTools.tools,
        (message, fields) => completeWarnings.push({ message, ...fields }),
        { shown: false },
      )(complete(blocks))
      const kinds = (parts: LanguageModelV3StreamPart[]) =>
        parts.filter((part) => /^(text|reasoning)-(start|end)$/.test(part.type)).map((part) => part.type)
      expect(kinds(streamedParts)).toEqual(kinds(completeParts))
      expect(shape(streamedParts)).toEqual(shape(completeParts))
      expect(streamedWarnings).toEqual(completeWarnings)
      // Nothing is held when the message arrives complete, so there is nothing to show provisionally.
      expect(completeParts.filter((part) => part.type === "raw")).toEqual([])
      return { parts: streamedParts, warnings: streamedWarnings }
    }

    test("a progress update becomes text and the reasoning before it stays reasoning", () => {
      const { parts, warnings } = convert([reasoning, update, call])
      expect(shape(parts)).toEqual([
        ["reasoning-delta", "Reasoning summary"],
        ["text-delta", "Note for the user"],
      ])
      expect(parts.filter((part) => part.type.endsWith("-end")).map((part) => part.type)).toEqual([
        "reasoning-end",
        "text-end",
      ])
      expect(warnings).toEqual([])
    })

    test("a streamed thinking block is held back until its signature decides its kind", () => {
      const convert = ConvertClaudeStream.make(TestTools.tools, () => {}, { shown: false })
      const [start, open, delta, signature, stop] = events([update])
      convert(start!)
      expect([...convert(open!), ...convert(delta!)].filter((part) => part.type !== "raw")).toEqual([])
      expect(convert(signature!).map((part) => part.type)).toEqual(["text-start", "text-delta"])
      expect(convert(stop!).map((part) => part.type)).toEqual(["text-end"])
    })

    test("a held thinking block streams its text as provisional parts with the decided part's id", () => {
      const convert = ConvertClaudeStream.make(TestTools.tools, () => {}, { shown: false })
      const delta = (thinking: string) =>
        stream({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking } })
      const provisional = (delta: string) => ({
        type: "raw" as const,
        rawValue: { type: AISDKProvisional.TYPE, id: "m:0", delta },
      })
      const [start] = events([])
      convert(start!)
      expect(
        convert(
          stream({
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "No", signature: "" },
          }),
        ),
      ).toEqual([provisional("No")])
      expect(convert(delta("te"))).toEqual([provisional("te")])
      expect(convert(delta(" for the user"))).toEqual([provisional(" for the user")])
      expect(
        convert(
          stream({ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: narration } }),
        ),
      ).toEqual([
        { type: "text-start", id: "m:0" },
        { type: "text-delta", id: "m:0", delta: "Note for the user" },
      ])
      // Once decided, the block streams as its real part and nothing more is provisional.
      expect(convert(delta("!"))).toEqual([{ type: "text-delta", id: "m:0", delta: "!" }])
      expect(convert(stream({ type: "content_block_stop", index: 0 })).map((part) => part.type)).toEqual(["text-end"])
    })

    test("the provisional parts of a stream come before its real parts and carry the same text", () => {
      const convert = ConvertClaudeStream.make(TestTools.tools, () => {}, { shown: false })
      const streamed = events([reasoning, update, call]).flatMap((message) => convert(message))
      const summary = streamed.flatMap((part) =>
        part.type === "raw"
          ? [["provisional", (part.rawValue as AISDKProvisional.Value).id]]
          : part.type === "text-start" || part.type === "reasoning-start"
            ? [[part.type, part.id]]
            : [],
      )
      expect(summary).toEqual([
        ["provisional", "m:0"],
        ["reasoning-start", "m:0"],
        ["provisional", "m:1"],
        ["text-start", "m:1"],
      ])
    })

    test("a progress update with no reasoning before it becomes text without a warning", () => {
      const { parts, warnings } = convert([update, call])
      expect(shape(parts)).toEqual([["text-delta", "Note for the user"]])
      expect(warnings).toEqual([])
    })

    test("a reasoning label after a thinking block stays reasoning and warns", () => {
      const { parts, warnings } = convert([reasoning, { ...update, signature: thinking }, call])
      expect(shape(parts)).toEqual([
        ["reasoning-delta", "Reasoning summary"],
        ["text-delta", ConvertClaudeStream.NOTICE],
        ["reasoning-delta", "Note for the user"],
      ])
      expect(warnings).toEqual([
        {
          message: expect.stringContaining("label says reasoning"),
          label: "thinking",
          position: "text",
          model: "claude-opus-5-5",
        },
      ])
    })

    test("a label that does not decode falls back to the position and warns", () => {
      for (const signature of [unknown, "not a signature", undefined]) {
        const { parts, warnings } = convert([{ ...reasoning, signature }, { ...update, signature }, call])
        expect(shape(parts)).toEqual([
          ["text-delta", ConvertClaudeStream.NOTICE],
          ["reasoning-delta", "Reasoning summary"],
          ["text-delta", "Note for the user"],
        ])
        const label = signature === unknown ? "summary" : null
        expect(warnings).toEqual([
          {
            message: expect.stringContaining("did not decode"),
            label,
            position: "reasoning",
            model: "claude-opus-5-5",
          },
          { message: expect.stringContaining("did not decode"), label, position: "text", model: "claude-opus-5-5" },
        ])
      }
    })

    test("an empty progress update stays an empty reasoning part", () => {
      const { parts, warnings } = convert([reasoning, { ...update, thinking: "" }, call])
      expect(parts.filter((part) => part.type.startsWith("text-"))).toEqual([])
      expect(parts.filter((part) => part.type === "reasoning-start")).toHaveLength(2)
      expect(warnings).toEqual([])
    })

    test("a failed check shows the notice once per process, as its own text part", () => {
      const notices = (parts: LanguageModelV3StreamPart[]) =>
        parts.filter((part) => part.type === "text-delta" && part.delta === ConvertClaudeStream.NOTICE)
      const process = { shown: false }
      const mismatch = { ...update, signature: thinking }
      // Two failed checks in one stream, then another request's converter in the same process.
      const first = ConvertClaudeStream.make(TestTools.tools, () => {}, process)
      const firstParts = events([reasoning, mismatch, mismatch, call]).flatMap((message) => first(message))
      expect(notices(firstParts)).toHaveLength(1)
      const ids = firstParts
        .filter((part) => part.type.startsWith("text-"))
        .map((part) => ("id" in part ? part.id : ""))
      expect(new Set(ids)).toEqual(new Set(["m:1:notice"]))
      const second = ConvertClaudeStream.make(TestTools.tools, () => {}, process)
      expect(notices(events([reasoning, mismatch, call]).flatMap((message) => second(message)))).toEqual([])
      expect(notices(second(complete([reasoning, mismatch, call])))).toEqual([])
      // Agreeing blocks never show it.
      const agreeing = ConvertClaudeStream.make(TestTools.tools, () => {}, { shown: false })
      expect(notices(events([reasoning, update, call]).flatMap((message) => agreeing(message)))).toEqual([])
      // Without a state of its own, a converter shares the process's.
      const defaults = [1, 2].map(
        () =>
          notices(ConvertClaudeStream.make(TestTools.tools, () => {})(complete([reasoning, mismatch, call]))).length,
      )
      expect(defaults[1]).toBe(0)
      expect(defaults[0]).toBeLessThanOrEqual(1)
    })

    test("the notice is never sent to Claude and does not count as a change of history", () => {
      const prompt: LanguageModelV3Prompt = [
        { role: "user", content: [{ type: "text", text: "Question" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: ConvertClaudeStream.NOTICE },
            { type: "text", text: "Answer" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "Follow-up" }] },
      ]
      expect(
        ConvertToClaudeMessage.content(prompt).some(
          (block) => block.type === "text" && block.text === ConvertClaudeStream.NOTICE,
        ),
      ).toBe(false)
      const without = prompt.map((message) =>
        message.role === "assistant" ? { ...message, content: message.content.slice(1) } : message,
      ) as LanguageModelV3Prompt
      const hashes = (prompt: LanguageModelV3Prompt) => Fingerprint.groups(prompt).map((group) => group.hash)
      expect(hashes(prompt)).toEqual(hashes(without))
    })

    test("the recorded reply counts a progress update as text, so the next request resumes Claude's session", () => {
      const user: LanguageModelV3Prompt[number] = { role: "user", content: [{ type: "text", text: "Do it" }] }
      const message = complete([reasoning, update, call]) as Extract<SDKMessage, { type: "assistant" }>
      const reply = message.message.content.flatMap((_, index) => {
        const text = ConvertClaudeStream.replyText(message.message, index)
        return text === undefined ? [] : [{ type: "text" as const, text }]
      })
      expect(reply).toEqual([{ type: "text", text: "Note for the user" }])
      const toolCall = { type: "tool-call", toolCallId: "call", toolName: tool.name, input: {} } as const
      const history = Checkpoints.build({
        prompt: [user],
        reply: [...reply, toolCall],
        userID: "u",
        messageID: "m",
        toolMessages: new Map(),
      })
      // What OpenCode stores: the reasoning, the progress update as text, the call; then the call's result.
      const stored: LanguageModelV3Prompt = [
        user,
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "Reasoning summary" },
            { type: "text", text: "Note for the user" },
            toolCall,
          ],
        },
        {
          role: "tool",
          content: [
            { type: "tool-result", toolCallId: "call", toolName: tool.name, output: { type: "text", value: "ok" } },
          ],
        },
      ]
      expect(SyncDecision.decide(stored, { claudeSessionID: "s", history }).kind).not.toBe("changed")
    })
  })

  test("preserves byte/base64/URL image and PDF attachments", () => {
    const bytes = new Uint8Array([1, 2, 3])
    const blocks = ConvertToClaudeMessage.content([
      {
        role: "user",
        content: [
          { type: "text", text: "/compact @README.md are literal text" },
          { type: "file", mediaType: "image/png", data: bytes, filename: "chart.png" },
          { type: "file", mediaType: "application/pdf", data: "cGRm", filename: "report.pdf" },
          { type: "file", mediaType: "image/jpeg", data: new URL("https://example.com/photo.jpg") },
        ],
      },
    ])
    expect(blocks).toEqual([
      { type: "text", text: "/compact @README.md are literal text" },
      { type: "text", text: "Attached image: chart.png" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AQID" } },
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "cGRm" },
        title: "report.pdf",
      },
      { type: "image", source: { type: "url", url: "https://example.com/photo.jpg" } },
    ])
  })
})
