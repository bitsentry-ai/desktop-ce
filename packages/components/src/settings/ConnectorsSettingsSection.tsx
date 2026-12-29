import DataSourcesManager from "../connectors/DataSourcesManager";

interface ConnectorsSettingsSectionProps {
  id?: string;
  className?: string;
}

/** Connector management. Named connections for chat live on the Connectors page. */
export function ConnectorsSettingsSection({
  id = "connectors",
  className,
}: ConnectorsSettingsSectionProps) {
  return (
    <section
      id={id}
      data-tour="settings-external-sources"
      className={className}
    >
      <DataSourcesManager showHeader={true} />
    </section>
  );
}
