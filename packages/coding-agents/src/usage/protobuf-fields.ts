type ProtobufValue = number | bigint | Uint8Array

/** The fields of one protobuf message: varints as numbers (bigint past 2^53), length-delimited fields as bytes. */
export type ProtobufFields = Map<number, ProtobufValue[]>

const MAX_VARINT_SHIFT = 70n
const LAST_VARINT_SHIFT = 63n

class ProtobufReader {
  private offset = 0

  constructor(private readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.offset >= this.bytes.length
  }

  varint(): number | bigint {
    const first = this.bytes.at(this.offset)
    this.offset += 1
    if (first === undefined) throw new Error('The protobuf message ends inside a number.')
    if (first < 128) return first
    let value = BigInt(first & 127)
    for (let shift = 7n; shift < MAX_VARINT_SHIFT; shift += 7n) {
      const byte = this.bytes.at(this.offset)
      this.offset += 1
      if (byte === undefined || (shift === LAST_VARINT_SHIFT && byte > 1)) {
        throw new Error('The protobuf message has a number that is too long.')
      }
      value |= BigInt(byte & 127) << shift
      if (byte < 128) return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value)
    }
    throw new Error('The protobuf message has a number that is too long.')
  }

  smallVarint(what: string): number {
    const value = this.varint()
    if (typeof value !== 'number') throw new Error(`The protobuf message has an invalid ${what}.`)
    return value
  }

  take(length: number, keep: boolean): Uint8Array | undefined {
    if (length > this.bytes.length - this.offset) throw new Error('The protobuf message ends inside a field.')
    const start = this.offset
    this.offset += length
    return keep ? this.bytes.subarray(start, this.offset) : undefined
  }
}

const FIXED_64_BYTES = 8
const FIXED_32_BYTES = 4

/**
 * Decodes the top-level fields of a protobuf message without its schema.
 * Fixed-width fields are skipped. With `wanted`, other fields are skipped
 * too. Throws on a truncated message, a zero field number or a group.
 */
export function decodeProtobufFields(bytes: Uint8Array, wanted?: ReadonlySet<number>): ProtobufFields {
  const reader = new ProtobufReader(bytes)
  const fields: ProtobufFields = new Map()
  while (!reader.done) {
    const tag = reader.smallVarint('field tag')
    const fieldNumber = Math.floor(tag / 8)
    const wireType = tag % 8
    if (fieldNumber === 0) throw new Error('The protobuf message has a field numbered zero.')
    const keep = wanted === undefined || wanted.has(fieldNumber)
    let value: ProtobufValue | undefined
    if (wireType === 0) value = reader.varint()
    else if (wireType === 1) reader.take(FIXED_64_BYTES, false)
    else if (wireType === 5) reader.take(FIXED_32_BYTES, false)
    else if (wireType === 2) value = reader.take(reader.smallVarint('field length'), keep)
    else throw new Error('The protobuf message uses a wire type this reader does not support.')
    if (value === undefined || !keep) continue
    const values = fields.get(fieldNumber)
    if (values === undefined) fields.set(fieldNumber, [value])
    else values.push(value)
  }
  return fields
}

/** The first value of a field when it is a number that fits, otherwise 0. */
export function protobufNumber(fields: ProtobufFields, fieldNumber: number): number {
  const value = fields.get(fieldNumber)?.[0]
  return typeof value === 'number' ? value : 0
}

/** The first value of a field when it is bytes. */
export function protobufBytes(fields: ProtobufFields, fieldNumber: number): Uint8Array | undefined {
  const value = fields.get(fieldNumber)?.[0]
  return value instanceof Uint8Array ? value : undefined
}

/** Every bytes value of a repeated field. Throws when one is not bytes. */
export function protobufRepeatedBytes(fields: ProtobufFields, fieldNumber: number): Uint8Array[] {
  return (fields.get(fieldNumber) ?? []).map((value) => {
    if (!(value instanceof Uint8Array)) throw new Error('A protobuf field holds a number where a message was expected.')
    return value
  })
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

/** The first value of a field as trimmed UTF-8 text, or '' when it is missing. Throws on invalid UTF-8. */
export function protobufText(fields: ProtobufFields, fieldNumber: number): string {
  const bytes = protobufBytes(fields, fieldNumber)
  return bytes === undefined ? '' : utf8.decode(bytes).trim()
}

/** The message in a field, decoded; empty when the field is missing. */
export function protobufMessage(fields: ProtobufFields, fieldNumber: number, wanted?: ReadonlySet<number>): ProtobufFields {
  const bytes = protobufBytes(fields, fieldNumber)
  return bytes === undefined ? new Map() : decodeProtobufFields(bytes, wanted)
}

/** A `google.protobuf.Timestamp` in epoch milliseconds, or null when it has no seconds. */
export function protobufTimestampMs(fields: ProtobufFields): number | null {
  const seconds = protobufNumber(fields, 1)
  return seconds > 0 ? seconds * 1000 + Math.floor(protobufNumber(fields, 2) / 1_000_000) : null
}
