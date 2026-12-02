import { z } from "zod";

const diagnosisStateValueSchema = z.enum([
  "pending",
  "llm_assessed",
  "verification_pending",
  "verified",
  "completed",
  "failed",
]);
/**
 * Value Object: DiagnosisState
 * Represents the processing state of a diagnosis record
 */
export type DiagnosisStateValue =
  z.infer<typeof diagnosisStateValueSchema>;

const STATE_TRANSITIONS: Record<DiagnosisStateValue, DiagnosisStateValue[]> = {
  pending: ["llm_assessed", "failed"],
  llm_assessed: ["verification_pending", "verified", "failed"],
  verification_pending: ["verified", "failed"],
  verified: ["completed", "failed"],
  completed: [],
  failed: [],
};

export class DiagnosisState {
  private readonly _value: DiagnosisStateValue;

  private constructor(value: DiagnosisStateValue) {
    this._value = value;
  }

  static create(state: string): DiagnosisState {
    const normalized = state.toLowerCase().trim();
    const result = diagnosisStateValueSchema.safeParse(normalized);
    if (!result.success) {
      throw new Error(
        `Invalid diagnosis state: ${state}. Valid states are: ${diagnosisStateValueSchema.options.join(", ")}`,
      );
    }
    return new DiagnosisState(result.data);
  }

  static pending(): DiagnosisState {
    return new DiagnosisState("pending");
  }

  static llmAssessed(): DiagnosisState {
    return new DiagnosisState("llm_assessed");
  }

  static verificationPending(): DiagnosisState {
    return new DiagnosisState("verification_pending");
  }

  static verified(): DiagnosisState {
    return new DiagnosisState("verified");
  }

  static completed(): DiagnosisState {
    return new DiagnosisState("completed");
  }

  static failed(): DiagnosisState {
    return new DiagnosisState("failed");
  }

  value(): DiagnosisStateValue {
    return this._value;
  }

  toString(): string {
    return this._value;
  }

  canTransitionTo(target: DiagnosisState): boolean {
    const allowedTransitions = STATE_TRANSITIONS[this._value];
    return allowedTransitions.includes(target._value);
  }

  isPending(): boolean {
    return this._value === "pending";
  }

  isLlmAssessed(): boolean {
    return this._value === "llm_assessed";
  }

  isVerified(): boolean {
    return this._value === "verified";
  }

  isTerminal(): boolean {
    return this._value === "completed" || this._value === "failed";
  }

  equals(other: DiagnosisState): boolean {
    return this._value === other._value;
  }
}
