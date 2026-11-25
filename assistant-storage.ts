import type { BbPluginApi } from '@get-bb/plugin-sdk';

export type Database = ReturnType<BbPluginApi['storage']['database']>;
export type Transaction = <T>(action: () => T) => T;
export type Invalidate = (tags: string[]) => void;

export interface StoredProfile {
  id: string;
  name: string;
  instructions: string;
  instructions_revision: number;
  instructions_updated_at: number | null;
  preferences_json: string;
  root_thread_id: string | null;
  root_start_nonce: string | null;
}

export function panelPath(pluginId: string, subPath: string) {
  return '/plugins/' + encodeURIComponent(pluginId) + '/assistants/' + subPath;
}
