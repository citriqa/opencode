import { expect, test } from "bun:test"
import { createTestRenderer } from "@opentui/core/testing"
import { Effect, FileSystem } from "effect"
import { Global } from "@opencode/util/global"
import type { SessionMessageInfo } from "@opencode/client"
import { createEventStream, createFetch, directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"

const session = {
  id: "ses_edit_collapse",
  title: "Edit collapse",
  projectID: "proj_test",
  location: { directory },
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 0, updated: 0 },
}
const model = { providerID: "fixture", id: "fixture" }
const patch = ["--- a/notes.txt", "+++ b/notes.txt", "@@ -1,2 +1,2 @@", " unchanged line", "-old line", "+new line", ""].join(
  "\n",
)
const messages: SessionMessageInfo[] = [
  { type: "user", id: "user", text: "Edit it", time: { created: 1 } },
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
        id: "edit",
        name: "edit",
        time: { created: 2, completed: 3 },
        state: {
          status: "completed",
          input: { path: "notes.txt" },
          content: [{ type: "text", text: "done" }],
          metadata: {
            files: [
              { type: "update", file: "notes.txt", filePath: "notes.txt", patch, additions: 1, deletions: 1 },
            ],
          },
        },
      },
      { type: "text", text: "Edit answer" },
    ],
  },
]

const rowOf = (frame: string, text: string) => frame.split("\n").findIndex((line) => line.includes(text))

// A click on the left edge of an opened block, or on its head, returns it to its row; a click in its body does not,
// so that selecting a diff's text leaves it open.
test("a click on an opened edit's left edge collapses it to its row, one in its body does not", async () => {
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
        get: async () => ({
          animations: false,
          tabs: { enabled: false },
          session: { verbosity: "compact" },
          diffs: { view: "unified" },
        }),
        update: async () => ({}),
      },
      packages: { prepare: async () => ({ directory: "" }) },
      args: { sessionID: session.id },
      terminalHandoff: async () => ({ renderer: setup.renderer, mode: "dark", complete: ready.resolve }),
      log: () => {},
    }).pipe(Effect.provide(Global.layerWith({ state: state.path })), Effect.provide(FileSystem.layerNoop({}))),
  )
  const click = async (text: string, column = 30) => {
    const row = rowOf(setup.captureCharFrame(), text)
    expect(row).toBeGreaterThan(0)
    // Reset OpenTUI's multi-click history so a second click on a row is not a word selection.
    setup.renderer.clearSelection()
    await setup.mockMouse.click(column, row)
    await setup.waitForVisualIdle({ quietFrames: 3 })
  }
  // A column of the block's left edge on a text's row: its border at offset 0, then the padding.
  const edge = (text: string, offset: number) => {
    const line = setup.captureCharFrame().split("\n")[rowOf(setup.captureCharFrame(), text)]
    expect(line).toContain("┃")
    return line.indexOf("┃") + offset
  }
  try {
    await Promise.race([ready.promise, task])
    await setup.waitForFrame((frame) => frame.includes("Edit answer"))
    await setup.waitForVisualIdle({ quietFrames: 3 })
    expect(setup.captureCharFrame()).not.toContain("new line")

    await click("Edit notes.txt")
    expect(setup.captureCharFrame()).toContain("new line")

    // A click in the diff leaves it open.
    await click("new line")
    expect(setup.captureCharFrame()).toContain("new line")

    // The block's border and its padding, beside the diff, collapse it.
    await click("new line", edge("new line", 0))
    const collapsed = setup.captureCharFrame()
    expect(collapsed).not.toContain("new line")
    expect(collapsed).toContain("Edit notes.txt")
    expect(collapsed).toContain("Edit answer")

    await click("Edit notes.txt")
    expect(setup.captureCharFrame()).toContain("new line")
    await click("new line", edge("new line", 2))
    expect(setup.captureCharFrame()).not.toContain("new line")

    // And its head still collapses it.
    await click("Edit notes.txt")
    await click("← Edit")
    expect(setup.captureCharFrame()).not.toContain("new line")
  } finally {
    setup.renderer.destroy()
    await task
    await server.stop()
  }
}, 20000)
