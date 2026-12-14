import { createEffect, createMemo, createSignal, For, Match, Show, Switch, untrack } from "solid-js"
import { RGBA, type BoxRenderable, type Renderable } from "@opentui/core"
import { useRenderer, type JSX } from "@opentui/solid"
import type { SessionMessageAssistantTool, SessionMessageInfo } from "@opencode/client"
import { useTheme } from "../../context/theme"
import { collapsibleThinking, reasoningSummary, thoughtPreview } from "../../context/thinking"
import { SplitBorder } from "../../ui/border"
import { Locale } from "../../util/locale"
import { stringWidth } from "../../util/string-width"
import { EntryAnchor, GroupAnchor, visitEntries } from "./anchor-view"
import { entryRef, groupID } from "./anchors"
import {
  instructionPaths,
  type PartRef,
  type SessionEntry,
  type SessionGroup,
  type SessionNode,
} from "./grouping/session"
import { streamingThought, summarizeActivity } from "./activity-summary"
import { INLINE_TOOL_ICON_WIDTH, InlineToolRow, ReasoningBody, reasoningContent, toolDisplay } from "./message-parts"
import { CompactTools, use } from "./render-context"
import { resolvePart } from "./rows"
import { useRichMedia } from "../../config/flag"
import { createStore } from "solid-js/store"

export type ToolRef = { messageID: string; part: SessionMessageAssistantTool }

type Renderers = {
  message: (messageID: string) => SessionMessageInfo | undefined
  entry: (entry: SessionEntry, images?: boolean) => JSX.Element
  // An accessor, so a strip already shown takes new tools without being built again.
  images: (tools: () => readonly ToolRef[]) => JSX.Element
}

type GroupProps = Renderers & {
  node: Extract<SessionNode, { type: "group" }>
  level: number
  completed: boolean
  pending: readonly PartRef[]
  pendingOutside?: boolean
  imagesOutside?: boolean
}

export function SessionGroupView(props: Renderers & { row: SessionGroup }) {
  return (
    <Group
      {...props}
      node={props.row}
      level={0}
      completed={props.row.completed}
      pending={props.row.kind === "exploration" || props.row.kind === "activity" ? props.row.pending : []}
    />
  )
}

function Group(props: GroupProps) {
  // Keep kind-specific hover/title state isolated during reconciliation.
  return (
    <Show when={props.node.kind} keyed>
      {(kind) => (
        <Switch fallback={<GroupContent {...props} />}>
          <Match when={kind === "activity"}>
            <ActivityGroup {...props} />
          </Match>
          <Match when={kind === "instructions"}>
            <InstructionsGroup {...props} />
          </Match>
        </Switch>
      )}
    </Show>
  )
}

