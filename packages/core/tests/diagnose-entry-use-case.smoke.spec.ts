import { DiagnoseEntryUseCaseImpl } from "../src/features/diagnosis-workflow/application/use-cases/DiagnoseEntryUseCaseImpl";
import { VerifyDiagnosisUseCaseImpl } from "../src/features/diagnosis-workflow/application/use-cases/VerifyDiagnosisUseCaseImpl";
import type {
  DiagnosisRepository,
  LLMService,
  EvidenceVerificationService,
  TelemetryEntryData,
  TelemetryQueryService,
} from "../src/features/diagnosis-workflow/application/ports/outbound";
import { DiagnosisRecord } from "../src/features/diagnosis-workflow/domain/entities/DiagnosisRecord";
import { DiagnosisState } from "../src/features/diagnosis-workflow/domain/value-objects/DiagnosisState";
import { expect, it } from "vitest";

it("runs the diagnosis and verification smoke workflow", async () => {
  const diagnosisRecord = DiagnosisRecord.create(11);

  const diagnosisRepository: DiagnosisRepository = {
    findByEntryId: () => Promise.resolve(diagnosisRecord),
    ensureForEntry: () => Promise.resolve(diagnosisRecord),
    save: (record: DiagnosisRecord) => Promise.resolve(record),
    list: () => Promise.resolve({ items: [], total: 0 }),
    getDebugInfo: () => Promise.resolve(null),
  };

  const telemetryEntry: TelemetryEntryData = {
    id: 11,
    telemetryId: 1,
    entryId: "entry-11",
    entryIndex: "wazuh-alerts-*",
    entrySource: { message: "test" },
    entryTimestamp: new Date(),
    ruleDescription: "Malware detected",
    ruleGroups: ["malware"],
    category: "security",
  };

  const telemetryQueryService: TelemetryQueryService = {
    getEntryById: () => Promise.resolve(telemetryEntry),
    getEntriesByIds: () =>
      Promise.resolve(new Map<number, TelemetryEntryData>()),
  };

  const llmService: LLMService = {
    analyze: () =>
      Promise.resolve({
        diagnosisText: "Potential malware incident",
        refinedCategory: "security",
      }),
    recommend: () =>
      Promise.resolve({
        recommendationText: "Isolate host and rotate credentials",
      }),
  };

  const useCase = new DiagnoseEntryUseCaseImpl(
    diagnosisRepository,
    telemetryQueryService,
    llmService,
  );
  const result = await useCase.execute({ entryId: 11 });

  expect(result.newState).toBe("llm_assessed");

  const verificationRecord = DiagnosisRecord.create(12);
  verificationRecord.transitionTo(DiagnosisState.llmAssessed(), {
    operation: "diagnose",
    text: "Potential frontend issue",
  });

  const verificationRepository: DiagnosisRepository = {
    findByEntryId: () => Promise.resolve(verificationRecord),
    ensureForEntry: () => Promise.resolve(verificationRecord),
    save: (record: DiagnosisRecord) => Promise.resolve(record),
    list: () => Promise.resolve({ items: [], total: 0 }),
    getDebugInfo: () => Promise.resolve(null),
  };

  const failingEvidenceVerificationService: EvidenceVerificationService = {
    verify: () =>
      Promise.resolve({
        verificationText: "Evidence is insufficient",
        toolsUsed: ["sentry"],
        passed: false,
      }),
  };

  const verificationResult = await new VerifyDiagnosisUseCaseImpl(
    verificationRepository,
    telemetryQueryService,
    failingEvidenceVerificationService,
  ).execute({ entryId: 12 });

  expect(verificationResult.newState).toBe("failed");
  expect(verificationRecord.currentState.value()).toBe("failed");
  expect(verificationRecord.stateHistory.map((entry) => entry.toState)).not.toContain("verified");
});
