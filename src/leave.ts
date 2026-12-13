// When to leave. Pure: every time comes in as an argument.
//
// With an arrive-by time, TomTom works out the departure for that arrival,
// using its traffic prediction. Pretrip leaves earlier than that by the
// buffer, plus any extra time a rule asks for (frost on the windshield).
// TomTom's arrival can land a little after the time asked; pretrip then
// leaves earlier by that much too, so the whole buffer is kept.
// If that moment has already passed, the answer is "leave now", and the
// arrival is worked out from a route that leaves now.

export interface LeaveByInput {
  now: Date;
  arriveBy: Date;
  // TomTom's departure and arrival for the arrive-by route.
  tomtomDeparture: Date;
  tomtomArrival: Date;
  bufferMinutes: number;
  extraMinutes: number;
  // Travel time of a route leaving now, if one is known, for "leave now".
  travelNowSeconds?: number;
}

export type LeaveBy =
  | { kind: 'leave-by'; leaveBy: Date; minutesFromNow: number }
  // The leave-by time has passed. lateMinutes is 0 or more when the arrival
  // from leaving now is known; spareMinutes is how much of the buffer is left.
  | { kind: 'leave-now'; arrival: Date | undefined; lateMinutes: number | undefined; spareMinutes: number | undefined };

const MINUTE = 60_000;

export function leaveBy(input: LeaveByInput): LeaveBy {
  const margin = (input.bufferMinutes + input.extraMinutes) * MINUTE;
  // An early arrival is left alone: it only makes the buffer bigger.
  const arrivesLateBy = Math.max(0, input.tomtomArrival.getTime() - input.arriveBy.getTime());
  const at = new Date(input.tomtomDeparture.getTime() - arrivesLateBy - margin);
  // Leave-by times are shown to the minute, so round down: leaving at the
  // shown minute is never late.
  const shown = new Date(Math.floor(at.getTime() / MINUTE) * MINUTE);
  if (shown.getTime() > input.now.getTime()) {
    return { kind: 'leave-by', leaveBy: shown, minutesFromNow: Math.round((shown.getTime() - input.now.getTime()) / MINUTE) };
  }
  if (input.travelNowSeconds === undefined) return { kind: 'leave-now', arrival: undefined, lateMinutes: undefined, spareMinutes: undefined };
  // Extra time (clearing the windshield) still happens before driving off.
  const arrival = new Date(input.now.getTime() + input.extraMinutes * MINUTE + input.travelNowSeconds * 1000);
  const diff = Math.round((arrival.getTime() - input.arriveBy.getTime()) / MINUTE);
  return { kind: 'leave-now', arrival, lateMinutes: Math.max(0, diff), spareMinutes: Math.max(0, -diff) };
}
