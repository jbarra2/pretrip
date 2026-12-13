// Weather alerts for a trip's two ends, merged into one short list. Pure.
//
// - An alert that has already ended is left out.
// - Each event is listed once, naming every place it covers (the start
//   first): the same event at both ends, or an alert and its update at one
//   end, is one line. It takes the worst severity, and the latest end; an
//   unknown start or end wins, since then neither is certain.
// - The worst come first, then the soonest to end; one with no known end
//   comes after those with one. At most MAX_ALERTS are listed; the rest are
//   counted.

import { SEVERITIES, type NwsAlert, type Severity } from './nws.ts';
import { MAX_ALERTS } from './weather.ts';

export interface AlertsAtPlace {
  place: string;
  // The place's zone, for the times of the alerts that name it first.
  zone: string;
  alerts: NwsAlert[];
}

export interface MergedAlert {
  event: string;
  severity: Severity;
  places: string[];
  zone: string;
  onset: Date | null;
  until: Date | null;
}

const rank = (s: Severity) => SEVERITIES.indexOf(s);
const endOf = (a: MergedAlert) => a.until?.getTime() ?? Number.POSITIVE_INFINITY;

export function mergeAlerts(ends: AlertsAtPlace[], now: Date): { items: MergedAlert[]; more: number } {
  const byEvent = new Map<string, MergedAlert>();
  for (const end of ends) {
    for (const a of end.alerts) {
      if (a.until !== null && a.until.getTime() <= now.getTime()) continue;
      const seen = byEvent.get(a.event);
      if (!seen) {
        byEvent.set(a.event, { event: a.event, severity: a.severity, places: [end.place], zone: end.zone, onset: a.onset, until: a.until });
        continue;
      }
      if (!seen.places.includes(end.place)) seen.places.push(end.place);
      if (rank(a.severity) < rank(seen.severity)) seen.severity = a.severity;
      seen.onset = seen.onset === null || a.onset === null ? null : new Date(Math.min(seen.onset.getTime(), a.onset.getTime()));
      seen.until = seen.until === null || a.until === null ? null : new Date(Math.max(seen.until.getTime(), a.until.getTime()));
    }
  }
  const sorted = [...byEvent.values()].sort((x, y) => rank(x.severity) - rank(y.severity) || endOf(x) - endOf(y));
  return { items: sorted.slice(0, MAX_ALERTS), more: Math.max(0, sorted.length - MAX_ALERTS) };
}