function GroupContent(props: GroupProps) {
  const ctx = use()
  const theme = useTheme()
  const disclosure = useDisclosure(props)
  const id = disclosure.id
  const expanded = disclosure.expanded
  const [hover, setHover] = createSignal(false)
  const entries = createMemo(() => descendants(props.node))
  const refs = createMemo(() =>
    entries().flatMap((entry) => (entry.type === "part" && !isPending(entry, props.pending) ? [entry.ref] : [])),
  )
  const thoughts = createMemo(() =>
    props.node.kind !== "reasoning"
      ? []
      : refs().flatMap((ref) => {
          const message = props.message(ref.messageID)
          if (message?.type !== "assistant") return []
          const part = resolvePart(message, ref.partID)
          if (part?.type !== "reasoning" || !reasoningContent(part)) return []
          return [{ message, part }]
        }),
  )
  const tools = createMemo(() => (props.node.kind !== "exploration" ? [] : toolRefs(refs(), props.message)))
  const latest = createMemo((previous: string | null) => {
    const item = thoughts().at(-1)
    if (!item) return previous
    const title = reasoningSummary(reasoningContent(item.part)).title
    if (title) return title
    if (item.part.time?.completed !== undefined || item.message.time.completed !== undefined) return null
    return previous
  }, null)
  const compact = () => ctx.verbosity() === "compact"
  const duration = createMemo(() =>
    thoughts().reduce((total, item) => {
      const start = item.part.time?.created
      const end = item.part.time?.completed
      return total + (start === undefined || end === undefined ? 0 : Math.max(0, end - start))
    }, 0),
  )
  // A finished thought that fits a line of the open thinking (inside the group's indent, the side line and its
  // padding) has nothing to reveal, so it stays open rather than behind a line to click.
  const oneLine = createMemo(() => {
    const [only, ...rest] = thoughts()
    if (!compact() || props.node.kind !== "reasoning" || !props.completed || !only || rest.length > 0) return false
    const text = reasoningContent(only.part)
    return !/\n/.test(text) && stringWidth(thoughtPreview(text)) <= ctx.width - 3 - 2
  })
  // In compact verbosity a single read or search is a line of its own, so a summary of it would only add a click.
  const grouped = () =>
    props.node.kind === "reasoning"
      ? collapsibleThinking(ctx.thinkingMode())
      : ctx.groupExploration() && (!compact() || entries().length > 1)
  // Reasoning seen while it streams opens, so the reader can follow it; the session collapses it once it has
  // scrolled out of view.
  createEffect(() => {
    if (props.node.kind !== "reasoning" || props.completed || ctx.thinkingMode() !== "fold") return
    const key = id()
    if (key && thoughts().length > 0) untrack(() => ctx.openStreamingThought(key))
  })
  const completed = () =>
    props.node.kind === "reasoning"
      ? props.completed
      : props.completed || (tools().length > 0 && tools().every((tool) => tool.part.time.completed !== undefined))
  const label = createMemo(() => {
    const counts = tools().reduce<Record<string, number>>((result, item) => {
      const tool = toolDisplay(item.part.name)
      const name =
        tool === "grep" || tool === "glob" || tool === "websearch" ? "search" : tool === "webfetch" ? "fetch" : tool
      result[name] = (result[name] ?? 0) + 1
      return result
    }, {})
    const names = Object.entries(counts).map(
      ([name, count]) =>
        `${count} ${count === 1 ? name : name === "search" || name === "fetch" ? `${name}es` : `${name}s`}`,
    )
    return `${completed() ? "Explored" : "Exploring"}: ${names.join(", ")}`
  })
  const toggle = () => disclosure.toggle()
  const children = (mode: "normal" | "thought" | "tool") => (
    <Children {...props} nodes={props.node.children} mode={mode} />
  )

  return (
    <GroupAnchor
      groupID={id()}
      active={grouped() && (props.node.kind === "reasoning" ? thoughts().length > 0 : tools().length > 0)}
    >
      <Show
        when={props.node.kind === "reasoning"}
        fallback={
          <Show when={grouped()} fallback={children("normal")}>
            <Show when={tools().length > 0}>
              <InlineToolRow
                icon={completed() ? "→" : "✱"}
                color={hover() ? theme.text.base : theme.text.muted}
                complete={completed()}
                pending={label()}
                spinner={!completed()}
                onMouseOver={() => setHover(true)}
                onMouseOut={() => setHover(false)}
                onMouseUp={toggle}
              >
                {label()}
              </InlineToolRow>
            </Show>
            <Show when={expanded() && tools().length > 0}>{children("tool")}</Show>
            <Show when={!props.imagesOutside}>{props.images(tools)}</Show>
          </Show>
        }
      >
        <Show when={thoughts().length > 0}>
          <Show when={grouped()} fallback={children("normal")}>
            <Show
              when={compact()}
              fallback={
                <>
                  <InlineToolRow
                    icon={expanded() ? "-" : "+"}
                    color={
                      !props.completed
                        ? theme.text.base
                        : hover() || expanded()
                          ? theme.text.feedback.warning.base
                          : RGBA.fromValues(
                              theme.text.feedback.warning.base.r,
                              theme.text.feedback.warning.base.g,
                              theme.text.feedback.warning.base.b,
                              0.6,
                            )
                    }
                    complete={props.completed}
                    pending={latest() ? `Thinking: ${latest()}` : "Thinking"}
                    spinner={!props.completed}
                    onMouseOver={() => setHover(true)}
                    onMouseOut={() => setHover(false)}
                    // The group's own box, around the header and the open thinking, keeps its top in view.
                    onMouseUp={(event) => disclosure.toggle(event.currentTarget?.parent)}
                  >
                    {props.completed ? "Thought" : latest() ? `Thinking: ${latest()}` : "Thinking"}
                    <Show when={props.completed && !expanded() && latest()}>: {latest()}</Show>
                    <Show when={props.completed && thoughts().length > 1}> · {thoughts().length} steps</Show>
                    <Show when={props.completed && duration()}> · {Locale.duration(duration())}</Show>
                  </InlineToolRow>
                  <Show when={expanded()}>
                    <box paddingLeft={3}>{children("thought")}</box>
                  </Show>
                </>
              }
            >
              {/* Compact: open, a group is its thinking alone, and a click on it collapses it to one line. The anchor
                is the group's own box, which outlives the open body. */}
              <Show
                when={expanded() || oneLine()}
                fallback={
                  <InlineToolRow
                    icon="+"
                    // Muted like the open thinking; the icon, in the main text color, marks it as a thought.
                    color={hover() ? theme.text.base : theme.text.muted}
                    iconColor={theme.text.base}
                    complete={props.completed}
                    pending={latest() ? `Thinking: ${latest()}` : "Thinking"}
                    spinner={!props.completed}
                    onMouseOver={() => setHover(true)}
                    onMouseOut={() => setHover(false)}
                    // The group's own box, around the line and the open thinking alike, keeps its top in view.
                    onMouseUp={(event) => disclosure.toggle(event.currentTarget?.parent)}
                  >
                    {/* Collapsed, the thinking itself, up to the line's end. */}
                    {Locale.truncateWidth(
                      thoughtPreview(
                        thoughts()
                          .map((item) => reasoningContent(item.part))
                          .join(" "),
                      ),
                      Math.max(8, ctx.width - 3 - INLINE_TOOL_ICON_WIDTH),
                    )}
                  </InlineToolRow>
                }
              >
                <box
                  paddingLeft={3}
                  onMouseUp={(event) => {
                    if (!oneLine()) disclosure.toggle(event.currentTarget?.parent)
                  }}
                >
                  {children("thought")}
                </box>
              </Show>
            </Show>
          </Show>
        </Show>
      </Show>
      <PendingEntries {...props} entries={entries()} />
    </GroupAnchor>
  )
}

