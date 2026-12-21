import type { FileSystem } from "@opencode/core/filesystem"
import { describe, expect } from "bun:test"
import { AIError, TransportError } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Automation } from "@opencode/schema/automation"
import { CodeModeAgents } from "@opencode/core/codemode/agents"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance/service"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { makeLocationServiceMap } from "./fixture/location-service-map"
import type { LocationServices } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionExecution } from "@opencode/core/session/execution"
import { SubagentReport } from "@opencode/core/session/execution/subagent-report"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionPromptOrigin } from "@opencode/core/session/prompt-origin"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Cause, Context, DateTime, Deferred, Effect, Exit, Layer, Schema, Scope } from "effect"
import { eq, sql } from "drizzle-orm"
import { testEffect } from "./lib/effect"

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, SessionStore.node, SessionInbox.node, SessionProjector.node, Job.node]),
  ),
)

type SessionID = SessionSchema.ID
type Drain = (input: Parameters<SessionRunner.Interface["drain"]>[0]) => Effect.Effect<void, SessionRunner.RunError>

describe("SubagentReport settlement", () => {
  it.effect("reports a directly prompted child when it goes idle", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = sessionID("ses_direct_parent")
      const child = sessionID("ses_direct_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Direct audit" })
      yield* seedAssistant(database, child, 100, "Investigation complete")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.wake(child)
      yield* execution.awaitIdle(child)
      yield* execution.awaitIdle(parent)

      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          type: "synthetic",
          payload: {
            text: [
              `<background-result kind="subagent" sessionID="${child}" state="completed" description="Direct audit">`,
              "Investigation complete",
              "</background-result>",
            ].join("\n"),
            metadata: { source: "subagent", childID: child, agent: "explore", state: "completed" },
          },
          delivery: "steer",
        },
      ])
    }),
  )

  it.effect("keeps an automation run's child quiet unless the parent followed up through a Job", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_automation_parent")
      const child = Automation.runSessionID(Automation.ID.make("aut_quiet"), 1)
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Morning triage" })
      yield* seedAssistant(database, child, 100, "Triage done")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.wake(child)
      yield* execution.awaitIdle(child)
      yield* execution.awaitIdle(parent)
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])

      // A follow-up the parent sends with the subagent tool runs as a Job, and that reports as usual.
      yield* seedAssistant(database, child, 200, "Follow-up done")
      const job = yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Morning triage",
        },
        background: true,
        run: execution.resume(child).pipe(Effect.as("")),
      })
      yield* jobs.wait({ id: job.id })
      const reports = yield* SessionInbox.list(database.db, parent)
      expect(reports).toHaveLength(1)
      expect(text(reports[0])).toContain("Follow-up done")
    }),
  )

  it.effect("attributes each period of a child to the inputs that started it", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_client_parent")
      const child = sessionID("ses_client_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Conversation" })

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)
      // Rows seeded below `from` precede the next period, which starts at the Session's next event.
      const period = (from: number, rows: Effect.Effect<void>) =>
        Effect.gen(function* () {
          yield* Bus.reserveSequence(database.db, child, from)
          yield* rows
          yield* execution.wake(child)
          yield* execution.awaitIdle(child)
          yield* execution.awaitIdle(parent)
          return yield* SessionInbox.list(database.db, parent)
        })

      // A person's prompt: the parent hears nothing. The metadata a client sends stays beside the mark.
      expect(
        yield* period(
          0,
          Effect.all([
            seedUser(database, child, 50, "Why that file?", SessionPromptOrigin.markClient({ displayText: "Why?" })),
            seedAssistant(database, child, 100, "Because of the import"),
          ]).pipe(Effect.asVoid),
        ),
      ).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })

      // A follow-up the parent sends with the subagent tool runs as a Job, and that reports as usual.
      yield* Bus.reserveSequence(database.db, child, 1000)
      yield* seedUser(database, child, 1050, "Check the other module too")
      yield* seedAssistant(database, child, 1100, "Follow-up done")
      const job = yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Conversation",
        },
        background: true,
        run: execution.resume(child).pipe(Effect.as("")),
      })
      yield* jobs.wait({ id: job.id })
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(1)

      // The notice of background work a parent's round launched reports, though a person wrote to the child since.
      yield* seedUser(database, child, 1500, "And now?", SessionPromptOrigin.markClient(undefined))
      const launchedByParent = yield* period(
        2000,
        Effect.all([
          seedSynthetic(database, child, 2050, "Shell done", SessionPromptOrigin.AGENT),
          seedAssistant(database, child, 2100, "The build passed"),
        ]).pipe(Effect.asVoid),
      )
      expect(launchedByParent).toHaveLength(2)
      expect(text(launchedByParent[1])).toContain("The build passed")

      // The notice of work the person's round launched does not, though the parent followed up since.
      expect(
        yield* period(
          3000,
          Effect.all([
            seedSynthetic(database, child, 3050, "Shell done", SessionPromptOrigin.CLIENT),
            seedAssistant(database, child, 3100, "Your tests passed"),
          ]).pipe(Effect.asVoid),
        ),
      ).toHaveLength(2)

      // A notice of unknown cause continues the round before it, here the person's.
      expect(
        yield* period(
          4000,
          Effect.all([
            seedSynthetic(database, child, 4050, "Goal check"),
            seedAssistant(database, child, 4100, "Still on it"),
          ]).pipe(Effect.asVoid),
        ),
      ).toHaveLength(2)

      // A period that took in the parent's notice and the person's prompt together answers the parent too.
      const mixed = yield* period(
        5000,
        Effect.all([
          seedSynthetic(database, child, 5050, "Shell done", SessionPromptOrigin.AGENT),
          seedUser(database, child, 5060, "Also this", SessionPromptOrigin.markClient(undefined)),
          seedAssistant(database, child, 5100, "Both handled"),
        ]).pipe(Effect.asVoid),
      )
      expect(mixed).toHaveLength(3)
      expect(text(mixed[2])).toContain("Both handled")
    }),
  )

  it.effect("does not report a Code Mode agent() child unless a follow-up is sent through a Job", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_codemode_parent")
      const child = sessionID("ses_codemode_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], {
        parent_id: parent,
        agent: "explore",
        title: "Code Mode worker",
        metadata: { [CodeModeAgents.METADATA_KEY]: { childID: child, structured: false } },
      })
      yield* seedAssistant(database, child, 100, "Worker done")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.wake(child)
      yield* execution.awaitIdle(child)
      yield* execution.awaitIdle(parent)
      expect(yield* claims(database)).toEqual({ [parent]: false, [child]: false })
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])

      yield* seedAssistant(database, child, 200, "Follow-up done")
      const job = yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Code Mode worker",
        },
        background: true,
        run: execution.resume(child).pipe(Effect.as("")),
      })
      yield* jobs.wait({ id: job.id })
      yield* execution.awaitIdle(parent)
      const reports = yield* SessionInbox.list(database.db, parent)
      expect(reports).toHaveLength(1)
      expect(text(reports[0])).toContain("Follow-up done")
    }),
  )

  it.effect("keeps stopping children quiet", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_cm_parent")
      const stopping = sessionID("ses_cm_stopping")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [stopping], { parent_id: parent, agent: "explore" })
      yield* seedAssistant(database, stopping, 100, "Stopping reply")

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)

      CodeModeAgents.markStopping(stopping)
      yield* Effect.gen(function* () {
        const job = yield* jobs.start({
          id: stopping,
          type: "subagent",
          recovery: {
            kind: "subagent",
            parentSessionID: parent,
            childSessionID: stopping,
            agent: "explore",
            description: "Stopping child",
          },
          background: true,
          run: execution.resume(stopping).pipe(Effect.as("")),
        })
        yield* jobs.wait({ id: job.id })
        yield* execution.awaitIdle(stopping)
      }).pipe(Effect.ensuring(Effect.sync(() => CodeModeAgents.unmarkStopping(stopping))))

      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* jobs.pendingBackground).toEqual([])
    }),
  )

  it.effect("reports immediately with still-running background work and skips non-running descendants", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_bgreport_parent")
      const child = sessionID("ses_bgreport_child")
      const active = sessionID("ses_bgreport_active")
      const cancelled = sessionID("ses_bgreport_cancelled")
      const stopping = sessionID("ses_bgreport_stopping")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Background audit" })
      yield* seedSessions(database, [active, cancelled, stopping], { parent_id: child })

      const shell = yield* jobs.start({
        id: "sh_bgreport_shell",
        type: "shell",
        recovery: { kind: "shell", sessionID: child, shellID: "sh_1", command: "bun test\n  --watch" },
        background: true,
        run: Effect.never,
      })
      const image = yield* jobs.start({
        id: "image_bgreport",
        type: "generate_image",
        recovery: { kind: "image", sessionID: child, path: "/tmp/chart.png", model: "test/painter" },
        background: true,
        run: Effect.never,
      })
      yield* jobs.start({
        id: cancelled,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: child,
          childSessionID: cancelled,
          agent: "explore",
          description: "Cancelled descendant",
        },
        background: true,
        run: Effect.never,
      })
      yield* jobs.cancel(cancelled)

      const started = yield* Deferred.make<void>()
      const released = yield* Deferred.make<void>()
      const stoppingStarted = yield* Deferred.make<void>()
      const cleanup = yield* Deferred.make<void>()
      const gate = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(released)))
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) => {
        if (sessionID === active || sessionID === cancelled) return gate
        if (sessionID === stopping)
          return Deferred.succeed(stoppingStarted, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.await(cleanup)),
          )
        return Effect.void
      })
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.resume(active).pipe(Effect.forkIn(scope))
      yield* execution.resume(cancelled).pipe(Effect.forkIn(scope))
      yield* execution.resume(stopping).pipe(Effect.forkIn(scope))
      yield* Deferred.await(started)
      yield* Deferred.await(stoppingStarted)
      // A stopping execution still owns cleanup, but it is no longer running work.
      expect(yield* execution.interrupt(stopping)).toBe(true)
      expect(yield* execution.isActive(stopping)).toBe(true)

      yield* seedAssistant(database, child, 200, "Started tests")
      yield* execution.wake(child)
      yield* execution.awaitIdle(child)

      // The report does not wait for descendants: they are genuinely draining right now.
      expect(yield* execution.isActive(active)).toBe(true)
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        {
          payload: {
            text: [
              `<background-result kind="subagent" sessionID="${child}" state="running" description="Background audit">`,
              "Started tests",
              "",
              "Background work still running:",
              "- shell (sh_1): bun test --watch",
              "- image (test/painter): /tmp/chart.png",
              `- subagent (subagent, sessionID: ${active}): ${active}`,
              "</background-result>",
            ].join("\n"),
            metadata: { state: "completed" },
          },
        },
      ])

      if (!shell.notificationID || !image.notificationID) return yield* Effect.die("background marker missing")
      yield* jobs.completeBackground(shell.notificationID)
      yield* jobs.completeBackground(image.notificationID)
      yield* Deferred.succeed(cleanup, undefined)
    }),
  )

  it.effect("reports each later busy period with its own boundary and without stale running work", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_period_parent")
      const child = sessionID("ses_period_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Turn audit" })

      const shellDone = yield* Deferred.make<void>()
      const shell = yield* jobs.start({
        id: "sh_period_shell",
        type: "shell",
        recovery: { kind: "shell", sessionID: child, shellID: "sh_turn", command: "bun test" },
        background: true,
        run: Deferred.await(shellDone).pipe(Effect.as("done")),
      })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)

      yield* seedAssistant(database, child, 100, "Started tests")
      yield* execution.wake(child)
      yield* execution.awaitIdle(child)
      const first = yield* SessionInbox.list(database.db, parent)
      expect(text(first[0])).toContain("Started tests")
      expect(text(first[0])).toContain("Background work still running:\n- shell (sh_turn): bun test")

      // The shell finishing wakes the child: that is a new busy period with its own boundary.
      yield* Deferred.succeed(shellDone, undefined)
      yield* jobs.wait({ id: shell.id })
      const marker = (yield* jobs.pendingBackground)[0]
      if (!marker) return yield* Effect.die("shell marker missing")
      yield* jobs.completeBackground(marker.notificationID)
      yield* seedAssistant(database, child, 200, "Tests green")
      yield* execution.wake(child)
      yield* execution.awaitIdle(child)

      const second = yield* SessionInbox.list(database.db, parent)
      expect(second).toHaveLength(2)
      expect(second[1]?.id).not.toBe(first[0]?.id)
      expect(text(second[1])).toContain("Tests green")
      expect(text(second[1])).not.toContain("Started tests")
      expect(text(second[1])).not.toContain("Background work still running:")

      // A human or parent follow-up prompt is another period with its own answer.
      yield* seedAssistant(database, child, 300, "Follow-up answer")
      const inbox = yield* SessionInbox.Service
      yield* inbox.admit({
        id: SessionMessage.ID.create(),
        sessionID: child,
        item: { type: "user", payload: { text: "Follow up" }, delivery: "steer" },
      })
      yield* execution.wake(child)
      yield* execution.awaitIdle(child)
      const third = yield* SessionInbox.list(database.db, parent)
      expect(third).toHaveLength(3)
      expect(text(third[2])).toContain("Follow-up answer")
      expect(text(third[2])).not.toContain("Tests green")
    }),
  )

  it.effect("keeps control-only periods quiet while background jobs still report their own completion", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_quiet_parent")
      const child = sessionID("ses_quiet_child")
      const jobChild = sessionID("ses_quiet_job_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child, jobChild], { parent_id: parent })

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)

      // Empty wake and manual compaction both settle without a completed answer.
      yield* execution.wake(child)
      yield* execution.awaitIdle(child)
      const inbox = yield* SessionInbox.Service
      yield* inbox.admitCompaction({
        id: SessionMessage.ID.create(),
        sessionID: child,
        delivery: "steer",
      })
      yield* execution.wake(child)
      yield* execution.awaitIdle(child)
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])

      // A background Job promised a report marker: an empty run must clear it with NO_TEXT.
      const job = yield* jobs.start({
        id: jobChild,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: jobChild,
          agent: "explore",
          description: "Empty job",
        },
        background: true,
        run: execution.resume(jobChild).pipe(Effect.as("")),
      })
      yield* jobs.wait({ id: job.id })
      const reports = yield* SessionInbox.list(database.db, parent)
      expect(reports).toHaveLength(1)
      expect(text(reports[0])).toContain("Subagent completed without a text response.")
      expect(yield* jobs.pendingBackground).toEqual([])
      expect(yield* jobs.backgroundJobs).toEqual([])
    }),
  )

  it.effect("reports failures and user interruptions with running work preserved", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_terminal_parent")
      const failed = sessionID("ses_terminal_failed")
      const cancelled = sessionID("ses_terminal_cancelled")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [failed, cancelled], { parent_id: parent, agent: "explore" })

      yield* jobs.start({
        id: "sh_terminal_failed",
        type: "shell",
        recovery: { kind: "shell", sessionID: failed, shellID: "sh_fail", command: "bun test" },
        background: true,
        run: Effect.never,
      })
      yield* jobs.start({
        id: "sh_terminal_cancelled",
        type: "shell",
        recovery: { kind: "shell", sessionID: cancelled, shellID: "sh_cancel", command: "bun test" },
        background: true,
        run: Effect.never,
      })

      const started = yield* Deferred.make<void>()
      const released = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) => {
        if (sessionID === failed)
          return Effect.fail(
            new AIError({
              reason: new TransportError({ message: "Disconnected", transport: "http", operation: "request" }),
            }),
          )
        if (sessionID === cancelled)
          return Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(released)))
        return Effect.void
      })
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.wake(failed)
      yield* execution.awaitIdle(failed)
      const reports = yield* SessionInbox.list(database.db, parent)
      expect(text(reports[0])).toContain('state="error"')
      expect(text(reports[0])).toContain("Disconnected")
      expect(text(reports[0])).toContain("Background work still running:\n- shell (sh_fail): bun test")

      yield* execution.resume(cancelled).pipe(Effect.forkIn(scope))
      yield* Deferred.await(started)
      expect(yield* execution.interrupt(cancelled)).toBe(true)
      yield* execution.awaitIdle(cancelled)
      const afterCancel = yield* SessionInbox.list(database.db, parent)
      expect(afterCancel).toHaveLength(2)
      expect(text(afterCancel[1])).toContain('state="cancelled"')
      expect(text(afterCancel[1])).toContain("Subagent cancelled")
      expect(text(afterCancel[1])).toContain("Background work still running:\n- shell (sh_cancel): bun test")
    }),
  )

  it.effect("keeps a person's failed or interrupted round quiet", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = sessionID("ses_client_terminal_parent")
      const failed = sessionID("ses_client_terminal_failed")
      const cancelled = sessionID("ses_client_terminal_cancelled")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [failed, cancelled], { parent_id: parent, agent: "explore" })
      // Seeded above the Sessions' first events, so the periods below took these prompts in.
      yield* seedUser(database, failed, 50, "Try again", SessionPromptOrigin.markClient(undefined))
      yield* seedUser(database, cancelled, 50, "Look at this", SessionPromptOrigin.markClient(undefined))

      const started = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) => {
        if (sessionID === failed)
          return Effect.fail(
            new AIError({
              reason: new TransportError({ message: "Disconnected", transport: "http", operation: "request" }),
            }),
          )
        if (sessionID === cancelled) return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
        return Effect.void
      })
      const execution = Context.get(context, SessionExecution.Service)

      yield* execution.wake(failed)
      yield* execution.awaitIdle(failed)
      yield* execution.resume(cancelled).pipe(Effect.forkIn(scope))
      yield* Deferred.await(started)
      expect(yield* execution.interrupt(cancelled)).toBe(true)
      yield* execution.awaitIdle(cancelled)
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* claims(database)).toEqual({ [parent]: false, [failed]: false, [cancelled]: false })
    }),
  )

  it.effect("reports a creation-tick cancellation exactly once without a bound started event", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_tick_parent")
      const child = sessionID("ses_tick_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Created then cancelled" })

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.never)
      const execution = Context.get(context, SessionExecution.Service)
      const job = yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Created then cancelled",
        },
        background: true,
        run: execution.resume(child).pipe(Effect.as("")),
      })

      // Match the tool's onInterrupt: cancel the job and interrupt the execution before
      // the coordinator's leading yield lets `started` run.
      yield* jobs.cancel(child)
      yield* execution.interrupt(child)
      yield* execution.awaitIdle(child)

      const reports = yield* SessionInbox.list(database.db, parent)
      expect(reports).toHaveLength(1)
      expect(text(reports[0])).toContain('state="cancelled"')
      expect(text(reports[0])).toContain(`sessionID="${child}"`)
      expect(yield* jobs.pendingBackground).toEqual([])
      expect(job.id).toBe(child)
    }),
  )

  it.effect("sends nothing on shutdown and preserves the claim and running job marker", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_shutdown_parent")
      const child = sessionID("ses_shutdown_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Shutdown audit" })

      const started = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      const context = yield* buildExecution(scope, () =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      )
      const execution = Context.get(context, SessionExecution.Service)
      const job = yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Shutdown audit",
        },
        background: true,
        run: execution.resume(child).pipe(Effect.as("")),
      })
      yield* Deferred.await(started)
      expect((yield* claims(database))[child]).toBe(true)

      yield* Scope.close(scope, Exit.void)
      yield* jobs.wait({ id: job.id })
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      // Shutdown keeps the claim and the running marker so the next boot resumes the turn.
      expect((yield* claims(database))[child]).toBe(true)
      const marker = (yield* jobs.pendingBackground)[0]
      expect(marker).toMatchObject({ id: child, status: "running" })
      if (marker) yield* jobs.completeBackground(marker.notificationID)
    }),
  )
})

