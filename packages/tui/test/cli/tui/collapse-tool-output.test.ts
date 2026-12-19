import { expect, test } from "bun:test"
import { collapseShellOutput, collapseToolOutput } from "../../../src/util/collapse-tool-output"

const lines = (name: string, count: number, first = 1) =>
  Array.from({ length: count }, (_, index) => `${name} ${first + index}`).join("\n")

const row = { gapLines: 0, fillCommand: true }

test("cuts a longer command to two lines by default", () => {
  const collapsed = collapseShellOutput(lines("command", 3), "", 10, 1_000)

  expect(collapsed.overflow).toBe(true)
  expect(collapsed.input).toBe("command 1\ncommand 2…")
  expect(collapsed.commandLines).toBe(2)
})

test("leaves a line between command and output by default", () => {
  const collapsed = collapseShellOutput(lines("command", 1), lines("output", 9), 10, 1_000)

  expect(collapsed.output).toBe(`(2 earlier lines)\n${lines("output", 7, 3)}`)
})

test("gives the command the lines the output leaves", () => {
  const collapsed = collapseShellOutput(lines("command", 5), lines("output", 6), 10, 1_000, row)

  expect(collapsed.input).toBe(`${lines("command", 4)}…`)
  expect(collapsed.output).toBe(lines("output", 6))
})

test("shows the whole command when it fits with the output", () => {
  const command = lines("command", 4)
  const output = lines("output", 6)
  const collapsed = collapseShellOutput(command, output, 10, 1_000, row)

  expect(collapsed.overflow).toBe(false)
  expect(collapsed.input).toBe(command)
  expect(collapsed.output).toBe(output)
})

test("gives the output the lines a one-line command leaves", () => {
  const collapsed = collapseShellOutput(lines("command", 1), lines("output", 15), 10, 1_000, row)

  expect(collapsed.input).toBe("command 1")
  expect(collapsed.output).toBe(`(7 earlier lines)\n${lines("output", 8, 8)}`)
})

test("cuts the command to two lines when the output fills the lines", () => {
  const collapsed = collapseShellOutput(lines("command", 3), lines("output", 20), 10, 1_000, row)

  expect(collapsed.input).toBe("command 1\ncommand 2…")
  expect(collapsed.output).toBe(`(13 earlier lines)\n${lines("output", 7, 14)}`)
  expect(collapsed.commandLines).toBe(2)
})

test("gives a command without output every line", () => {
  const collapsed = collapseShellOutput(lines("command", 12), "", 10, 1_000, row)

  expect(collapsed.input).toBe(`${lines("command", 10)}…`)
})

test("counts wrapped output lines against the command", () => {
  // 1,000 characters in 10 lines wrap at 100 characters: the output line takes 2 lines, which leaves the command 8.
  const collapsed = collapseShellOutput(lines("command", 9), "x".repeat(150), 10, 1_000, row)

  expect(collapsed.input).toBe(`${lines("command", 8)}…`)
})

test("limits command input and output to the same line budget", () => {
  const command = Array.from({ length: 8 }, (_, index) => `command ${index + 1}`).join("\n")
  const output = Array.from({ length: 4 }, (_, index) => `output ${index + 1}`).join("\n")
  const collapsed = collapseToolOutput(`$ ${command}\n\n${output}`, 10, 1_000)

  expect(collapsed.overflow).toBe(true)
  expect(collapsed.output.split("\n")).toHaveLength(10)
  expect(collapsed.output).toContain("$ command 1")
  expect(collapsed.output).toContain("command 8\n\noutput 1…")
  expect(collapsed.output).not.toContain("output 2")
})