/**
 * The most items an activity group lists before it summarizes them in one line. Typical runs list in full; only an
 * unusually long one, such as an edit-and-run loop, folds.
 */
export const ACTIVITY_LIST_LIMIT = 8

/** Low verbosity: one summary for a run of tools, thoughts and instruction loads. */
function ActivityGroup(props: GroupProps) {
  const ctx = use()
  const theme = useTheme()
  const disclosure = useDisclosure(props)
  const [hover, setHover] = createSignal(false)
  const entries = createMemo(() => descendants(props.node))
  const summary = createMemo(() => summarizeActivity(props.node, props.message, props.pending, props.completed))
  // A summary hides the thoughts in it, so it opens like a reasoning group while one streams.
  const thinking = createMemo(() => streamingThought(props.node, props.message, props.completed))
  createEffect(() => {
    if (ctx.thinkingMode() !== "fold" || !thinking()) return
    const key = disclosure.id()
    if (key) untrack(() => ctx.openStreamingThought(key))
  })
  const richMedia = useRichMedia()
  // A collapsed summary shows its tools' media; once expanded, each tool shows its own.
  const tools = createMemo(() =>
    toolRefs(
      entries().flatMap((entry) => (entry.type === "part" && !isPending(entry, props.pending) ? [entry.ref] : [])),
      props.message,
    ),
  )
  // In compact verbosity each item collapses to a line of its own, so a summary pays off only for more lines than it
  // replaces; fewer items are listed. They render at the level they have inside a summary, so their disclosures carry over when another item
  // makes this a summary.
  const compact = () => ctx.verbosity() === "compact"
  const listed = () => compact() && props.node.children.length <= ACTIVITY_LIST_LIMIT
  return (
    <GroupAnchor groupID={disclosure.id()} active={!listed() && summary().label !== ""}>
      <Show when={listed()}>
        <CompactTools.Provider value={true}>
          <Children {...props} nodes={props.node.children} mode="normal" spaced />
        </CompactTools.Provider>
      </Show>
      <Show when={!listed() && summary().label}>
        <InlineToolRow
          icon={disclosure.expanded() ? "−" : "+"}
          color={hover() ? theme.text.base : theme.text.muted}
          complete={true}
          pending={summary().label}
          spinner={!disclosure.expanded() && summary().active}
          onMouseOver={() => setHover(true)}
          onMouseOut={() => setHover(false)}
          onMouseUp={(event) => disclosure.toggle(event.currentTarget)}
        >
          {summary().label}
        </InlineToolRow>
        <Show when={disclosure.expanded()}>
          <Show
            when={compact()}
            fallback={
              <box flexDirection="column" gap={1} marginTop={1}>
                <Children {...props} nodes={props.node.children} mode="normal" />
              </box>
            }
          >
            <box flexDirection="column" marginTop={1}>
              <CompactTools.Provider value={true}>
                <Children {...props} nodes={props.node.children} mode="normal" spaced />
              </CompactTools.Provider>
            </box>
          </Show>
        </Show>
        <Show when={richMedia() && !disclosure.expanded() && !props.imagesOutside && tools().length > 0}>
          {props.images(tools)}
        </Show>
      </Show>
      <PendingEntries {...props} entries={entries()} />
    </GroupAnchor>
  )
}

