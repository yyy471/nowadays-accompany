import { createContext, useContext, useLayoutEffect, useState } from 'react';
import type { StoryHit, TurnHeader } from './story-api';
import type { Panel } from './ReaderPanel';
import type { PassageRange, PassageTarget } from './StoryPassage';

export interface Location {
  number: number;
  turn?: PassageTarget;
  keyword?: string;
}

export interface ArchiveState {
  person: string;
  peopleQuery: string;
  loreQuery: string;
  category: string;
  article: string;
  view: 'entries' | 'state';
  volume: number;
  related: string;
  gallery: string;
  location: Location | undefined;
  searching: boolean;
  keyword: string;
  searchVolume: number;
  searchPerson: string;
}

// 仅随当前作品的阅读窗口存活。换作品、正文版本或首轮后丢弃旧游标。
export class ReadingMemory {
  constructor(readonly fields: Partial<ArchiveState>) {}
  positions = new Map<Panel, number>();
  novel?: PassageRange;
  history?: { range: PassageRange; top: number };
  thread?: { key: string; rows: TurnHeader[]; cursor: number | null };
  search?: { key: string; rows: StoryHit[]; cursor: number | null; top: number };
}

export const Archive = createContext<ReadingMemory | null>(null);
export function useArchive() {
  const memory = useContext(Archive);
  if (!memory) throw new Error('Missing story archive');
  return memory;
}

export function useArchiveValue<K extends keyof ArchiveState>(key: K, initial: ArchiveState[K] | (() => ArchiveState[K])) {
  const { fields } = useArchive();
  const [value, set] = useState<ArchiveState[K]>(() => fields[key] ?? (typeof initial === 'function' ? initial() : initial));
  useLayoutEffect(() => { fields[key] = value; }, [fields, key, value]);
  return [value, set] as const;
}
