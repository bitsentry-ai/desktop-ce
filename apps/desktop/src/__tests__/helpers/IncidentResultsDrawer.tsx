import IncidentArtifactsDrawer from "@bitsentry-ce/components/investigation/IncidentArtifactsDrawer";
import { useIncidentArtifactsData } from "@bitsentry-ce/components/investigation/IncidentArtifactsPanel";
import type { IncidentArtifactsMessage } from "@bitsentry-ce/components/investigation/IncidentArtifactsRail";

/** The Desktop incident page's Artifacts drawer: runbook results and drafts only, with every filter on All. */
export function IncidentResultsDrawer({
  isOpen,
  onClose,
  messages,
  incidentId,
  sessionId,
  onRevisionRequested,
}: {
  isOpen: boolean;
  onClose: () => void;
  messages: IncidentArtifactsMessage[];
  incidentId?: string | null;
  sessionId?: string | null;
  onRevisionRequested?: (requestedEdit: string) => void;
}) {
  const threadId = incidentId ?? "";
  const data = useIncidentArtifactsData({ threadId, messages, sessionId });
  return (
    <IncidentArtifactsDrawer
      isOpen={isOpen}
      filter="all"
      onFilterChange={() => undefined}
      onClose={onClose}
      threadId={threadId}
      disabled={false}
      onRevisionRequested={onRevisionRequested}
      data={data}
    />
  );
}
