export type { JsonInputObject, JsonObject, JsonValue } from "@bitsentry-ce/core/shared/json";

declare global {
  interface ObjectConstructor {
    hasOwn(object: object, property: PropertyKey): boolean;
  }
}
