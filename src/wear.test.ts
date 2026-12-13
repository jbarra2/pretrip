import { describe, expect, test } from 'vitest';
import { frostMinutes, wearOrBring, type EndWeather } from './wear.ts';
import { WEAR_RULES } from './wear-rules.ts';

// A mild hour, which asks for nothing.
const mild = (place: string, over: Partial<EndWeather> = {}): EndWeather => ({ place, temperatureF: 60, rainChance: 10, windMph: 5, ...over });

describe('the rules', () => {
  test("are the plan's, all in one place", () => {
    expect(WEAR_RULES).toEqual({ rainChance: 40, frostF: 32, frostMinutes: 10, jacketBelowF: 50, waterAboveF: 85, windMph: 25 });
  });
});

describe('frost', () => {
  test('at or below 32 F adds 10 minutes; above it adds none', () => {
    expect(frostMinutes(32)).toBe(10);
    expect(frostMinutes(-20)).toBe(10);
    expect(frostMinutes(33)).toBe(0);
  });

  test('with no temperature known, adds none', () => {
    expect(frostMinutes(undefined)).toBe(0);
  });

  test('is listed first when there is any', () => {
    const items = wearOrBring(mild('Home', { temperatureF: 30, windMph: 30 }), mild('Work'), 10);
    expect(items?.map((i) => i.kind)).toEqual(['frost', 'wind', 'jacket']);
    expect(items?.[0]).toEqual({ kind: 'frost', minutes: 10 });
  });

  test('comes only from the minutes given, never from the temperatures', () => {
    // The trip decides frost at the time you'd leave; a cold hour here alone is a jacket.
    expect(wearOrBring(mild('Home', { temperatureF: 20 }), mild('Work'), 0)).toEqual([{ kind: 'jacket', place: 'Home', temperatureF: 20 }]);
  });
});

describe('rain', () => {
  test('a 40% chance at either end means a rain jacket or umbrella; 39% does not', () => {
    expect(wearOrBring(mild('Home', { rainChance: 39 }), mild('Work', { rainChance: 39 }), 0)).toEqual([]);
    expect(wearOrBring(mild('Home', { rainChance: 40 }), mild('Work'), 0)).toEqual([{ kind: 'rain', place: 'Home', rainChance: 40 }]);
    expect(wearOrBring(mild('Home'), mild('Work', { rainChance: 40 }), 0)).toEqual([{ kind: 'rain', place: 'Work', rainChance: 40 }]);
  });

  test('names the wetter end, and the start on a tie', () => {
    expect(wearOrBring(mild('Home', { rainChance: 50 }), mild('Work', { rainChance: 80 }), 0)).toEqual([{ kind: 'rain', place: 'Work', rainChance: 80 }]);
    expect(wearOrBring(mild('Home', { rainChance: 80 }), mild('Work', { rainChance: 50 }), 0)).toEqual([{ kind: 'rain', place: 'Home', rainChance: 80 }]);
    expect(wearOrBring(mild('Home', { rainChance: 70 }), mild('Work', { rainChance: 70 }), 0)).toEqual([{ kind: 'rain', place: 'Home', rainChance: 70 }]);
  });

  test('an unknown chance is not a chance of 0, and never outranks a known one', () => {
    expect(wearOrBring(mild('Home', { rainChance: null }), mild('Work', { rainChance: null }), 0)).toEqual([]);
    expect(wearOrBring(mild('Home', { rainChance: null }), mild('Work', { rainChance: 60 }), 0)).toEqual([{ kind: 'rain', place: 'Work', rainChance: 60 }]);
    expect(wearOrBring(mild('Home', { rainChance: 60 }), mild('Work', { rainChance: null }), 0)).toEqual([{ kind: 'rain', place: 'Home', rainChance: 60 }]);
  });
});

