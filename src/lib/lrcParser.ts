import type { LrcLine } from '../types/audio';

const TIME_TAG_REGEX = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

export function parseLrc(raw: string): LrcLine[] {
  const lines = raw.split(/\r?\n/);
  const parsed: LrcLine[] = [];

  for (const line of lines) {
    const matches = [...line.matchAll(TIME_TAG_REGEX)];
    if (matches.length === 0) continue;

    const cleanText = line.replace(TIME_TAG_REGEX, '').trim();
    if (!cleanText) continue;

    for (const m of matches) {
      const minutes = Number(m[1]);
      const seconds = Number(m[2]);
      const fracStr = m[3] ?? '0';
      const frac =
        fracStr.length === 3
          ? Number(fracStr) / 1000
          : fracStr.length === 2
            ? Number(fracStr) / 100
            : Number(fracStr) / 10;
      const timeSec = minutes * 60 + seconds + frac;
      if (Number.isFinite(timeSec)) {
        parsed.push({ timeSec, text: cleanText });
      }
    }
  }

  return parsed.sort((a, b) => a.timeSec - b.timeSec);
}

export function getActiveLrcIndex(lines: LrcLine[], currentTimeSec: number): number {
  if (lines.length === 0) return -1;
  let active = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].timeSec <= currentTimeSec + 0.12) {
      active = i;
    } else {
      break;
    }
  }
  return active;
}

export const DEMO_LRC_TEXT = `[00:00.50] Przykładowy tekst próby scenicznej (120 BPM · A-moll)
[00:03.50] Sprawdzamy czytelność stopy, basu i przestrzeni pod mikrofon
[00:07.00] Przełączaj klawiszem 0 oryginał oraz 1–3 wersje podkładu
[00:10.50] W trybie pełnoekranowym obserwuj puls rytmiczny i nadchodzący wers`;