describe("Origin of background work", () => {
  it.effect("records the launching round's origin on the Job and carries it on the notice", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const inbox = yield* SessionInbox.Service
      const child = sessionID("ses_origin_child")
      yield* seedSessions(database, [child])
      yield* seedUser(database, child, 10, "Run the tests", SessionPromptOrigin.markClient(undefined))
      const shell = (id: string, origin?: SessionPromptOrigin.Origin) =>
        jobs.start({
          id,
          type: "shell",
          recovery: { kind: "shell", sessionID: child, shellID: id, command: "bun test", ...(origin ? { origin } : {}) },
          background: true,
          run: Effect.never,
        })
      const recorded = (notificationID: SessionMessage.ID | undefined) =>
        database.db
          .select({ recovery: JobTable.recovery })
          .from(JobTable)
          .where(eq(JobTable.notification_id, notificationID!))
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => row?.recovery.origin),
          )
      const notice = (id: SessionMessage.ID, origin?: string) =>
        inbox.admit({
          id,
          sessionID: child,
          item: {
            type: "synthetic",
            delivery: "steer",
            payload: SessionInbox.SyntheticPayload.make({
              text: "done",
              metadata: { source: "shell", ...(origin ? { [SessionPromptOrigin.KEY]: origin } : {}) },
            }),
          },
        })
      const metadata = (item: SessionInbox.Info) => (item.type === "synthetic" ? item.payload.metadata : undefined)

      // The person's round launches the shell, and its notice says so over what the sender put there.
      const launched = yield* shell("sh_client")
      expect(yield* recorded(launched.notificationID)).toBe(SessionPromptOrigin.CLIENT)
      expect(metadata(yield* notice(launched.notificationID!, SessionPromptOrigin.AGENT))).toEqual({
        source: "shell",
        origin: SessionPromptOrigin.CLIENT,
      })

      // Work started again with a recorded origin (a restart) keeps it.
      const resumed = yield* shell("sh_resumed", SessionPromptOrigin.AGENT)
      expect(yield* recorded(resumed.notificationID)).toBe(SessionPromptOrigin.AGENT)

      // A notice that belongs to no Job has no known origin, whatever its sender claims.
      expect(metadata(yield* notice(SessionMessage.ID.create(), SessionPromptOrigin.CLIENT))).toEqual({
        source: "shell",
      })

      yield* jobs.cancelSession(child, { quiet: true })
    }),
  )
})

