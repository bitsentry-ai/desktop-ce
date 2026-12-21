import { createReadStream } from 'node:fs'

const NEWLINE = 0x0a
const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024

class PartialLine {
  private parts: Buffer[] = []
  private bytes = 0
  private oversized = false

  constructor(private readonly maxBytes: number) {}

  append(part: Buffer): void {
    if (this.oversized) return
    this.bytes += part.length
    if (this.bytes > this.maxBytes) {
      this.oversized = true
      this.parts = []
      return
    }
    this.parts.push(part)
  }

  finish(tail: Buffer): Buffer | null {
    let line: Buffer | null = null
    if (!this.oversized && this.bytes + tail.length <= this.maxBytes) {
      line = this.parts.length === 0 ? tail : Buffer.concat([...this.parts, tail])
    }
    this.parts = []
    this.bytes = 0
    this.oversized = false
    return line
  }
}

function containsAny(line: Buffer, markers: readonly Buffer[]): boolean {
  return markers.length === 0 || markers.some((marker) => line.includes(marker))
}

/**
 * Streams the complete lines of a file that contain at least one marker (all
 * lines when there are none). A final line without a newline is still being
 * written by the CLI, so it is left for the next scan. Lines are filtered as
 * bytes, so large lines without a marker are never decoded. A line longer than
 * `maxLineBytes` is not kept in memory: it yields `null` so the caller can
 * count it as unreadable.
 */
export async function* readCompleteLines(
  filePath: string,
  markers: readonly string[] = [],
  maxLineBytes = DEFAULT_MAX_LINE_BYTES,
): AsyncGenerator<string | null> {
  const markerBytes = markers.map((marker) => Buffer.from(marker, 'utf8'))
  const partial = new PartialLine(maxLineBytes)
  for await (const chunk of createReadStream(filePath)) {
    if (!Buffer.isBuffer(chunk)) continue
    let lineStart = 0
    for (let newline = chunk.indexOf(NEWLINE); newline !== -1; newline = chunk.indexOf(NEWLINE, lineStart)) {
      const line = partial.finish(chunk.subarray(lineStart, newline))
      lineStart = newline + 1
      if (line === null) yield null
      else if (containsAny(line, markerBytes)) yield line.toString('utf8')
    }
    if (lineStart < chunk.length) partial.append(chunk.subarray(lineStart))
  }
}
