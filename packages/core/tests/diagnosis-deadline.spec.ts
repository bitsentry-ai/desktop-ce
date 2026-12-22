import { describe, expect, it, vi } from "vitest";
import { DiagnoseEntryUseCaseImpl } from "../src/features/diagnosis-workflow/application/use-cases/DiagnoseEntryUseCaseImpl";
import type {
  DiagnosisRepository,
  LLMAnalysisRequest,
  LLMService,
  TelemetryEntryData,
  TelemetryQueryService,
} from "../src/features/diagnosis-workflow/application/ports/outbound";
import { DiagnosisRecord } from "../src/features/diagnosis-workflow/domain/entities/DiagnosisRecord";

function createUseCase(llmService: LLMService) {
  const saved: DiagnosisRecord[] = [];
  const diagnosisRecord = DiagnosisRecord.create(11);
  const repository: DiagnosisRepository = {
    findByEntryId: async () => diagnosisRecord,
    ensureForEntry: async () => diagnosisRecord,
    save: async (record) => {
      saved.push(record);
      return record;
    },
    list: async () => ({ items: saved, total: saved.length }),
    getDebugInfo: async () => null,
  };
  const entry: TelemetryEntryData = {
    id: 11,
    telemetryId: 1,
    entryId: "entry-11",
    entryIndex: "wazuh-alerts-*",
    entrySource: { message: "test" },
    entryTimestamp: new Date("2026-01-01T00:00:00.000Z"),
    ruleDescription: "Malware detected",
    ruleGroups: ["malware"],
    category: "security",
  };
  const telemetry: TelemetryQueryService = {
    getEntryById: async () => entry,
    getEntriesByIds: async () => new Map(),
  };

  return {
    saved,
    useCase: new DiagnoseEntryUseCaseImpl(repository, telemetry, llmService),
  };
}

function createLlmService(analyze: LLMService["analyze"]): LLMService {
  return {
    analyze,
    recommend: async () => {
      throw new Error("Unexpected recommendation request");
    },
  };
}

describe("DiagnoseEntryUseCaseImpl operation deadline", () => {
  it("sends nothing to the LLM and stores nothing when the operation deadline has already elapsed", async () => {
    const llmRequests: LLMAnalysisRequest[] = [];
    const { useCase, saved } = createUseCase(
      createLlmService(async (request) => {
        llmRequests.push(request);
        return { diagnosisText: "Potential malware incident" };
      }),
    );

    await expect(
      useCase.execute({ entryId: 11, deadlineAt: Date.now() - 1 }),
    ).rejects.toThrow("Diagnosis operation deadline exceeded");

    expect(llmRequests).toEqual([]);
    expect(saved).toEqual([]);
  });

  it("does not persist a result that arrives after the parent deadline", async () => {
    let currentTime = 100;
    const now = vi.spyOn(Date, "now").mockImplementation(() => currentTime);
    const { useCase, saved } = createUseCase(
      createLlmService(async () => {
        currentTime = 2_000;
        return {
          diagnosisText: "Potential malware incident",
          refinedCategory: "security",
        };
      }),
    );

    await expect(
      useCase.execute({
        entryId: 11,
        executionId: "diagnosis-operation-11",
        deadlineAt: 1_000,
      }),
    ).rejects.toThrow("Diagnosis operation deadline exceeded");

    expect(saved).toEqual([]);
    now.mockRestore();
  });
});