describe("Origin of work launched in a period", () => {
  it.effect("gives work launched after a client steered into an agent's period the agent's origin", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_steer_parent")
      const child = sessionID("ses_steer_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore" })
      // Seeded above the child's first event, so the period below took both in: the parent's prompt, then a steer.
      yield* seedUser(database, child, 50, "Check the module")
      yield* seedUser(database, child, 60, "Also the tests", SessionPromptOrigin.markClient(undefined))

      const launched = yield* Deferred.make<SessionMessage.ID | undefined>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        sessionID !== child
          ? Effect.void
          : jobs
              .start({
                id: "sh_steered",
                type: "shell",
                recovery: { kind: "shell", sessionID: child, shellID: "sh_steered", command: "bun test" },
                background: true,
                run: Effect.never,
              })
              .pipe(Effect.flatMap((info) => Deferred.succeed(launched, info.notificationID))),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.wake(child)
      const notificationID = yield* Deferred.await(launched)
      yield* execution.awaitIdle(child)

      const row = yield* database.db
        .select({ recovery: JobTable.recovery })
        .from(JobTable)
        .where(eq(JobTable.notification_id, notificationID!))
        .get()
        .pipe(Effect.orDie)
      // The steer is the latest input, but the period answers the parent, and so does the work it launched.
      expect(row?.recovery.origin).toBe(SessionPromptOrigin.AGENT)
      yield* jobs.cancelSession(child, { quiet: true })
    }),
  )

  it.effect("gives a subagent launched through its service the origin of the launching period", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const parent = sessionID("ses_service_parent")
      const child = sessionID("ses_service_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore" })
      // The parent's period took in an agent's prompt, then a client's steer.
      yield* seedUser(database, parent, 50, "Delegate the review")
      yield* seedUser(database, parent, 60, "Quickly please", SessionPromptOrigin.markClient(undefined))

      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const holder: { subagents?: SubagentJob.Interface } = {}
      const launched = yield* Deferred.make<void>()
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        sessionID !== parent || !holder.subagents
          ? Effect.void
          : holder.subagents
              .start({ kind: "subagent", parentSessionID: parent, childSessionID: child, agent: "explore", description: "Review" })
              .pipe(Effect.andThen(Deferred.succeed(launched, undefined))),
      )
      const execution = Context.get(context, SessionExecution.Service)
      // The service runs its Jobs in the context it was built in, as the subagent tool's does.
      holder.subagents = Context.get(
        yield* Layer.buildWithScope(
          SubagentJob.layer.pipe(
            Layer.provide(Layer.succeed(SessionExecution.Service, execution)),
            Layer.provide(Layer.succeed(Job.Service, jobs)),
          ),
          scope,
        ),
        SubagentJob.Service,
      )
      yield* execution.wake(parent)
      yield* Deferred.await(launched)
      yield* execution.awaitIdle(parent)

      const row = yield* database.db
        .select({ recovery: JobTable.recovery })
        .from(JobTable)
        .where(eq(JobTable.child_session_id, child))
        .get()
        .pipe(Effect.orDie)
      expect(row?.recovery.origin).toBe(SessionPromptOrigin.AGENT)
    }),
  )

  it.effect("gives work a script launches after an agent's input joined its period the agent's origin", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const session = sessionID("ses_script_joined")
      yield* seedSessions(database, [session])
      // A person's prompt starts the period, which starts a script.
      yield* seedUser(database, session, 50, "Run the script", SessionPromptOrigin.markClient(undefined))

      const scriptStarted = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const launched = yield* Deferred.make<SessionMessage.ID | undefined>()
      const periodDone = yield* Deferred.make<void>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, ({ sessionID }) =>
        sessionID !== session
          ? Effect.void
          : jobs
              .start({
                id: "cm_joined",
                type: "codemode",
                recovery: { kind: "codemode", sessionID: session, jobID: "cm_joined" },
                background: true,
                run: Deferred.await(go).pipe(
                  Effect.andThen(
                    jobs.start({
                      id: "sh_joined",
                      type: "shell",
                      recovery: { kind: "shell", sessionID: session, shellID: "sh_joined", command: "bun test" },
                      background: true,
                      run: Effect.never,
                    }),
                  ),
                  Effect.flatMap((info) => Deferred.succeed(launched, info.notificationID)),
                  Effect.andThen(Effect.never),
                ),
              })
              .pipe(
                Effect.andThen(Deferred.succeed(scriptStarted, undefined)),
                // The period runs on while the script works.
                Effect.andThen(Deferred.await(periodDone)),
              ),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.wake(session)
      yield* Deferred.await(scriptStarted)
      // The parent's follow-up joins the running period, then the script launches a shell.
      yield* seedUser(database, session, 100, "Also check the docs")
      yield* Deferred.succeed(go, undefined)
      const notificationID = yield* Deferred.await(launched)
      yield* Deferred.succeed(periodDone, undefined)
      yield* execution.awaitIdle(session)

      const recorded = (id: SessionMessage.ID | undefined) =>
        database.db
          .select({ recovery: JobTable.recovery })
          .from(JobTable)
          .where(eq(JobTable.notification_id, id!))
          .get()
          .pipe(
            Effect.orDie,
            Effect.map((row) => row?.recovery.origin),
          )
      // The script was the person's, but the period it now runs in answers the parent, as does the shell.
      expect(yield* recorded((yield* jobs.get("cm_joined"))?.notificationID)).toBe(SessionPromptOrigin.CLIENT)
      expect(yield* recorded(notificationID)).toBe(SessionPromptOrigin.AGENT)
      yield* jobs.cancelSession(session, { quiet: true })
    }),
  )

  it.effect("keeps a person's backgrounded script theirs after a later period answered the parent", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const session = sessionID("ses_script_outlived")
      yield* seedSessions(database, [session])
      yield* seedUser(database, session, 50, "Run the script", SessionPromptOrigin.markClient(undefined))

      const go = yield* Deferred.make<void>()
      const launched = yield* Deferred.make<SessionMessage.ID | undefined>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      let started = false
      const context = yield* buildExecution(scope, ({ sessionID }) => {
        if (sessionID !== session || started) return Effect.void
        started = true
        // The person's period starts a script that outlives it.
        return jobs
          .start({
            id: "cm_outlived",
            type: "codemode",
            recovery: { kind: "codemode", sessionID: session, jobID: "cm_outlived" },
            background: true,
            run: Deferred.await(go).pipe(
              Effect.andThen(
                jobs.start({
                  id: "sh_outlived",
                  type: "shell",
                  recovery: { kind: "shell", sessionID: session, shellID: "sh_outlived", command: "bun test" },
                  background: true,
                  run: Effect.never,
                }),
              ),
              Effect.flatMap((info) => Deferred.succeed(launched, info.notificationID)),
              Effect.andThen(Effect.never),
            ),
          })
          .pipe(Effect.asVoid)
      })
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.wake(session)
      yield* execution.awaitIdle(session)

      // A later period answers the parent; the script calls a tool after it.
      yield* Bus.reserveSequence(database.db, session, 1000)
      yield* seedUser(database, session, 1050, "Check the docs")
      yield* execution.wake(session)
      yield* execution.awaitIdle(session)

      yield* Deferred.succeed(go, undefined)
      const notificationID = yield* Deferred.await(launched)
      const row = yield* database.db
        .select({ recovery: JobTable.recovery })
        .from(JobTable)
        .where(eq(JobTable.notification_id, notificationID!))
        .get()
        .pipe(Effect.orDie)
      expect(row?.recovery.origin).toBe(SessionPromptOrigin.CLIENT)
      yield* jobs.cancelSession(session, { quiet: true })
    }),
  )

  it.effect("gives work a backgrounded script launches after its period the script's origin", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const session = sessionID("ses_script_child")
      yield* seedSessions(database, [session])
      yield* seedUser(database, session, 50, "Run the script")

      const go = yield* Deferred.make<void>()
      const launched = yield* Deferred.make<SessionMessage.ID | undefined>()
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      let started = false
      const context = yield* buildExecution(scope, ({ sessionID }) => {
        if (sessionID !== session || started) return Effect.void
        started = true
        // The agent's period starts a script that outlives it, then calls a tool once a person has written.
        return jobs
          .start({
            id: "cm_script",
            type: "codemode",
            recovery: { kind: "codemode", sessionID: session, jobID: "cm_script" },
            background: true,
            run: Deferred.await(go).pipe(
              Effect.andThen(
                jobs.start({
                  id: "sh_from_script",
                  type: "shell",
                  recovery: { kind: "shell", sessionID: session, shellID: "sh_from_script", command: "bun test" },
                  background: true,
                  run: Effect.never,
                }),
              ),
              Effect.flatMap((info) => Deferred.succeed(launched, info.notificationID)),
              Effect.andThen(Effect.never),
            ),
          })
          .pipe(Effect.asVoid)
      })
      const execution = Context.get(context, SessionExecution.Service)
      yield* execution.wake(session)
      yield* execution.awaitIdle(session)

      yield* Bus.reserveSequence(database.db, session, 1000)
      yield* seedUser(database, session, 1050, "What did it find?", SessionPromptOrigin.markClient(undefined))
      yield* execution.wake(session)
      yield* execution.awaitIdle(session)

      yield* Deferred.succeed(go, undefined)
      const notificationID = yield* Deferred.await(launched)
      const row = yield* database.db
        .select({ recovery: JobTable.recovery })
        .from(JobTable)
        .where(eq(JobTable.notification_id, notificationID!))
        .get()
        .pipe(Effect.orDie)
      expect(row?.recovery.origin).toBe(SessionPromptOrigin.AGENT)
      yield* jobs.cancelSession(session, { quiet: true })
    }),
  )
})

