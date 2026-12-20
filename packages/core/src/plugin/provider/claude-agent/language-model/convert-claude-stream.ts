export * as ConvertClaudeStream from "./convert-claude-stream.js"

import type { LanguageModelV3FunctionTool, LanguageModelV3StreamPart } from "@ai-sdk/provider"
import { AIError } from "@opencode/ai/effect"
import type { SDKAssistantMessage, SDKMessage, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk"
import { Provider } from "@opencode/schema/provider"
import { ClaudeUsage } from "./usage.js"
import { ToolNames } from "../tools/names.js"
import { ClaudeAgentError } from "./claude-agent-error.js"
import { SignatureLabel } from "./signature-label.js"
import { AISDKProvisional } from "../../../../aisdk-provisional.js"

export type Warn = (message: string, fields: Record<string, unknown>) => void

export interface Thinking {
  readonly text: string
  readonly signature: string | undefined
  // Whether the block directly follows a thinking block in the same API message.
  readonly afterThinking: boolean
  readonly model: string | undefined
}

export interface Classification {
  readonly part: "text" | "reasoning"
  // Set when the label and the position disagree or the label does not decode, which suggests the undocumented
  // signature format changed.
  readonly problem?: { readonly message: string; readonly fields: Record<string, unknown> }
}

// Shown in the session the first time a check fails, so the user notices without reading the log. The converter is
// the only source of this exact text: the session fingerprint and the prompts sent back to Claude leave it out.
export const NOTICE =
  "⚠ opencode: Claude's progress-update label no longer matches the block position; detection may be wrong (see opencode.log)."

// Whether this server process has shown NOTICE. A converter lives for one request, so the flag lives outside it.
export interface NoticeState {
  shown: boolean
}
const processNotice: NoticeState = { shown: false }

// Claude Opus 5.5, Sonnet 5.5 and Fable 5.x return the note they write for the user before a tool call as a progress
// update: a thinking block of its own, which with summarized display carries a summary of the note and is "not
// distinguishable from a reasoning block" (https://platform.claude.com/docs/en/build-with-claude/thinking#progress-updates).
// The note is meant for the user, so it becomes a text part. The signature's label tells the two kinds apart (see
// SignatureLabel); the block's position cross-checks it. A progress update usually follows the step's reasoning
// block, but one with no reasoning before it is documented, so only the other disagreement is a problem: a reasoning
// label on a block that follows another thinking block, which has not been seen.
//
// Pure, because ClaudeSessions must record a reply that matches what the converter made of the same blocks: the
// session fingerprint counts text parts, so a progress update stored as text but recorded as thinking would make
// every later request look like a changed history and restart the native session.
export function classify(block: Thinking): Classification {
  // An empty block shows nothing either way, and an empty text part would only add an empty row.
  if (!block.text) return { part: "reasoning" }
  const signature = SignatureLabel.read(block.signature)
  const byPosition = block.afterThinking ? "text" : "reasoning"
  const fields = { label: signature.label ?? null, position: byPosition, model: block.model ?? null }
  if (signature.kind === undefined)
    return {
      part: byPosition,
      problem: {
        message:
          "Claude's thinking signature label did not decode; telling progress updates from reasoning by position",
        fields,
      },
    }
  const part = signature.kind === "progress-update" ? "text" : "reasoning"
  if (signature.kind === "reasoning" && block.afterThinking)
    return {
      part,
      problem: {
        message: "Claude's thinking signature label says reasoning where the block's position says progress update",
        fields,
      },
    }
  return { part }
}

// The text that block `index` of a complete assistant message becomes, or undefined if it becomes no text part. For
// ClaudeSessions' record of Claude's reply, which must match what the converter makes of the same blocks.
export function replyText(message: SDKAssistantMessage["message"], index: number): string | undefined {
  const block = message.content[index]
  if (block?.type === "text") return block.text
  if (block?.type !== "thinking") return
  const thinking = {
    text: block.thinking,
    signature: block.signature || undefined,
    afterThinking: message.content[index - 1]?.type === "thinking",
    model: message.model,
  }
  return classify(thinking).part === "text" ? block.thinking : undefined
}

export function make(tools: readonly LanguageModelV3FunctionTool[], warn: Warn, notice: NoticeState = processNotice) {
  // Classifies a thinking block, reports a failed check, and returns the parts that announce it to the user.
  const thinkingPart = (block: Thinking, id: string) => {
    const result = classify(block)
    const announced: LanguageModelV3StreamPart[] = []
    if (result.problem) {
      warn(result.problem.message, result.problem.fields)
      if (!notice.shown) {
        notice.shown = true
        // Its own part, so it never merges into the model's text.
        const noticeID = `${id}:notice`
        announced.push(
          { type: "text-start", id: noticeID },
          { type: "text-delta", id: noticeID, delta: NOTICE },
          { type: "text-end", id: noticeID },
        )
      }
    }
    return { part: result.part, announced }
  }

  const usage = ClaudeUsage.make()
  const failure = ClaudeAgentError.make()
  const streamed = new Set<string>()
  const blocks = new Map<number, "text" | "reasoning">()
  // Streamed thinking blocks whose kind is not known yet. The signature that decides it arrives just before the
  // block's end, so their part is held back until then. Their text streams meanwhile as provisional parts with the
  // same id, which the session shows live but never stores, so it need not appear all at once.
  const pending = new Map<number, { text: string; signature: string | undefined; afterThinking: boolean }>()
  let messageID = ""
  let model: string | undefined
  // The type of the API message's latest content block, for the position cross-check.
  let previousBlock: string | undefined
  let calledTools = false
  let metadata: Record<string, { sessionID: string; messageID: string }> | undefined
  // Plugins read plan usage from step metadata instead of polling Anthropic for it.
  let rateLimit: SDKRateLimitInfo | undefined
  const finishMetadata = () => (rateLimit ? { [Provider.ID.claudeAgent]: { rateLimit } } : undefined)

  return (message: SDKMessage): LanguageModelV3StreamPart[] => {
    const parts: LanguageModelV3StreamPart[] = []

    // Opens a held thinking block as the part its kind calls for, with the text held back so far.
    const decide = (index: number) => {
      const held = pending.get(index)
      if (!held) return
      pending.delete(index)
      const id = `${messageID}:${index}`
      const { part: kind, announced } = thinkingPart({ ...held, model }, id)
      parts.push(...announced)
      blocks.set(index, kind)
      parts.push({ type: `${kind}-start`, id })
      if (held.text) parts.push({ type: `${kind}-delta`, id, delta: held.text })
    }

    const error = failure(message)
    // A spent plan is typed, so clients read the failure's kind and its reset from the error instead of its text.
    // Quota failures are never retried, which matters because the wait can be days.
    if (error?.limited)
      return [
        {
          type: "error",
          error: new AIError({
            reason: new AIError.QuotaExceeded({
              message: error.message,
              retryAfterMs: error.retryAfterMs,
              body: error.body,
            }),
          }),
        },
      ]
    if (error) return [{ type: "error", error }]
    if (message.type === "rate_limit_event") rateLimit = message.rate_limit_info
    if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      const event = message.event
      switch (event.type) {
        case "message_start":
          messageID = event.message.id
          model = event.message.model
          metadata = undefined
          previousBlock = undefined
          pending.clear()
          streamed.add(messageID)
          usage.update(messageID, event.message.usage)
          parts.push({ type: "response-metadata", id: messageID, modelId: event.message.model })
          break
        case "content_block_start": {
          const block = event.content_block
          const id = `${messageID}:${event.index}`
          const afterThinking = previousBlock === "thinking"
          previousBlock = block.type
          if (block.type === "text") {
            blocks.set(event.index, "text")
            parts.push({ type: "text-start", id })
            if (block.text) parts.push({ type: "text-delta", id, delta: block.text })
            break
          }
          if (block.type === "thinking") {
            pending.set(event.index, { text: block.thinking, signature: block.signature || undefined, afterThinking })
            if (block.thinking) parts.push(AISDKProvisional.part(id, block.thinking))
          }
          break
        }
        case "content_block_delta": {
          const id = `${messageID}:${event.index}`
          const delta = event.delta
          if (delta.type === "text_delta") {
            parts.push({ type: "text-delta", id, delta: delta.text })
            break
          }
          if (delta.type === "thinking_delta" && delta.thinking) {
            const held = pending.get(event.index)
            if (held) {
              held.text += delta.thinking
              parts.push(AISDKProvisional.part(id, delta.thinking))
              break
            }
            const kind = blocks.get(event.index)
            if (kind) parts.push({ type: `${kind}-delta`, id, delta: delta.thinking })
            break
          }
          if (delta.type === "signature_delta") {
            const held = pending.get(event.index)
            if (held) held.signature = delta.signature
            decide(event.index)
          }
          break
        }
        case "content_block_stop": {
          // A thinking block that got no signature is decided here.
          decide(event.index)
          const kind = blocks.get(event.index)
          if (kind) parts.push({ type: `${kind}-end`, id: `${messageID}:${event.index}`, providerMetadata: metadata })
          blocks.delete(event.index)
          break
        }
        case "message_delta":
          usage.update(messageID, event.usage)
          break
        case "message_stop":
          // Must match ClaudeSession.readStep's tool boundary, or OpenCode's step ends without a finish event.
          if (calledTools) {
            parts.push({
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool_use" },
              usage: usage.snapshot(),
              providerMetadata: finishMetadata(),
            })
          }
          break
      }
    }
    if (message.type === "assistant" && message.parent_tool_use_id === null) {
      // Synthetic API errors are diagnostics, not assistant answers.
      if (message.error) return parts
      // Stream events carry API message IDs; only the complete assistant message carries the transcript UUID.
      metadata = { [Provider.ID.claudeAgent]: { sessionID: message.session_id, messageID: message.uuid } }
      usage.update(message.message.id, message.message.usage)
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue
        const toolName = ToolNames.original(block.name, tools)
        if (!toolName) continue
        calledTools = true
        parts.push({
          type: "tool-call",
          toolCallId: block.id,
          toolName,
          input: JSON.stringify(block.input),
          providerMetadata: metadata,
        })
      }
      // Complete assistant messages repeat the streamed content. Only use them when nothing was streamed.
      if (!streamed.has(message.message.id)) {
        for (let i = 0; i < message.message.content.length; i++) {
          const block = message.message.content[i]!
          const id = `${message.uuid}:${i}`
          if (block.type === "text") {
            parts.push({ type: "text-start", id })
            parts.push({ type: "text-delta", id, delta: block.text })
            parts.push({ type: "text-end", id, providerMetadata: metadata })
            continue
          }
          if (block.type !== "thinking") continue
          const thinking = {
            text: block.thinking,
            signature: block.signature || undefined,
            afterThinking: message.message.content[i - 1]?.type === "thinking",
            model: message.message.model,
          }
          const { part: kind, announced } = thinkingPart(thinking, id)
          parts.push(...announced)
          if (kind === "text") {
            parts.push({ type: "text-start", id })
            parts.push({ type: "text-delta", id, delta: block.thinking })
            parts.push({ type: "text-end", id, providerMetadata: metadata })
            continue
          }
          parts.push({ type: "reasoning-start", id })
          parts.push({ type: "reasoning-delta", id, delta: block.thinking })
          parts.push({ type: "reasoning-end", id })
        }
      }
    }
    if (message.type === "result") {
      if (message.num_turns === 1) usage.result(message.usage)
      parts.push({
        type: "finish",
        finishReason: {
          unified: message.stop_reason === "max_tokens" ? "length" : "stop",
          raw: message.stop_reason ?? undefined,
        },
        usage: usage.snapshot(),
        providerMetadata: finishMetadata(),
      })
    }
    return parts
  }
}
