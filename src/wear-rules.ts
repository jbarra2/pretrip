// What to wear or bring: every threshold in one place. Temperatures are in
// degrees F, chances of rain in percent, wind in mph.
export const WEAR_RULES = {
  // A chance of rain at least this high at either end: a rain jacket or umbrella.
  rainChance: 40,
  // At or below this where you start, when you leave: frost on the windshield...
  frostF: 32,
  // ...and this many minutes to clear it before driving off.
  frostMinutes: 10,
  // Below this at either end: a jacket.
  jacketBelowF: 50,
  // Above this at either end: bring water.
  waterAboveF: 85,
  // Wind at least this strong at either end: a wind warning.
  windMph: 25,
} as const;