describe("SubagentReport outbox", () => {
  it.effect("rolls back the idle projection and claim release when the report insert fails", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const parent = sessionID("ses_rollback_parent")
      const child = sessionID("ses_rollback_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent })
      const context = yield* buildExecution(yield* Scope.Scope, () =>
        seedAssistant(database, child, 100, "Answer to report").pipe(Effect.asVoid),
      )
      const execution = Context.get(context, SessionExecution.Service)
      yield* Effect.acquireRelease(
        database.db.run(sql`CREATE TRIGGER fail_report BEFORE INSERT ON job BEGIN SELECT RAISE(ABORT, 'forced'); END`),
        () => database.db.run(sql`DROP TRIGGER fail_report`).pipe(Effect.orDie),
      )

      const exit = yield* execution.resume(child).pipe(Effect.exit)
      expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("forced")
      const row = yield* database.db.select().from(SessionTable).where(eq(SessionTable.id, child)).get()
      expect(row).toMatchObject({ time_suspended: expect.any(Number), time_idle: null, idle_outcome: null })
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
    }),
  )

  it.effect("commits the report and release before delivery, then acknowledges and wakes the parent", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const inbox = yield* SessionInbox.Service
      const parent = sessionID("ses_outbox_parent")
      const child = sessionID("ses_outbox_child")
      const grandchild = sessionID("ses_outbox_grandchild")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Outbox audit" })
      yield* seedSessions(database, [grandchild], { parent_id: child, agent: "explore", title: "Check logs" })
      yield* seedAssistant(database, child, 100, "Outbox report")
      yield* store.claim(child)

      const wakes: SessionID[] = []
      const report = SubagentReport.make({
        store,
        jobs,
        inbox,
        draining: Effect.succeed(new Set([grandchild])),
        wake: (sessionID) => Effect.sync(() => void wakes.push(sessionID)),
      })
      const job = yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Outbox audit",
        },
        background: true,
        run: Effect.never,
      })
      const generation = (yield* jobs.currentGeneration(child))?.generation
      report.started(child, { startedSeq: 0, boundGeneration: generation })
      const settlement = yield* report.prepare(child, { type: "succeeded" })

      // Simulated crash right after the terminal publish: the release and outbox row are
      // already durable, and nothing has been admitted for the parent yet.
      yield* settlement.commit()
      expect(yield* claimValue(database, child)).toBeNull()
      expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
      expect(yield* database.db.select().from(JobTable).all().pipe(Effect.orDie)).toMatchObject([
        {
          notification_id: job.notificationID,
          id: child,
          session_id: parent,
          status: "completed",
          output: "Outbox report",
          recovery: {
            outstanding: [
              {
                kind: "subagent",
                sessionID: child,
                childSessionID: grandchild,
                agent: "explore",
                description: "Check logs",
              },
            ],
          },
        },
      ])

      yield* settlement.deliver
      expect(wakes).toEqual([parent])
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { type: "synthetic", payload: { text: expect.stringContaining("Outbox report") } },
      ])
      expect(yield* jobs.pendingBackground).toEqual([])

      // A staged revert admits the notice but never wakes the parent.
      const revertChild = sessionID("ses_outbox_revert_child")
      yield* seedSessions(database, [revertChild], { parent_id: parent, agent: "explore", title: "Reverted audit" })
      yield* database.db
        .update(SessionTable)
        .set({ revert: { messageID: SessionMessage.ID.create() } })
        .where(eq(SessionTable.id, parent))
        .run()
        .pipe(Effect.orDie)
      yield* seedAssistant(database, revertChild, 100, "Reverted report")
      const revertJob = yield* jobs.start({
        id: revertChild,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: revertChild,
          agent: "explore",
          description: "Reverted audit",
        },
        background: true,
        run: Effect.never,
      })
      const revertSettlement = yield* report.prepare(revertChild, { type: "succeeded" })
      yield* revertSettlement.commit()
      yield* revertSettlement.deliver
      expect(yield* SessionInbox.list(database.db, parent)).toHaveLength(2)
      expect(wakes).toEqual([parent])
      expect(yield* jobs.pendingBackground).toEqual([])
      expect(revertJob.notificationID).toBeDefined()
    }),
  )

  it.effect("acknowledges a parent deleted before or after commit without crashing", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const store = yield* SessionStore.Service
      const jobs = yield* Job.Service
      const inbox = yield* SessionInbox.Service
      const report = SubagentReport.make({
        store,
        jobs,
        inbox,
        draining: Effect.succeed(new Set()),
        wake: () => Effect.void,
      })

      for (const afterCommit of [false, true]) {
        const parent = sessionID(`ses_deleted_parent_${afterCommit}`)
        const child = sessionID(`ses_deleted_child_${afterCommit}`)
        yield* seedSessions(database, [parent])
        yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Deleted audit" })
        yield* seedAssistant(database, child, 100, "Deletion report")
        yield* store.claim(child)
        const job = yield* jobs.start({
          id: child,
          type: "subagent",
          recovery: {
            kind: "subagent",
            parentSessionID: parent,
            childSessionID: child,
            agent: "explore",
            description: "Deleted audit",
          },
          background: true,
          run: Effect.never,
        })
        const settlement = yield* report.prepare(child, { type: "succeeded" })
        if (!afterCommit) {
          yield* database.db.delete(SessionTable).where(eq(SessionTable.id, parent)).run().pipe(Effect.orDie)
        }
        yield* settlement.commit()
        if (afterCommit) {
          yield* database.db.delete(SessionTable).where(eq(SessionTable.id, parent)).run().pipe(Effect.orDie)
        }
        yield* settlement.deliver
        expect(yield* jobs.pendingBackground).toEqual([])
        expect(yield* SessionInbox.list(database.db, parent)).toEqual([])
        expect(job.notificationID).toBeDefined()
      }
    }),
  )

  it.effect("retains a conflicted marker and keeps the settled hook alive", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const jobs = yield* Job.Service
      const inbox = yield* SessionInbox.Service
      const parent = sessionID("ses_conflict_parent")
      const child = sessionID("ses_conflict_child")
      yield* seedSessions(database, [parent])
      yield* seedSessions(database, [child], { parent_id: parent, agent: "explore", title: "Conflict audit" })

      const notificationID = SessionMessage.ID.create()
      yield* inbox.admit({
        id: notificationID,
        sessionID: parent,
        item: { type: "user", payload: { text: "User input" }, delivery: "steer" },
      })
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const context = yield* buildExecution(scope, () => Effect.void)
      const execution = Context.get(context, SessionExecution.Service)
      const job = yield* jobs.start({
        id: child,
        type: "subagent",
        recovery: {
          kind: "subagent",
          parentSessionID: parent,
          childSessionID: child,
          agent: "explore",
          description: "Conflict audit",
        },
        notificationID,
        background: true,
        run: execution.resume(child).pipe(Effect.as("")),
      })

      yield* jobs.wait({ id: job.id })
      // Settlement must not die on admission conflict, and the durable marker is retained.
      yield* execution.awaitIdle(child)
      expect(yield* jobs.pendingBackground).toMatchObject([{ notificationID, status: "completed" }])
      expect(yield* SessionInbox.list(database.db, parent)).toMatchObject([
        { type: "user", payload: { text: "User input" } },
      ])
      const marker = (yield* jobs.pendingBackground)[0]
      if (marker) yield* jobs.completeBackground(marker.notificationID)
    }),
  )
})

