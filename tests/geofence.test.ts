import { describe, expect, it } from 'vitest';
import { distanceBetweenMeters, isInsideReminderGeofence } from '../src/lib/geofence';

describe('location reminder geofences', () => {
  it('calculates a zero distance for identical coordinates', () => {
    expect(distanceBetweenMeters({ latitude: 6.5244, longitude: 3.3792 }, { latitude: 6.5244, longitude: 3.3792 })).toBe(0);
  });

  it('detects entry and exit using the configured radius', () => {
    const target = { latitude: 6.5244, longitude: 3.3792, radiusMeters: 250 };
    expect(isInsideReminderGeofence({ latitude: 6.525, longitude: 3.3792 }, target)).toBe(true);
    expect(isInsideReminderGeofence({ latitude: 6.53, longitude: 3.3792 }, target)).toBe(false);
  });

  it('rejects invalid coordinates and radii', () => {
    expect(isInsideReminderGeofence({ latitude: Number.NaN, longitude: 0 }, { latitude: 0, longitude: 0, radiusMeters: 100 })).toBe(false);
    expect(isInsideReminderGeofence({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0, radiusMeters: 0 })).toBe(false);
  });
});
