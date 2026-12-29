import {
  AlertCircle,
  BookOpen,
  Bot,
  Database,
  FileText,
  Globe,
  Loader2,
  Puzzle,
  ScanSearch,
  ShieldCheck,
  Terminal,
  type LucideProps,
} from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "@bitsentry-ce/i18n";
import type { RunbookExecutionStepRecord } from "../../services/contracts";
import { actionTypeLabel } from "../stepLabels";

const ICON_PROPS: LucideProps = { size: 13, "aria-hidden": true };

function diagnosisStageIcon(stage: unknown): ReactNode {
  if (stage === "verify" || stage === "Verifying Diagnosis") return <ShieldCheck {...ICON_PROPS} />;
  if (stage === "recommend" || stage === "Generating Recommendation") return <FileText {...ICON_PROPS} />;
  return <ScanSearch {...ICON_PROPS} />;
}

function stepTypeIcon(step: Pick<RunbookExecutionStepRecord, "type" | "metadata">): ReactNode {
  switch (step.type) {
    case "shell":
      return <Terminal {...ICON_PROPS} />;
    case "llm":
      return <Bot {...ICON_PROPS} />;
    case "http":
      return <Globe {...ICON_PROPS} />;
    case "connector":
      return <Puzzle {...ICON_PROPS} />;
    case "external_source":
      return <AlertCircle {...ICON_PROPS} />;
    case "telemetry_existing_entry":
      return <BookOpen {...ICON_PROPS} />;
    case "data_source_query":
      return <Database {...ICON_PROPS} />;
    case "telemetry_ingest":
      return <Loader2 {...ICON_PROPS} />;
    case "diagnosis":
      return diagnosisStageIcon(step.metadata?.stage ?? step.metadata?.currentActionLabel);
  }
}

/** A step's type as an icon, such as a terminal for Shell, named by its type label for screen readers and on hover. */
export function StepTypeIcon({ step }: { step: Pick<RunbookExecutionStepRecord, "type" | "metadata"> }) {
  const { t } = useTranslation();
  const label = actionTypeLabel(t, step.type);
  return (
    <span role="img" aria-label={label} title={label} className="mt-[3px] inline-flex shrink-0 text-muted-foreground">
      {stepTypeIcon(step)}
    </span>
  );
}