function sessionID(value: string): SessionID {
  return SessionSchema.ID.make(value)
}

function text(item: SessionInbox.Info | undefined) {
  if (item?.type !== "synthetic") return ""
  return item.payload.text
}

/** Builds the local execution layer against the harness services and a stubbed runner. */
function buildExecution(scope: Scope.Scope, drain: Drain) {
  return Effect.gen(function* () {
    const database = yield* Database.Service
    const bus = yield* Bus.Service
    const store = yield* SessionStore.Service
    const jobs = yield* Job.Service
    const inbox = yield* SessionInbox.Service
    const runner = Layer.succeed(
      SessionRunner.Service,
      SessionRunner.Service.of({
        drain: (input) => drain(input).pipe(Effect.as(SessionRunner.DrainResult.Complete())),
      }),
    )
    const locations = Layer.effect(
      LocationServiceMap.Service,
      makeLocationServiceMap(
        () =>
          // The settlement test only needs the Session runner from the Location graph.
          // oxlint-disable-next-line typescript-eslint/no-unsafe-type-assertion
          runner as unknown as Layer.Layer<LocationServices, FileSystem.DirectoryNotFoundError>,
      ),
    )
    return yield* Layer.buildWithScope(
      SessionExecution.layer.pipe(
        Layer.provide(Layer.succeed(Database.Service, database)),
        Layer.provide(Layer.succeed(Bus.Service, bus)),
        Layer.provide(Layer.succeed(SessionStore.Service, store)),
        Layer.provide(Layer.succeed(SessionInbox.Service, inbox)),
        Layer.provide(Layer.succeed(Job.Service, jobs)),
        Layer.provide(
          AppNodeBuilder.build(Instance.node, [LocationServiceMap.node.replace(locations)]).pipe(Layer.fresh),
        ),
      ),
      scope,
    )
  })
}

