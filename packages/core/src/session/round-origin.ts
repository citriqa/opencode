export * as SessionRoundOrigin from "./round-origin.js"

import { and, desc, eq, gt, inArray, lte, or, sql } from "drizzle-orm"
import { Context, Effect } from "effect"
import type { Database } from "../database/database.js"
import { SessionPromptOrigin } from "./prompt-origin.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]

const value = sql<unknown>`json_extract(${SessionMessageTable.data}, ${`$.metadata.${SessionPromptOrigin.KEY}`})`
const input = inArray(SessionMessageTable.type, ["user", "synthetic"])
// Rows whose origin is known: every user message, and the synthetic messages that carry one (`ofInput`).
const determinate = or(
  eq(SessionMessageTable.type, "user"),
  and(eq(SessionMessageTable.type, "synthetic"), inArray(value, [...SessionPromptOrigin.Origin.literals])),
)

/**
 * The origin of the newest input of the Session whose origin is known, up to `throughSeq`: the round a step taken
 * now (or one that ran at `throughSeq`) belongs to. A Session with none counts as started by an agent, as every
 * Session a client creates begins with its prompt.
 */
export const latest = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  throughSeq?: number,
) {
  const row = yield* db
    .select({ type: SessionMessageTable.type, value })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, sessionID),
        determinate,
        throughSeq === undefined ? undefined : lte(SessionMessageTable.seq, throughSeq),
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (!row || (row.type !== "user" && row.type !== "synthetic")) return SessionPromptOrigin.AGENT
  return SessionPromptOrigin.ofInput(row.type, row.value) ?? SessionPromptOrigin.AGENT
})

/**
 * The origin of a busy period that started at `startedSeq`, from the inputs it took in: an agent's if any of them is,
 * so a period that answers an agent among others still reports to it; a client's if the inputs of known origin are
 * all a client's. A period without such inputs (a restart continuing a turn, a wake by a notice of unknown cause)
 * continues the round before it. Without `startedSeq` it is the latest round's.
 */
export const ofPeriod = Effect.fnUntraced(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  startedSeq: number | undefined,
) {
  if (startedSeq === undefined) return yield* latest(db, sessionID)
  const origins = yield* inputsOf(db, sessionID, startedSeq)
  if (origins.includes(SessionPromptOrigin.AGENT)) return SessionPromptOrigin.AGENT
  if (origins.length > 0) return SessionPromptOrigin.CLIENT
  return yield* latest(db, sessionID, startedSeq)
})

/** The known origins of the inputs a period that started at `startedSeq` took in so far. */
const inputsOf = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID, startedSeq: number) {
  const rows = yield* db
    .select({ type: SessionMessageTable.type, value })
    .from(SessionMessageTable)
    .where(and(eq(SessionMessageTable.session_id, sessionID), input, gt(SessionMessageTable.seq, startedSeq)))
    .all()
    .pipe(Effect.orDie)
  return rows.flatMap((row) => {
    if (row.type !== "user" && row.type !== "synthetic") return []
    const origin = SessionPromptOrigin.ofInput(row.type, row.value)
    return origin ? [origin] : []
  })
})

/**
 * The busy period the current fiber was started in, provided by the Session's drain (`SessionExecution`), which
 * starts once the period's started event committed. A fiber forked from the drain keeps it after the period ends, so
 * `running` reads where the Session's running period started now: the period is the current fiber's only while the
 * two agree.
 */
export const CurrentPeriod = Context.Reference<
  | {
      readonly sessionID: SessionSchema.ID
      readonly startedSeq: number | undefined
      readonly running: () => number | undefined
    }
  | undefined
>("@opencode/SessionRoundOrigin/CurrentPeriod", { defaultValue: () => undefined })

/** Where work comes from: the origin of its round, and the period it was launched in, if launched in a drain. */
export type Launch = { readonly origin: SessionPromptOrigin.Origin; readonly startedSeq?: number }

/**
 * The launch of the Job whose work the current fiber runs (`Job.start` provides it to the work), with the Session
 * that owns it. Work a Job launches in turn, such as the tool calls of a Code Mode script, belongs to that Job's
 * round, even once the Job outlives the period that started it.
 */
export const Launching = Context.Reference<(Launch & { readonly owner: SessionSchema.ID }) | undefined>(
  "@opencode/SessionRoundOrigin/Launching",
  { defaultValue: () => undefined },
)

/**
 * Where work the Session `owner` launches now comes from:
 * - inside one of the owner's Jobs, the Job's origin; while the period that launched the Job still runs, an agent's
 *   input it took in since makes it the agent's, as settlement would;
 * - else, in a period of the owner that still runs, the period's, judged by the rule settlement judges it with
 *   (`ofPeriod`), so that a period answering an agent launches the agent's work even after a client steered into it;
 * - else (a restart starting recorded work again, a fiber that outlived its period) the latest round's.
 */
export const launch = Effect.fnUntraced(function* (
  db: DatabaseService,
  owner: SessionSchema.ID,
): Effect.fn.Return<Launch> {
  const launching = yield* Launching
  const period = yield* CurrentPeriod
  // Only the period still running: inputs after an ended period's start include later periods'.
  const startedSeq =
    period?.sessionID === owner && period.startedSeq !== undefined && period.running() === period.startedSeq
      ? period.startedSeq
      : undefined
  if (launching?.owner === owner) {
    if (
      launching.origin === SessionPromptOrigin.CLIENT &&
      startedSeq !== undefined &&
      launching.startedSeq === startedSeq &&
      (yield* inputsOf(db, owner, startedSeq)).includes(SessionPromptOrigin.AGENT)
    )
      return { origin: SessionPromptOrigin.AGENT, startedSeq }
    return launching.startedSeq === undefined
      ? { origin: launching.origin }
      : { origin: launching.origin, startedSeq: launching.startedSeq }
  }
  if (startedSeq !== undefined) return { origin: yield* ofPeriod(db, owner, startedSeq), startedSeq }
  return { origin: yield* latest(db, owner) }
})

/**
 * Keeps what `launch` reads from the caller across `Effect.setContext`, which a service uses to run work in the
 * context it was built in: without it, work launched there would lose the round it belongs to.
 */
export const preserveAcross = Effect.fnUntraced(function* <A, E, R, R2>(
  replace: (self: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R2>,
  self: Effect.Effect<A, E, R>,
) {
  const launching = yield* Launching
  const period = yield* CurrentPeriod
  return yield* self.pipe(
    Effect.provideService(Launching, launching),
    Effect.provideService(CurrentPeriod, period),
    replace,
  )
})
