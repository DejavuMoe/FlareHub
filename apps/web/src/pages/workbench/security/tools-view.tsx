import { AccessRulesPanel } from './access-rules-panel';

/** Security tab, Tools section: rules that match one attribute of a request (IP access rules). */
export function SecurityToolsView({ zoneId }: { zoneId: string }) {
  return <div className="grid gap-4">
    <AccessRulesPanel zoneId={zoneId} />
  </div>;
}