type SeedValues = Partial<
  Pick<
    typeof SessionTable.$inferInsert,
    "time_suspended" | "resume_attempts" | "parent_id" | "title" | "revert" | "metadata"
  >
> & { readonly agent?: string }

function seedSessions(
  database: Database.Service["Service"],
  sessionIDs: ReadonlyArray<SessionID>,
  values: SeedValues = {},
) {
  return Effect.gen(function* () {
    const { agent, ...rest } = values
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values(
        sessionIDs.map((id) => ({
          id,
          project_id: Project.ID.global,
          slug: id,
          directory: "/project",
          title: id,
          version: "test",
          ...rest,
          ...(agent ? { agent: Agent.ID.make(agent) } : {}),
        })),
      )
      .run()
      .pipe(Effect.orDie)
  })
}

const encodeMessage = Schema.encodeSync(SessionMessage.Info)

function seedAssistant(database: Database.Service["Service"], sessionID: SessionID, seq: number, text: string) {
  const id = SessionMessage.ID.make(`msg_seed_${sessionID}_${seq}`)
  const {
    id: _,
    type,
    ...data
  } = encodeMessage(
    SessionMessage.Assistant.make({
      id,
      type: "assistant",
      agent: Agent.ID.make("build"),
      model: { id: Model.ID.make("model"), providerID: Provider.ID.make("provider") },
      content: [SessionMessage.AssistantText.make({ type: "text", text })],
      time: { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) },
    }),
  )
  return database.db
    .insert(SessionMessageTable)
    .values({ id, session_id: sessionID, type, seq, time_created: 0, data })
    .run()
    .pipe(Effect.orDie)
}

