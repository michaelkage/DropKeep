export interface ReminderCoordinates {
  latitude: number;
  longitude: number;
}

export function distanceBetweenMeters(a: ReminderCoordinates, b: ReminderCoordinates): number {
  const toRadians = (degrees: number) => (degrees * Math.PI) / 180;
  const earthRadiusMeters = 6_371_000;
  const latitudeDelta = toRadians(b.latitude - a.latitude);
  const longitudeDelta = toRadians(b.longitude - a.longitude);
  const latitudeA = toRadians(a.latitude);
  const latitudeB = toRadians(b.latitude);
  const haversine =
    Math.sin(latitudeDelta / 2) ** 2 +
    Math.cos(latitudeA) * Math.cos(latitudeB) * Math.sin(longitudeDelta / 2) ** 2;
  return 2 * earthRadiusMeters * Math.asin(Math.min(1, Math.sqrt(haversine)));
}

export function isInsideReminderGeofence(
  current: ReminderCoordinates,
  target: ReminderCoordinates & { radiusMeters: number }
): boolean {
  if (
    !Number.isFinite(current.latitude) ||
    !Number.isFinite(current.longitude) ||
    !Number.isFinite(target.latitude) ||
    !Number.isFinite(target.longitude) ||
    !Number.isFinite(target.radiusMeters) ||
    target.radiusMeters <= 0
  ) return false;
  return distanceBetweenMeters(current, target) <= target.radiusMeters;
}