/** Consecutive instruction loads, summarized by the number of distinct files. */
function InstructionsGroup(props: GroupProps) {
  const theme = useTheme()
  const disclosure = useDisclosure(props)
  const [hover, setHover] = createSignal(false)
  const files = createMemo(
    () =>
      new Set(
        descendants(props.node).flatMap((entry) =>
          entry.type === "message" ? instructionPaths(props.message(entry.messageID)) : [],
        ),
      ).size,
  )
  return (
    <GroupAnchor groupID={disclosure.id()} active={files() > 0}>
      <InlineToolRow
        icon="◈"
        color={hover() ? theme.text.base : theme.text.muted}
        complete={true}
        pending=""
        onMouseOver={() => setHover(true)}
        onMouseOut={() => setHover(false)}
        onMouseUp={() => disclosure.toggle()}
      >
        Instructions: {files()} {files() === 1 ? "file" : "files"}
      </InlineToolRow>
      <Show when={disclosure.expanded()}>
        <Children {...props} nodes={props.node.children} mode="normal" />
      </Show>
    </GroupAnchor>
  )
}

function useDisclosure(props: GroupProps) {
  const ctx = use()
  const renderer = useRenderer()
  const id = createMemo(() => groupID(props.node, props.level))
  const expanded = () => {
    const key = id()
    return key ? ctx.groupExpanded(key, props.node.kind) : false
  }
  return {
    id,
    expanded,
    toggle(anchor?: Renderable | null) {
      if (renderer.getSelection()?.getSelectedText()) return
      const key = id()
      if (key) ctx.setGroupExpanded(key, !expanded(), anchor)
    },
  }
}

function toolRefs(refs: readonly PartRef[], message: Renderers["message"]) {
  return refs.flatMap((ref): ToolRef[] => {
    const item = message(ref.messageID)
    if (item?.type !== "assistant") return []
    const part = resolvePart(item, ref.partID)
    return part?.type === "tool" ? [{ messageID: ref.messageID, part }] : []
  })
}

function descendants(node: Extract<SessionNode, { type: "group" }>) {
  const result: SessionEntry[] = []
  visitEntries(node.children, (entry) => result.push(entry))
  return result
}

/** Permission-blocked tools stay visible below the root group, even when collapsed. */
function PendingEntries(props: GroupProps & { entries: readonly SessionEntry[] }) {
  return (
    <Show when={!props.pendingOutside}>
      <For each={props.pending}>
        {(ref) => {
          const leaf = createMemo(() =>
            props.entries.find(
              (entry) =>
                entry.type === "part" && entry.ref.messageID === ref.messageID && entry.ref.partID === ref.partID,
            ),
          )
          return <Show when={leaf()}>{(item) => <EntryAnchor entry={item()}>{props.entry(item())}</EntryAnchor>}</Show>
        }}
      </For>
    </Show>
  )
}

