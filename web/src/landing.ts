import { bootShape } from './boot-shape';
import { preferenceText, savePreferences, usePreference } from './saved-preferences';
import type { MainTab } from './state/store';

export type Landing = Exclude<MainTab, 'preview' | 'settings'>;
const KEY = 'orca.web.landing', PAGES: Landing[] = ['prepare', 'projects', 'device', 'library'];
const landing = (value: unknown): Landing => PAGES.find((p) => p === value) ?? 'prepare';

export function useLanding(): Landing { usePreference(KEY); return landing(preferenceText(KEY)); }
export const setLanding = (next: Landing) => savePreferences({ [KEY]: next });

let pending: Landing | null = null;
export const planLanding = () => pending = history.state ? 'prepare' : landing(bootShape()?.landing);
export function takeLanding(shown: MainTab): MainTab {
  const first = pending !== null;
  pending = null;
  return first && shown !== 'projects' ? shown : 'prepare';
}
