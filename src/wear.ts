// What to wear or bring, from the weather at the two ends of a trip. Pure.
//
// Only numbers decide: the temperature, the chance of rain and the wind. A
// forecast's words never do, and nothing but the place's name and the number
// that met a rule is copied into the list.

import { WEAR_RULES } from './wear-rules.ts';

// One end's weather, as the trip check has it.
export interface EndWeather {
  place: string;
  temperatureF: number;
  // null when the forecast doesn't say: unknown, not 0.
  rainChance: number | null;
  windMph: number;
}

export type WearItem =
  | { kind: 'frost'; minutes: number }
  | { kind: 'wind'; place: string; windMph: number }
  | { kind: 'rain'; place: string; rainChance: number }
  | { kind: 'jacket'; place: string; temperatureF: number }
  | { kind: 'water'; place: string; temperatureF: number };

// The minutes to clear frost from the windshield, given the temperature where
// you start when you leave; 0 when it's above freezing or not known.
export function frostMinutes(temperatureF: number | undefined): number {
  return temperatureF !== undefined && temperatureF <= WEAR_RULES.frostF ? WEAR_RULES.frostMinutes : 0;
}

// The end where `value` is highest (or lowest), the start on a tie. Ends
// whose value isn't known are left out.
function extreme(ends: EndWeather[], value: (e: EndWeather) => number | null, highest: boolean) {
  let best: { place: string; value: number } | undefined;
  for (const e of ends) {
    const v = value(e);
    if (v === null) continue;
    if (!best || (highest ? v > best.value : v < best.value)) best = { place: e.place, value: v };
  }
  return best;
}

// The list, in a fixed order: frost, wind, rain, jacket, water. `frost` is
// the minutes the trip adds for frost (see frostMinutes). null when there is
// no weather at either end and no frost, so there's nothing to go on.
export function wearOrBring(start: EndWeather | null, end: EndWeather | null, frost: number): WearItem[] | null {
  const ends = [start, end].filter((e): e is EndWeather => e !== null);
  if (ends.length === 0 && frost === 0) return null;
  const items: WearItem[] = [];
  if (frost > 0) items.push({ kind: 'frost', minutes: frost });

  const windiest = extreme(ends, (e) => e.windMph, true);
  if (windiest && windiest.value >= WEAR_RULES.windMph) items.push({ kind: 'wind', place: windiest.place, windMph: windiest.value });

  const wettest = extreme(ends, (e) => e.rainChance, true);
  if (wettest && wettest.value >= WEAR_RULES.rainChance) items.push({ kind: 'rain', place: wettest.place, rainChance: wettest.value });

  const coldest = extreme(ends, (e) => e.temperatureF, false);
  if (coldest && coldest.value < WEAR_RULES.jacketBelowF) items.push({ kind: 'jacket', place: coldest.place, temperatureF: coldest.value });

  const hottest = extreme(ends, (e) => e.temperatureF, true);
  if (hottest && hottest.value > WEAR_RULES.waterAboveF) items.push({ kind: 'water', place: hottest.place, temperatureF: hottest.value });

  return items;
}