function seedUser(
  database: Database.Service["Service"],
  sessionID: SessionID,
  seq: number,
  text: string,
  metadata?: Record<string, unknown>,
) {
  const id = SessionMessage.ID.make(`msg_seed_${sessionID}_${seq}`)
  const {
    id: _,
    type,
    ...data
  } = encodeMessage(
    SessionMessage.User.make({ id, type: "user", text, metadata, time: { created: DateTime.makeUnsafe(0) } }),
  )
  return database.db
    .insert(SessionMessageTable)
    .values({ id, session_id: sessionID, type, seq, time_created: 0, data })
    .run()
    .pipe(Effect.orDie)
}

/** A synthetic message, such as a background notice, with the origin it carries (`SessionPromptOrigin.KEY`). */
function seedSynthetic(
  database: Database.Service["Service"],
  sessionID: SessionID,
  seq: number,
  text: string,
  origin?: SessionPromptOrigin.Origin,
) {
  const id = SessionMessage.ID.make(`msg_seed_${sessionID}_${seq}`)
  const {
    id: _,
    type,
    ...data
  } = encodeMessage(
    SessionMessage.Synthetic.make({
      id,
      type: "synthetic",
      text,
      metadata: { source: "shell", ...(origin ? { [SessionPromptOrigin.KEY]: origin } : {}) },
      time: { created: DateTime.makeUnsafe(0) },
    }),
  )
  return database.db
    .insert(SessionMessageTable)
    .values({ id, session_id: sessionID, type, seq, time_created: 0, data })
    .run()
    .pipe(Effect.orDie)
}

function claimValue(database: Database.Service["Service"], sessionID: SessionID) {
  return database.db
    .select({ claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.claimed),
    )
}

function claims(database: Database.Service["Service"]) {
  return database.db
    .select({ id: SessionTable.id, claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.id, row.claimed !== null]))),
    )
}
