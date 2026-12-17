import { api } from '../api';

export interface PreferenceItem {
  preferenceId: string;
  subjectId: string;
  description: string;
  status: 'active' | 'locked';
  locked: boolean;
  effective: boolean;
  revision: number;
  sources: { evidenceId: string; occurredAt: string; excerpt: string }[];
}

export type PreferenceAction = 'lock' | 'unlock' | 'delete';

function route(roleId: string) {
  return '/v1/roles/' + encodeURIComponent(roleId) + '/learned-preferences';
}

export function getPreferences(roleId: string, signal: AbortSignal) {
  return api<{ items: PreferenceItem[] }>(route(roleId), { signal });
}

export function changePreference(roleId: string, item: PreferenceItem, action: PreferenceAction, signal: AbortSignal) {
  return api<{ preferenceId: string; revision: number; status: PreferenceItem['status'] | 'deleted' | 'candidate' }>(
    route(roleId) + '/' + encodeURIComponent(item.preferenceId), {
      method: action === 'delete' ? 'DELETE' : 'PATCH', signal,
      body: { expectedRevision: item.revision, ...(action !== 'delete' && { locked: action === 'lock' }) }
    });
}