function Children(
  props: GroupProps & {
    nodes: readonly SessionNode[]
    mode: "normal" | "thought" | "tool"
    /** A blank row around each item taller than a line; one-line items stay packed. */
    spaced?: boolean
  },
) {
  // Rendered heights by item, keyed by identity rather than position, so an inserted item cannot misalign them.
  const [heights, setHeights] = createStore<Record<string, number>>({})
  const key = (node: SessionNode) => {
    if (node.type === "group") return groupID(node, props.level + 1) ?? ""
    return JSON.stringify(entryRef(node.entry) ?? node.entry)
  }
  const tall = (node: SessionNode | undefined) => node !== undefined && (heights[key(node)] ?? 0) > 1
  return (
    <For each={props.nodes}>
      {(node, index) => {
        const content = () => (
          <Switch>
            <Match when={node.type === "group" ? node : undefined}>
              {(node) => (
                <Group
                  {...props}
                  node={node()}
                  level={props.level + 1}
                  pendingOutside
                  imagesOutside={props.imagesOutside || props.mode === "tool"}
                  completed={
                    props.completed ||
                    props.nodes
                      .slice(index() + 1)
                      .some((next) => next.type === "group" || !isPending(next.entry, props.pending)) ||
                    (node().kind === "reasoning" && reasoningCompleted(node().children, props.message))
                  }
                />
              )}
            </Match>
            <Match when={node.type === "entry" ? node : undefined}>
              {(node) => (
                <Show when={!isPending(node().entry, props.pending)}>
                  <Show
                    when={props.mode === "thought"}
                    fallback={
                      <EntryAnchor entry={node().entry}>
                        {props.entry(node().entry, props.mode === "tool" ? false : undefined)}
                      </EntryAnchor>
                    }
                  >
                    <ThoughtEntry entry={node().entry} message={props.message} first={index() === 0} />
                  </Show>
                </Show>
              )}
            </Match>
          </Switch>
        )
        if (!props.spaced) return content()
        return (
          <box
            flexShrink={0}
            marginTop={index() > 0 && (tall(props.nodes[index() - 1]) || tall(node)) ? 1 : 0}
            onSizeChange={function (this: BoxRenderable) {
              setHeights(key(node), this.height)
            }}
          >
            {content()}
          </box>
        )
      }}
    </For>
  )
}

function ThoughtEntry(props: { entry: SessionEntry; message: Renderers["message"]; first: boolean }) {
  const ctx = use()
  const theme = useTheme()
  const compact = () => ctx.verbosity() === "compact"
  const message = createMemo(() => {
    if (props.entry.type !== "part") return
    const item = props.message(props.entry.ref.messageID)
    return item?.type === "assistant" ? item : undefined
  })
  const part = createMemo(() => {
    const item = message()
    if (!item || props.entry.type !== "part") return
    const part = resolvePart(item, props.entry.ref.partID)
    return part?.type === "reasoning" ? part : undefined
  })
  const content = createMemo(() => {
    const item = part()
    return item ? reasoningContent(item) : ""
  })
  const streaming = () => part()?.time?.completed === undefined && message()?.time.completed === undefined
  return (
    <Show when={content()}>
      {/* Steps are spaced apart; in compact verbosity an open group has no header above its first. */}
      <EntryAnchor entry={props.entry} marginTop={compact() && props.first ? 0 : 1}>
        <box
          border={["left"]}
          customBorderChars={SplitBorder.customBorderChars}
          // Compact: the color of a collapsed thought's icon, so open and collapsed thinking read as one kind of line.
          borderColor={compact() ? theme.text.base : theme.decrease(theme.background.raised.base)}
          paddingLeft={1}
        >
          <ReasoningBody content={content()} streaming={streaming()} sourceStreaming={streaming()} />
        </box>
      </EntryAnchor>
    </Show>
  )
}

function isPending(entry: SessionEntry, pending: readonly PartRef[]) {
  return (
    entry.type === "part" &&
    pending.some((ref) => ref.messageID === entry.ref.messageID && ref.partID === entry.ref.partID)
  )
}

function reasoningCompleted(nodes: readonly SessionNode[], message: Renderers["message"]): boolean {
  return nodes.every((node) => {
    if (node.type === "group") return reasoningCompleted(node.children, message)
    if (node.entry.type !== "part") return false
    const item = message(node.entry.ref.messageID)
    if (item?.type !== "assistant") return false
    const part = resolvePart(item, node.entry.ref.partID)
    return part?.type === "reasoning" && part.time?.completed !== undefined
  })
}
