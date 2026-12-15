import DashboardLayout from "../layout/DashboardLayout";
import { PageBody } from "../page/PageHeader";
import { getDesktopApi } from "../services/desktop-api";
import { UsageContent } from "./UsageContent";

function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Desktop's Usage page: tokens, estimated cost and plan limits of the coding agents on this computer. */
export default function UsagePage() {
  const api = getDesktopApi();
  return (
    <DashboardLayout mainClassName="flex flex-col overflow-hidden p-0">
      <PageBody>
        <UsageContent usage={api?.agentUsage} accounts={api?.agentAccounts} timeZone={localTimeZone()} />
      </PageBody>
    </DashboardLayout>
  );
}
