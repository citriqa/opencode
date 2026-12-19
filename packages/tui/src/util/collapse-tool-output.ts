import { Locale } from "./locale"
import { stringWidth } from "./string-width"

export function collapseToolOutput(output: string, maxLines: number, maxChars: number) {
  const lines = output.split("\n")
  if (lines.length <= maxLines && Array.from(output).length <= maxChars) {
    return { output, overflow: false }
  }

  const visible = lines.slice(0, maxLines)
  if (lines.length > maxLines && visible.length > 0) visible[visible.length - 1] += "…"
  const preview = visible.join("\n")
  if (Array.from(preview).length > maxChars) {
    return {
      output:
        Array.from(preview)
          .slice(0, Math.max(0, maxChars - 1))
          .join("") + "…",
      overflow: true,
    }
  }

  return { output: preview, overflow: true }
}

export type ShellLayout = {
  // Blank lines between the command and the output.
  readonly gapLines: number
  // Whether the command gets every line the output leaves, instead of a two-line preview.
  readonly fillCommand: boolean
  // Whether a cut command is followed by a line that counts its hidden lines, which takes one of the command's.
  readonly hiddenCommandLine: boolean
}

const SHELL_COMMAND_PREVIEW_LINES = 2

// A longer command is cut to two lines; with `fillCommand` only to the lines the output leaves, if that is more.
// The output gets the lines the command does not use. `commandLines` is the most lines the command was given,
// `hiddenCommandLines` how many of its lines a cut hid when the layout counts them, otherwise 0.
export function collapseShellOutput(
  input: string,
  output: string,
  maxLines: number,
  maxChars: number,
  layout: ShellLayout = { gapLines: 1, fillCommand: false, hiddenCommandLine: false },
) {
  const lineChars = Math.max(1, Math.floor(maxChars / Math.max(1, maxLines)))
  const outputLines = output
    ? output.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(Array.from(line).length / lineChars)), 0)
    : 0
  const left = maxLines - outputLines - (output ? layout.gapLines : 0)
  const available = Math.min(
    maxLines,
    layout.fillCommand ? Math.max(SHELL_COMMAND_PREVIEW_LINES, left) : SHELL_COMMAND_PREVIEW_LINES,
  )
  if (!input) {
    const collapsed = collapseToolOutput(output, maxLines, maxChars)
    return {
      input,
      output: collapsed.overflow ? collapseTail(output, maxLines, maxChars) : output,
      overflow: collapsed.overflow,
      commandLines: available,
      hiddenCommandLines: 0,
    }
  }

  const whole = collapseShellCommand(input, available, lineChars)
  // The hidden-lines line takes one of the command's lines, but never cuts it below the two-line preview.
  const commandLines =
    whole.overflow && layout.hiddenCommandLine ? Math.max(SHELL_COMMAND_PREVIEW_LINES, available - 1) : available
  const command = commandLines === available ? whole : collapseShellCommand(input, commandLines, lineChars)
  const hiddenCommandLines =
    command.overflow && layout.hiddenCommandLine
      ? collapseShellCommand(input, Number.POSITIVE_INFINITY, lineChars).lines - command.lines
      : 0
  const shownLines = command.lines + (hiddenCommandLines > 0 ? 1 : 0)
  if (!output) return { input: command.output, output, overflow: command.overflow, commandLines, hiddenCommandLines }

  const lines = Math.max(1, maxLines - shownLines - layout.gapLines)
  const chars = Math.max(1, maxChars - Array.from(command.output).length - layout.gapLines - 1)
  const collapsed = collapseToolOutput(output, lines, chars)
  return {
    input: command.output,
    output: collapsed.overflow ? collapseTail(output, lines, chars) : output,
    overflow: command.overflow || collapsed.overflow,
    commandLines,
    hiddenCommandLines,
  }
}

function collapseShellCommand(input: string, maxLines: number, lineWidth: number) {
  const visible: string[] = []
  let lines = 1
  let width = 0
  const overflow = Locale.graphemes(input).some((segment) => {
    if (segment === "\n") {
      if (lines >= maxLines) return true
      visible.push(segment)
      lines++
      width = 0
      return false
    }

    const next = stringWidth(segment)
    if (width + next > lineWidth) {
      if (lines >= maxLines) return true
      lines++
      width = 0
    }
    visible.push(segment)
    width += next
    return false
  })
  if (!overflow) return { output: input, overflow, lines }

  if (width >= lineWidth) {
    const removed = visible.pop()
    if (removed !== undefined && removed !== "\n") width -= stringWidth(removed)
  }
  return { output: visible.join("") + "…", overflow, lines }
}

function collapseTail(output: string, maxLines: number, maxChars: number) {
  const lines = output.split("\n")
  if (lines.length <= maxLines && Array.from(output).length <= maxChars) return output

  const count = Math.max(1, lines.length - Math.max(0, maxLines - 1))
  const label = `(${count} earlier ${count === 1 ? "line" : "lines"})`
  if (maxLines <= 1) return label

  const preview = Array.from(lines.slice(-(maxLines - 1)).join("\n"))
  const available = maxChars - Array.from(label).length - 1
  if (available <= 0) return label
  return `${label}\n${preview.slice(-available).join("")}`
}
