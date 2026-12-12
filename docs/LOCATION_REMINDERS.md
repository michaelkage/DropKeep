# Location reminders

DropKeep location reminders use the browser's Geolocation API.

## Configure one

1. Open a note and expand the Reminder section.
2. Select **Use current location** and grant location permission.
3. Choose a radius (100 m to 2 km).
4. Save or close the note.

When the device enters the configured radius, DropKeep marks the location reminder as triggered and shows a notification/toast. The trigger timestamp is persisted to avoid repeated alerts.

## Runtime limitations

- Geofence monitoring runs while DropKeep is open in a browser/Electron renderer and the page's geolocation watch is active.
- Browsers and mobile operating systems may throttle or suspend geolocation in background tabs, after the app is closed, or under battery-saving modes. This is not a guaranteed OS-level background geofence.
- Location permission is controlled by the browser or operating system. If permission is revoked, the location reminder cannot trigger.
- Coordinates are stored with the note and may sync like other note metadata unless the note is marked Local-only.
- Location is read on-device. DropKeep does not send continuous location updates to a server for this feature.

For reliable alerts while the app is fully closed, a future native mobile implementation should use the platform's region-monitoring APIs and explicit background-location permission.
