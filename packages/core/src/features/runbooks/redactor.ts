import { z } from "zod";

const plainObjectPrototype: unknown = Reflect.getPrototypeOf({});

export const secureValueNamespaceSchema = z.enum([
  "params",
  "globals",
  "custom",
]);
export type SecureValueNamespace = z.infer<typeof secureValueNamespaceSchema>;

export interface SecureValueDescriptor {
  key: string;
  value?: string;
  namespace?: SecureValueNamespace;
  redaction?: string;
  derivedValues?: string[];
}

// A shorter piece of a secret also ends ordinary output by chance.
const MIN_CUT_SECRET_LENGTH = 6;

interface SecureReplacement {
  value: string;
  redaction: string;
}

export function getSecureRedactionMarker(descriptor: Pick<SecureValueDescriptor, "key" | "namespace" | "redaction">): string {
  if (descriptor.redaction !== undefined && descriptor.redaction.length > 0) {
    return descriptor.redaction;
  }

  if (descriptor.namespace === "globals") {
    return `[secure-global:${descriptor.key}]`;
  }

  return `[secure:${descriptor.key}]`;
}

export class SecureRedactor {
  private readonly replacements: SecureReplacement[];

  constructor(descriptors: SecureValueDescriptor[]) {
    this.replacements = descriptors
      .flatMap((descriptor) => {
        const redaction = getSecureRedactionMarker(descriptor);
        const values = [descriptor.value, ...(descriptor.derivedValues ?? [])];

        return values
          .filter((value): value is string => typeof value === "string")
          .filter((value) => value.length > 0)
          .map((value) => ({ value, redaction }));
      })
      .sort((left, right) => right.value.length - left.value.length);
  }

  get maxSecretLength(): number {
    return this.replacements[0]?.value.length ?? 0;
  }

  redactString(value: string): string {
    return this.replacements.reduce(
      (current, replacement) =>
        current.replaceAll(replacement.value, () => replacement.redaction),
      value,
    );
  }

  /** Redacts complete output, also when its program stopped in the middle of a secret. */
  redactOutput(value: string): string {
    const redacted = this.redactString(value);
    const cut = this.findCutSecret(redacted);
    return redacted.length - cut < MIN_CUT_SECRET_LENGTH ? redacted : `${redacted.slice(0, cut)}[secure]`;
  }

  /** Redacts output that arrives in pieces. Text that can be the start of a secret waits for the next piece. */
  createStream(): (chunk: string) => string {
    let waiting = "";
    return (chunk) => {
      const text = waiting + chunk;
      let cut = this.findCutSecret(text);
      for (const { value } of this.replacements) {
        const start = text.indexOf(value, Math.max(0, cut - value.length + 1));
        if (start !== -1 && start < cut) cut = start;
      }
      waiting = text.slice(cut);
      return this.redactString(text.slice(0, cut));
    };
  }

  /** Where the text ends with the start of a secret, or the text length when it does not. */
  private findCutSecret(text: string): number {
    let cut = text.length;
    for (const { value } of this.replacements) {
      let start = text.indexOf(value[0], Math.max(0, text.length - value.length + 1));
      while (start !== -1 && !value.startsWith(text.slice(start))) start = text.indexOf(value[0], start + 1);
      if (start !== -1) cut = Math.min(cut, start);
    }
    return cut;
  }

  redact<T>(value: T): T {
    return this.redactValue(value, new WeakMap(), false);
  }

  /** Also hides numbers that hold a secret. Not for whole records: a short secret can equal a step order or an exit code. */
  redactWithNumbers<T>(value: T): T {
    return this.redactValue(value, new WeakMap(), true);
  }

  private redactNumber(value: number): number | string {
    const secret = this.replacements.find((replacement) =>
      String(value).includes(replacement.value) || Math.abs(Number(replacement.value)) === Math.abs(value));
    return secret?.redaction ?? value;
  }

  private redactValue<T>(value: T, seen: WeakMap<object, unknown>, numbers: boolean): T {
    if (typeof value === "string") {
      return this.redactString(value) as T;
    }

    if (numbers && typeof value === "number") {
      return this.redactNumber(value) as T;
    }

    if (Array.isArray(value)) {
      if (seen.has(value)) {
        return seen.get(value) as T;
      }

      const redacted: unknown[] = [];
      seen.set(value, redacted);
      for (const item of value) {
        redacted.push(this.redactValue(item, seen, numbers));
      }
      return redacted as T;
    }

    if (value === null || typeof value !== "object") {
      return value;
    }
    const prototype: unknown = Reflect.getPrototypeOf(value);
    if (prototype !== null && prototype !== plainObjectPrototype) {
      return value;
    }

    if (seen.has(value)) {
      return seen.get(value) as T;
    }

    const redacted = {} as T;
    seen.set(value, redacted);

    for (const [key, item] of Object.entries(value)) {
      Object.defineProperty(redacted, key, {
        configurable: true,
        enumerable: true,
        writable: true,
        value: this.redactValue(item, seen, numbers),
      });
    }

    return redacted;
  }
}
