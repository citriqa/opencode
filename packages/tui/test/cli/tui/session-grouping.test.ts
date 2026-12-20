import { expect, test } from "bun:test"
import {
  append,
  groupRefs,
  partitionPending,
  removePart,
  type SessionRow,
} from "../../../src/routes/session/grouping/session"

test("a pending tool does not hide a later tool reusing its call ID in another message", () => {
  const rows: SessionRow[] = []
  const blocked = { messageID: "assistant-a", partID: "call-reused" }
  const later = { messageID: "assistant-b", partID: "call-reused" }
  append(rows, blocked, { type: "tool", name: "read" }, rows.length, "medium")
  partitionPending(rows, new Set([blocked.partID]))
  append(rows, later, { type: "tool", name: "read" }, rows.length, "medium")

  const group = rows[0]
  if (group.type !== "group" || group.kind !== "exploration") throw new Error("Expected exploration group")
  expect(groupRefs(group)).toEqual([later])
  expect(group.pending).toEqual([blocked])
  expect(groupRefs(group, true)).toEqual([later, blocked])

  partitionPending(rows, new Set())
  expect(groupRefs(group)).toEqual([later, blocked])
  expect(group.pending).toEqual([])
})

test("removing a part keeps the rest of its group and drops a group it leaves empty", () => {
  const rows: SessionRow[] = []
  const ref = (partID: string) => ({ messageID: "assistant", partID })
  append(rows, ref("call-read"), { type: "tool", name: "read" }, rows.length, "compact")
  append(rows, ref("reasoning:0"), { type: "reasoning" }, rows.length, "compact")
  append(rows, ref("reasoning:1"), { type: "reasoning" }, rows.length, "compact")
  const activity = rows[0]
  if (activity?.type !== "group" || activity.kind !== "activity") throw new Error("Expected activity group")
  // Instruction loads are message leaves of the same activity group, which part offsets must count.
  activity.children = [
    { type: "entry", entry: { type: "message", messageID: "synthetic" }, size: 1 },
    ...activity.children,
  ]
  activity.size += 1

  expect(removePart(rows, ref("reasoning:1"))).toBe(true)
  expect(groupRefs(activity, true)).toEqual([ref("call-read"), ref("reasoning:0")])
  expect(activity.size).toBe(3)
  expect(removePart(rows, ref("reasoning:1"))).toBe(false)

  const alone: SessionRow[] = []
  append(alone, ref("reasoning:0"), { type: "reasoning" }, 0, "medium")
  expect(removePart(alone, ref("reasoning:0"))).toBe(true)
  expect(alone).toEqual([])
})
