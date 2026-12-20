import { Agent } from "@opencode/core/agent"
import { expect } from "bun:test"
import { DateTime, Effect, Layer } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { Project } from "@opencode/core/project"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { Money } from "@opencode/schema/money"
import { location } from "./fixture/location"
import { it } from "./lib/effect"

const ref = location({ directory: AbsolutePath.make("test") })
const layer = AppNodeBuilder.build(
  LayerNode.group([Provider.node, Model.node, ModelResolver.node, SessionRunnerModel.node, Agent.node]),
  [Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(ref)))],
)
const providerID = Provider.ID.make("acme")
const modelID = Model.ID.make("acme-model")

const session = Session.Info.make({
  id: Session.ID.make("ses_agent_cache"),
  projectID: Project.ID.global,
  title: "test",
  model: { id: modelID, providerID },
  cost: Money.USD.zero,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: DateTime.makeUnsafe(0), updated: DateTime.makeUnsafe(0) },
  location: ref,
})

// The model's own lifetimes differ for each kind of session, so the one a request ends up with shows which setting won.
const modelCache = { ttl: "24h", mainTtl: "1h", subagentTtl: "5m" } as const

const resolveFor = (agentID: Agent.ID) =>
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const models = yield* Model.Service
    const agents = yield* Agent.Service
    const runner = yield* SessionRunnerModel.Service
    yield* providers.transform((editor) => {
      editor.update(providerID, () => {})
      editor.models.update(providerID, modelID, (model) => {
        model.package = "@opencode/ai/providers/openai-compatible"
        model.settings = { baseURL: "https://acme.example/v1", apiKey: "secret", cache: modelCache }
      })
    })
    yield* agents.transform((editor) => {
      editor.update(Agent.ID.make("cached"), (agent) => {
        agent.mode = "subagent"
        agent.cache = { ttl: "1h" }
      })
      editor.update(Agent.ID.make("plain"), (agent) => {
        agent.mode = "subagent"
      })
    })
    return yield* runner.resolve(session, models.available, { kind: "primary", agent: agentID })
  }).pipe(Effect.provide(layer))

it.effect("an agent's cache.ttl replaces the model's ttl, mainTtl and subagentTtl", () =>
  Effect.gen(function* () {
    const resolved = yield* resolveFor(Agent.ID.make("cached"))

    expect(resolved.cache).toMatchObject({ ttl: "1h", mainTtl: "1h", subagentTtl: "1h" })
    expect(Provider.cacheTTL(resolved.cache, false)).toBe("1h")
    expect(Provider.cacheTTL(resolved.cache, true)).toBe("1h")
  }),
)

it.effect("an agent without cache.ttl leaves the model's lifetimes", () =>
  Effect.gen(function* () {
    const resolved = yield* resolveFor(Agent.ID.make("plain"))

    expect(resolved.cache).toMatchObject(modelCache)
    expect(Provider.cacheTTL(resolved.cache, false)).toBe("1h")
    expect(Provider.cacheTTL(resolved.cache, true)).toBe("5m")
  }),
)
