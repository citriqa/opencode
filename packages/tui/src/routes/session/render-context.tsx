import { createContext, useContext } from "solid-js"
import type { Renderable } from "@opentui/core"
import type { ModelInfo } from "@opencode/client"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import type { useConfig } from "../../config"
import type { ThinkingMode } from "../../context/thinking"
import type { MediaItem } from "../../component/media/model"
import type { createTimelineAnchors } from "./anchors"
import type { FindMatch, FindPart } from "./find"
import type { GroupKind, Verbosity } from "./grouping/session"

export type PendingAction = "steer" | "queue" | "cancel"

export const context = createContext<{
  /** Content width: terminal width minus vertical tabs, sidebar, and padding. */
  width: number
  /**
   * Shared reactive terminal size. Transcript-row components must read this
   * instead of calling useTerminalDimensions(), which registers one renderer
   * resize listener per mounted component and grows with transcript length.
   */
  terminal: { width: number; height: number }
  sessionID: string
  anchors: ReturnType<typeof createTimelineAnchors>
  /** Saved disclosure, falling back to the verbosity default for the group kind. */
  groupExpanded: (groupID: string, kind: GroupKind) => boolean
  /** An anchor keeps its viewport row through the layout change the toggle causes. */
  setGroupExpanded: (groupID: string, expanded: boolean, anchor?: Renderable | null) => void
  /**
   * In "fold" thinking mode, opens a streaming reasoning group the reader has not toggled, so it stays open after it
   * completes until it scrolls out of view.
   */
  openStreamingThought: (groupID: string) => void
  /** A block switching to or from its verbose form keeps its top in view: in place, or scrolled to the top edge. */
  keepTopInView: (node: Renderable) => void
  thinkingMode: () => ThinkingMode
  markdownMode: () => "source" | "rendered"
  groupExploration: () => boolean
  verbosity: () => Verbosity
  diffWrapMode: () => "word" | "none"
  models: () => ModelInfo[]
  messageIndex: (messageID: string) => number | undefined
  /** True when the session has no idle markers, so turn footers end at the next prompt. */
  legacyTurns: () => boolean
  config: ReturnType<typeof useConfig>["data"]
  mutatePending: (action: PendingAction, inboxID: string) => Promise<boolean>
  pendingDelivery: (inboxID: string) => SessionInbox.Delivery | undefined
  find: {
    /** Set while Find is open with a query. */
    pattern: () => RegExp | undefined
    current: () => FindMatch | undefined
    /** A rendered part reports how many matches it shows for the pattern. */
    counted: (part: FindPart, pattern: RegExp, count: number) => void
    /** A part reports the screen row of the current match, so a pending seek can reach it. */
    located: (match: FindMatch, row: () => number | undefined) => void
  }
  /** Every image and video in the loaded transcript, in order, while the `rich_media` flag is on. */
  media?: () => readonly MediaItem[]
}>()

/** True inside an opened activity group, where commands and edits show as one line that a click opens. */
export const CompactTools = createContext(false)

/** Collapses an opened compact tool back to one line; a click on its block's head calls it. */
export const CompactToolCollapse = createContext<() => void>()

export function use() {
  const ctx = useContext(context)
  if (!ctx) throw new Error("useContext must be used within a Session component")
  return ctx
}
