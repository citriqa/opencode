import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import type { SessionMessageInfo } from "@opencode/client"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

const session = {
  id: "ses_shell_more_line",
  title: "Shell more line",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const model = { providerID: "fixture", id: "fixture" }
const command = Array.from({ length: 15 }, (_, index) => `echo line ${index + 1}`).join("\n")
const messages: SessionMessageInfo[] = [
  { type: "user", id: "user", text: "Run it", time: { created: 1 } },
  {
    type: "assistant",
    id: "assistant",
    agent: "build",
    model,
    finish: "stop",
    time: { created: 2, completed: 4 },
    content: [
      {
        type: "tool",
        id: "shell",
        name: "shell",
        time: { created: 2, completed: 3 },
        state: {
          status: "completed",
          input: { command },
          content: [{ type: "text", text: "done" }],
          metadata: {},
        },
      },
      { type: "text", text: "Shell answer" },
    ],
  },
]

const rowOf = (frame: string, text: string) => frame.split("\n").findIndex((line) => line.includes(text))

// The span that draws a text in the current frame.
const spanOf = (setup: Awaited<ReturnType<typeof createTestRenderer>>, text: string) => {
  const span = setup
    .captureSpans()
    .lines.flatMap((line) => line.spans)
    .find((span) => span.text.includes(text))
  expect(span).toBeDefined()
  return span!
}

// A command cut in a block opened from its one-line row is followed, in the block's body, by an indented line in
// the action colour that counts its hidden lines. A click on that line expands the block; a click on the command
// collapses it to the row again.
test("a cut command's hidden-lines line expands the block, the command collapses it", async () => {
  await using state = await tmpdir()
  const setup = await createTestRenderer({ width: 100, height: 40, kittyKeyboard: true, targetFps: 240, maxFps: 1000 })
  await setup.renderer.setupTerminal()
  setup.renderer.start()
  const calls = createFetch((url) => {
    if (url.pathname === "/api/session") return json({ data: [session], cursor: {} })
    if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
    if (url.pathname === `/api/session/${session.id}/message`) return json({ data: messages.toReversed(), cursor: {} })
    if (url.pathname === `/api/session/${session.id}/inbox` || url.pathname === `/api/session/${session.id}/permission`)
      return json({ data: [] })
  }, createEventStream())
  const server = Bun.serve({ port: 0, idleTimeout: 0, fetch: (request) => calls.fetch(request) })
  const { run } = await import("../src/app")
  const ready = Promise.withResolvers<void>()
  const task = Effect.runPromise(
    run({
      app: { name: "test", version: "test", channel: "test" },
      server: { endpoint: { url: server.url.toString() } },
      config: {
        get: async () => ({ animations: false, tabs: { enabled: false }, session: { verbosity: "compact" } }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  const click = async (text: string) => {
    const row = rowOf(setup.captureCharFrame(), text)
    expect(row).toBeGreaterThan(0)
    // Reset OpenTUI's multi-click history so a second click on a row is not a word selection.
    setup.renderer.clearSelection()
    await setup.mockMouse.click(8, row)
    await setup.waitForVisualIdle({ quietFrames: 3 })
  }
  try {
    await Promise.race([ready.promise, task])
    await setup.waitForFrame((frame) => frame.includes("Shell answer"))
    await setup.waitForVisualIdle({ quietFrames: 3 })
    expect(setup.captureCharFrame()).not.toContain("echo line 2")

    await click("echo line 1")
    // The output's line leaves the command nine, one of them for the hidden-lines line.
    const open = setup.captureCharFrame()
    const more = "+7 more command lines"
    const lines = open.split("\n")
    expect(rowOf(open, more)).toBe(rowOf(open, "echo line 8") + 1)
    expect(open).not.toContain("echo line 9")
    expect(rowOf(open, "done")).toBe(rowOf(open, more) + 1)
    expect(lines[rowOf(open, more)].indexOf(more)).toBe(lines[rowOf(open, "echo line 8")].indexOf("echo line 8") + 2)
    // In the body, on the output's background, in a colour of its own. The mouse leaves the block first: hovering
    // changes both.
    await setup.mockMouse.moveTo(8, 0)
    await setup.waitForVisualIdle({ quietFrames: 3 })
    expect(spanOf(setup, more).bg.equals(spanOf(setup, "done").bg)).toBe(true)
    expect(spanOf(setup, more).fg.equals(spanOf(setup, "done").fg)).toBe(false)

    await click(more)
    const expanded = setup.captureCharFrame()
    expect(expanded).toContain("echo line 15")
    expect(expanded).not.toContain("more command lines")

    await click("echo line 1")
    const collapsed = setup.captureCharFrame()
    expect(collapsed).not.toContain("echo line 2")
    expect(collapsed).toContain("Shell answer")
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
}, 20000)