describe('cold and heat', () => {
  test('below 50 F at either end means a jacket; 50 F does not', () => {
    expect(wearOrBring(mild('Home', { temperatureF: 50 }), mild('Work', { temperatureF: 50 }), 0)).toEqual([]);
    expect(wearOrBring(mild('Home', { temperatureF: 49 }), mild('Work'), 0)).toEqual([{ kind: 'jacket', place: 'Home', temperatureF: 49 }]);
    expect(wearOrBring(mild('Home'), mild('Work', { temperatureF: 49 }), 0)).toEqual([{ kind: 'jacket', place: 'Work', temperatureF: 49 }]);
  });

  test('names the colder end, and the start on a tie', () => {
    expect(wearOrBring(mild('Home', { temperatureF: 45 }), mild('Work', { temperatureF: 30 }), 0)).toEqual([{ kind: 'jacket', place: 'Work', temperatureF: 30 }]);
    expect(wearOrBring(mild('Home', { temperatureF: 30 }), mild('Work', { temperatureF: 45 }), 0)).toEqual([{ kind: 'jacket', place: 'Home', temperatureF: 30 }]);
    expect(wearOrBring(mild('Home', { temperatureF: 40 }), mild('Work', { temperatureF: 40 }), 0)).toEqual([{ kind: 'jacket', place: 'Home', temperatureF: 40 }]);
  });

  test('above 85 F at either end means water; 85 F does not', () => {
    expect(wearOrBring(mild('Home', { temperatureF: 85 }), mild('Work', { temperatureF: 85 }), 0)).toEqual([]);
    expect(wearOrBring(mild('Home', { temperatureF: 86 }), mild('Work'), 0)).toEqual([{ kind: 'water', place: 'Home', temperatureF: 86 }]);
    expect(wearOrBring(mild('Home'), mild('Work', { temperatureF: 86 }), 0)).toEqual([{ kind: 'water', place: 'Work', temperatureF: 86 }]);
  });

  test('names the hotter end, and the start on a tie', () => {
    expect(wearOrBring(mild('Home', { temperatureF: 90 }), mild('Work', { temperatureF: 101 }), 0)).toEqual([{ kind: 'water', place: 'Work', temperatureF: 101 }]);
    expect(wearOrBring(mild('Home', { temperatureF: 101 }), mild('Work', { temperatureF: 90 }), 0)).toEqual([{ kind: 'water', place: 'Home', temperatureF: 101 }]);
    expect(wearOrBring(mild('Home', { temperatureF: 95 }), mild('Work', { temperatureF: 95 }), 0)).toEqual([{ kind: 'water', place: 'Home', temperatureF: 95 }]);
  });

  test('a cold end and a hot end ask for both', () => {
    expect(wearOrBring(mild('Home', { temperatureF: 40 }), mild('Work', { temperatureF: 95 }), 0)).toEqual([
      { kind: 'jacket', place: 'Home', temperatureF: 40 },
      { kind: 'water', place: 'Work', temperatureF: 95 },
    ]);
  });
});

describe('wind', () => {
  test('25 mph at either end gets a warning; 24 mph does not', () => {
    expect(wearOrBring(mild('Home', { windMph: 24 }), mild('Work', { windMph: 24 }), 0)).toEqual([]);
    expect(wearOrBring(mild('Home', { windMph: 25 }), mild('Work'), 0)).toEqual([{ kind: 'wind', place: 'Home', windMph: 25 }]);
    expect(wearOrBring(mild('Home'), mild('Work', { windMph: 25 }), 0)).toEqual([{ kind: 'wind', place: 'Work', windMph: 25 }]);
  });

  test('names the windier end, and the start on a tie', () => {
    expect(wearOrBring(mild('Home', { windMph: 30 }), mild('Work', { windMph: 45 }), 0)).toEqual([{ kind: 'wind', place: 'Work', windMph: 45 }]);
    expect(wearOrBring(mild('Home', { windMph: 45 }), mild('Work', { windMph: 30 }), 0)).toEqual([{ kind: 'wind', place: 'Home', windMph: 45 }]);
    expect(wearOrBring(mild('Home', { windMph: 35 }), mild('Work', { windMph: 35 }), 0)).toEqual([{ kind: 'wind', place: 'Home', windMph: 35 }]);
  });
});

describe('what the list is made from', () => {
  test('everything at once, in a fixed order', () => {
    const items = wearOrBring(mild('Home', { temperatureF: 28, rainChance: 70, windMph: 40 }), mild('Work', { temperatureF: 90 }), 10);
    expect(items).toEqual([
      { kind: 'frost', minutes: 10 },
      { kind: 'wind', place: 'Home', windMph: 40 },
      { kind: 'rain', place: 'Home', rainChance: 70 },
      { kind: 'jacket', place: 'Home', temperatureF: 28 },
      { kind: 'water', place: 'Work', temperatureF: 90 },
    ]);
  });

  test('one end alone is enough', () => {
    expect(wearOrBring(null, mild('Work', { rainChance: 90 }), 0)).toEqual([{ kind: 'rain', place: 'Work', rainChance: 90 }]);
    expect(wearOrBring(mild('Home', { windMph: 30 }), null, 0)).toEqual([{ kind: 'wind', place: 'Home', windMph: 30 }]);
  });

  test('with no weather at either end there is no list, unless frost was found', () => {
    expect(wearOrBring(null, null, 0)).toBeNull();
    expect(wearOrBring(null, null, 10)).toEqual([{ kind: 'frost', minutes: 10 }]);
  });

  test("an end's words and any other field are never copied into the list", () => {
    const hostile = { ...mild('Home', { rainChance: 90, temperatureF: 20, windMph: 60 }), summary: '<img src=x onerror=alert(1)> Heavy Rain', at: 'x' } as EndWeather;
    const items = wearOrBring(hostile, { ...mild('Work', { temperatureF: 99 }), summary: 'Sunny' } as EndWeather, 10);
    const text = JSON.stringify(items);
    expect(text).not.toContain('img');
    expect(text).not.toContain('Rain');
    expect(text).not.toContain('Sunny');
    const allowed = ['kind', 'place', 'minutes', 'rainChance', 'temperatureF', 'windMph'];
    expect(items?.length).toBe(5);
    for (const item of items ?? []) expect(Object.keys(item).filter((k) => !allowed.includes(k))).toEqual([]);
  });

  test('words alone ask for nothing', () => {
    const rainy = { ...mild('Home'), summary: 'Heavy Rain and Snow, Windy, Freezing' } as EndWeather;
    expect(wearOrBring(rainy, mild('Work'), 0)).toEqual([]);
  });
});
