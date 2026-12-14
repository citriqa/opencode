// "auto" shows reasoning while it streams and collapses each block once it has
// scrolled entirely above the transcript viewport; "hide" starts collapsed.
export type ThinkingMode = "auto" | "show" | "hide"

const MODES: readonly ThinkingMode[] = ["auto", "show", "hide"] as const

/** Whether reasoning renders as collapsible groups rather than always-open blocks. */
export function collapsibleThinking(mode: ThinkingMode) {
  return mode !== "show"
}

// OpenAI's Responses API surfaces reasoning summaries that start with a bolded
// title block: "**Inspecting PR workflow**\n\n<body>". Treat that first block,
// or a complete title still awaiting its body while streaming, as disclosure
// metadata so the TUI can style its header independently from the markdown body.
export function reasoningSummary(text: string) {
  const content = text.trim()
  const match = content.match(/^\*\*([^*\n]+)\*\*(?:\r?\n\r?\n|$)/)
  if (!match) return { title: null, body: content }
  return { title: match[1].trim(), body: content.slice(match[0].length).trimEnd() }
}

/** Reasoning as one line of plain text, for a collapsed thought: bold markers dropped, whitespace runs one space. */
export function thoughtPreview(text: string) {
  return text.replaceAll("**", "").replace(/\s+/g, " ").trim()
}

// Cycle order matches the slash command: auto → show → hide → auto.
export function nextThinkingMode(current: ThinkingMode): ThinkingMode {
  const idx = MODES.indexOf(current)
  return MODES[(idx + 1) % MODES.length] ?? "show"
}
