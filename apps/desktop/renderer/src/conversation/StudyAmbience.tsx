import { useEffect, useRef, useState } from 'react';
import { Field, Select } from '../ui';
import { useThemePreset } from '../ui/presets';
import dayLoop from '../assets/study-audio/day.ogg';
import nightLoop from '../assets/study-audio/night.ogg';
import { createStudySound, studyLevel } from './study-sound';

const key = 'nowadays-dialogue-ambience';

export function useStudyAmbience(live: boolean, speaking: boolean) {
  const night = useThemePreset().preset === 'nightwave';
  const [level, setLevel] = useState(() => {
    try { return studyLevel(localStorage.getItem(key)); } catch { return studyLevel(null); }
  });
  const sound = useRef<ReturnType<typeof createStudySound> | null>(null);
  useEffect(() => {
    const player = createStudySound(async (context, dark) => {
      const response = await fetch(dark ? nightLoop : dayLoop);
      if (!response.ok) throw new Error('AMBIENCE_UNAVAILABLE');
      return context.decodeAudioData(await response.arrayBuffer());
    });
    sound.current = player;
    return () => { sound.current = null; player.dispose(); };
  }, []);
  useEffect(() => {
    const sync = () => void sound.current?.update(level, night, live && !document.hidden, speaking);
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, [level, night, live, speaking]);

  return <Field label="书房环境音"><Select aria-label="书房环境音" value={level} onChange={event => {
    const next = studyLevel(event.target.value);
    setLevel(next);
    try { localStorage.setItem(key, next); } catch { /* 本次现场仍可调节。 */ }
  }}>
    <option value="off">关闭</option>
    <option value="soft">轻柔</option>
    <option value="standard">标准</option>
  </Select></Field>;
}
