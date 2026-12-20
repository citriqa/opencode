import { expect, test } from "bun:test"
import { directory, json } from "./fixture/tui-client"
import { tmpdir } from "./fixture/fixture"
import { createAppFixture } from "./fixture/app"

// Tab completes `/compact` to `/compact ` for the user to add instructions; Enter on the same item still runs it.
async function open(compactBodies: unknown[]) {
  const state = await tmpdir()
  const location = { directory, project: { id: "project", directory, canonical: directory } }
  const session = {
    id: `ses_${crypto.randomUUID()}`,
    projectID: "project",
    title: "Compact completion fixture",
    agent: "build",
    model: { providerID: "demo", id: "model" },
    location: { directory },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, updated: 0 },
  }
  const setup = await createAppFixture({
    state: state.path,
    config: { animations: false },
    args: { sessionID: session.id },
    fetch: async (url, request) => {
      if (url.pathname === "/api/location") return json(location)
      if (url.pathname === "/api/agent")
        return json({ location, data: [{ id: "build", mode: "primary", hidden: false, permissions: [] }] })
      if (url.pathname === "/api/provider") return json({ location, data: [{ id: "demo", name: "Demo" }] })
      if (url.pathname === "/api/model")
        return json({
          location,
          data: [
            { id: "model", providerID: "demo", name: "Demo Model", variants: [], cost: [], time: { released: 0 } },
          ],
        })
      if (url.pathname === "/api/command") return json({ location, data: [] })
      if (url.pathname === `/api/session/${session.id}`) return json({ data: session })
      if (/^\/api\/session\/[^/]+\/(message|inbox|permission)$/.test(url.pathname))
        return json({ data: [], cursor: {} })
      if (url.pathname === `/api/session/${session.id}/compact`) {
        compactBodies.push(await request.json())
        return json({ data: {} })
      }
      return undefined
    },
  })
  await setup.ready
  await setup.waitForFrame((frame) => frame.includes("Demo Model"))
  return { setup, state }
}

test("Tab on /compact in the autocomplete inserts it for instructions instead of running it", async () => {
  const bodies: unknown[] = []
  const { setup, state } = await open(bodies)
  await using _state = state
  await using _setup = setup
  await setup.mockInput.typeText("/compact")
  await setup.waitForFrame(
    (frame) => frame.includes("compact older session context") || frame.includes("Compact session"),
  )
  setup.mockInput.pressTab()
  await setup.waitForFrame((frame) => frame.includes("/compact "))
  expect(bodies).toEqual([])

  await setup.mockInput.typeText("keep the file paths")
  await setup.waitForFrame((frame) => frame.includes("/compact keep the file paths"))
  setup.mockInput.pressEnter()
  await setup.waitFor(() => bodies.length === 1)
  expect(bodies[0]).toMatchObject({ instructions: "keep the file paths" })
}, 30_000)

test("Enter on /compact in the autocomplete still runs it without instructions", async () => {
  const bodies: unknown[] = []
  const { setup, state } = await open(bodies)
  await using _state = state
  await using _setup = setup
  await setup.mockInput.typeText("/compact")
  await setup.waitForFrame(
    (frame) => frame.includes("Compact session") || frame.includes("compact older session context"),
  )
  setup.mockInput.pressEnter()
  await setup.waitFor(() => bodies.length === 1)
  expect(bodies[0]).not.toHaveProperty("instructions")
}, 30_000)
