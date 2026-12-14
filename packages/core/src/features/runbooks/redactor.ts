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
        current.split(replacement.value).join(replacement.redaction),
      value,
    );
  }

  redact<T>(value: T): T {
    return this.redactValue(value, new WeakMap());
  }

  private redactValue<T>(value: T, seen: WeakMap<object, unknown>): T {
    if (typeof value === "string") {
      return this.redactString(value) as T;
    }

    if (Array.isArray(value)) {
      if (seen.has(value)) {
        return seen.get(value) as T;
      }

      const redacted: unknown[] = [];
      seen.set(value, redacted);
      for (const item of value) {
        redacted.push(this.redactValue(item, seen));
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
        value: this.redactValue(item, seen),
      });
    }

    return redacted;
  }
}

export function createSecureRedactor(descriptors: SecureValueDescriptor[]): SecureRedactor {
  return new SecureRedactor(descriptors);
}
