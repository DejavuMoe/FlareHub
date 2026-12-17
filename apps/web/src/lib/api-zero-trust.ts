/**
 * Zero Trust devices API client (/api/accounts/:accountId/zero-trust): whether the account has a Zero Trust
 * organization, its WARP devices (cursor pages), revoking and unrevoking them, who may enroll a device and the
 * default device settings profile. Virtual networks live with the tunnels, in api-network.ts.
 */
import type {
  DeviceEnrollment, DeviceListQuery, DevicePage, DeviceProfile, UpdateDeviceProfileInput, WarpDevice, WarpRegistration, ZeroTrustOrganization,
} from '@flarehub/shared';
import { api, endpoint } from './api';

export type { DeviceEnrollment, DevicePage, DeviceProfile, WarpDevice, WarpRegistration, ZeroTrustOrganization };

const base = (accountId: string) => endpoint('/accounts', accountId) + '/zero-trust';

function qs(params: Record<string, string | number | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== '') search.set(key, String(value));
  const text = search.toString();
  return text ? '?' + text : '';
}

export const ztKeys = {
  account: (accountId: string) => ['zero-trust', accountId] as const,
  organization: (accountId: string) => ['zero-trust', accountId, 'organization'] as const,
  devices: (accountId: string, query: Omit<DeviceListQuery, 'cursor'>) => ['zero-trust', accountId, 'devices', query] as const,
  device: (accountId: string, deviceId: string) => ['zero-trust', accountId, 'device', deviceId] as const,
  enrollment: (accountId: string) => ['zero-trust', accountId, 'enrollment'] as const,
  profile: (accountId: string) => ['zero-trust', accountId, 'device-profile'] as const,
};

/** Devices a batch went through for, and the ones it did not. */
export interface DeviceBatchFailure {
  id: string;
  name: string | null;
  error: string;
}

export const ztApi = {
  organization: (accountId: string, signal?: AbortSignal) =>
    api<{ organization: ZeroTrustOrganization }>(base(accountId), { signal }),
  devices: (accountId: string, query: DeviceListQuery, signal?: AbortSignal) =>
    api<DevicePage>(base(accountId) + '/devices' + qs({ ...query }), { signal }),
  device: (accountId: string, deviceId: string, signal?: AbortSignal) =>
    api<{ device: WarpDevice; registrations: WarpRegistration[] }>(endpoint(base(accountId) + '/devices', deviceId), { signal }),
  revoke: (accountId: string, deviceIds: string[]) =>
    api<{ revoked: string[]; failed: DeviceBatchFailure[] }>(base(accountId) + '/devices/revoke', { method: 'POST', body: { deviceIds } }),
  unrevoke: (accountId: string, deviceIds: string[]) =>
    api<{ unrevoked: string[]; failed: DeviceBatchFailure[] }>(base(accountId) + '/devices/unrevoke', { method: 'POST', body: { deviceIds } }),
  enrollment: (accountId: string, signal?: AbortSignal) =>
    api<{ enrollment: DeviceEnrollment }>(base(accountId) + '/enrollment', { signal }),
  profile: (accountId: string, signal?: AbortSignal) =>
    api<{ profile: DeviceProfile }>(base(accountId) + '/device-profile', { signal }),
  updateProfile: (accountId: string, body: UpdateDeviceProfileInput) =>
    api<{ profile: DeviceProfile }>(base(accountId) + '/device-profile', { method: 'PATCH', body }),
};
