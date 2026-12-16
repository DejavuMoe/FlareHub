import { getRouteApi, useNavigate } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { Segmented } from '../../../components/workbench-ui';
import { AccessRulesPanel } from './access-rules-panel';
import { LockdownPanel } from './lockdown-panel';
import { SecurityTxtPanel } from './security-txt-panel';
import { UaRulesPanel } from './ua-rules-panel';
import { ZoneHoldPanel } from './zone-hold-panel';

const route = getRouteApi('/_app/zones/$zoneId');

export const SECURITY_TOOLS = ['ip', 'ua', 'lockdown', 'securitytxt', 'hold'] as const;
export type SecurityTool = (typeof SECURITY_TOOLS)[number];

/**
 * Security tab, Tools section: rules that match one attribute of a request (IP access rules, the default; user agent
 * blocking; Zone Lockdown), then the zone's security.txt and its zone hold. `tool` = which one; each keeps its own
 * search, order and open item, so switching clears them.
 */
export function SecurityToolsView({ zoneId }: { zoneId: string }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = useNavigate();
  const tool: SecurityTool = SECURITY_TOOLS.find((value) => value === search.tool) ?? 'ip';
  const setTool = (next: SecurityTool) => void navigate({
    to: '/zones/$zoneId', params: { zoneId },
    search: (prev) => ({ ...prev, tab: 'security' as const, tool: next === 'ip' ? undefined : next, item: undefined, q: undefined, sort: undefined }),
    replace: true,
  });
  return <div className="grid gap-3">
    <Segmented label={t('sec_tools')} value={tool} onChange={setTool} className="justify-self-start"
      options={SECURITY_TOOLS.map((value) => ({ value, label: t('sec_tool_' + value) }))} />
    {tool === 'ip' ? <AccessRulesPanel zoneId={zoneId} />
      : tool === 'ua' ? <UaRulesPanel zoneId={zoneId} />
        : tool === 'lockdown' ? <LockdownPanel zoneId={zoneId} />
          : tool === 'securitytxt' ? <SecurityTxtPanel zoneId={zoneId} /> : <ZoneHoldPanel zoneId={zoneId} />}
  </div>;
}
