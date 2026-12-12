import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, precacheAndRoute, type PrecacheEntry } from 'workbox-precaching';
import { set } from 'idb-keyval';

export const SHARE_TARGET_IDB_KEY = 'dropkeep-pending-share-target';
export const SYNC_TAG = 'dropkeep-sync';

export interface SharedFilePayload {
  name: string;
  type: string;
  size: number;
  data: ArrayBuffer;
}

export interface ShareTargetPayload {
  id: string;
  title: string;
  text: string;
  url: string;
  files: SharedFilePayload[];
  receivedAt: number;
}

interface SwFetchEvent extends Event {
  request: Request;
  respondWith(response: Promise<Response> | Response): void;
}

interface SwSyncEvent extends Event {
  tag: string;
  waitUntil(promise: Promise<unknown>): void;
}

interface SwNotificationEvent extends Event {
  notification: Notification & { data?: { noteId?: string; url?: string } };
  waitUntil(promise: Promise<unknown>): void;
}

interface SwMessageEvent extends Event {
  data?: {
    type?: string;
    title?: string;
    body?: string;
    noteId?: string;
  };
}

interface SwClient {
  url?: string;
  focus?: () => Promise<SwClient>;
  postMessage(message: unknown): void;
}

declare const self: {
  __WB_MANIFEST: Array<PrecacheEntry | string>;
  skipWaiting(): Promise<void>;
  registration?: ServiceWorkerRegistration;
  location: { href: string };
  clients: {
    matchAll(options?: { type?: string; includeUncontrolled?: boolean }): Promise<SwClient[]>;
    openWindow?: (url: string) => Promise<SwClient | null>;
  };
  addEventListener(type: 'fetch', listener: (event: SwFetchEvent) => void): void;
  addEventListener(type: 'sync', listener: (event: SwSyncEvent) => void): void;
  addEventListener(type: 'notificationclick', listener: (event: SwNotificationEvent) => void): void;
  addEventListener(type: 'message', listener: (event: SwMessageEvent) => void): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
};

self.skipWaiting();
clientsClaim();

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

self.addEventListener('fetch', (event: SwFetchEvent) => {
  const url = new URL(event.request.url);
  const appScope = self.registration?.scope || new URL('./', self.location.href).href;
  const shareTargetPath = new URL('share-target', appScope).pathname;
  if (url.pathname === shareTargetPath && event.request.method === 'POST') {
    event.respondWith(
      (async () => {
        try {
          const formData = await event.request.formData();
          const title = String(formData.get('title') || '').trim();
          const text = String(formData.get('text') || '').trim();
          const sharedUrl = String(formData.get('url') || '').trim();

          const rawFiles = formData.getAll('files');
          const files: SharedFilePayload[] = [];
          for (const entry of rawFiles) {
            if (typeof entry !== 'string' && entry && typeof entry.arrayBuffer === 'function' && entry.size > 0) {
              const buffer = await entry.arrayBuffer();
              files.push({
                name: entry.name || `shared-file-${files.length + 1}`,
                type: entry.type || 'application/octet-stream',
                size: entry.size,
                data: buffer,
              });
            }
          }

          const payload: ShareTargetPayload = {
            id: `share-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            title,
            text,
            url: sharedUrl,
            files,
            receivedAt: Date.now(),
          };

          await set(SHARE_TARGET_IDB_KEY, payload);
        } catch (err) {
          console.error('Share target handling error:', err);
        }
        return Response.redirect(new URL('?shared=1', appScope).toString(), 303);
      })()
    );
  }
});

self.addEventListener('sync', (event: SwSyncEvent) => {
  if (event.tag === SYNC_TAG) {
    event.waitUntil(
      (async () => {
        const allClients = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        });
        for (const client of allClients) {
          client.postMessage({ type: 'DROPKEEP_FLUSH_OUTBOX' });
        }
      })()
    );
  }
});

self.addEventListener('message', (event: SwMessageEvent) => {
  if (event.data?.type === 'DROPKEEP_SHOW_NOTIFICATION' && self.registration?.showNotification) {
    const title = event.data.title || 'DropKeep Reminder';
    const body = event.data.body || '';
    const noteId = event.data.noteId;
    self.registration.showNotification(title, {
      body,
      tag: noteId ? `dropkeep-due-${noteId}` : 'dropkeep-due',
      data: {
        noteId,
        url: new URL(
          noteId ? `?filter=upcoming&noteId=${encodeURIComponent(noteId)}` : '?filter=upcoming',
          self.registration?.scope || new URL('./', self.location.href).href
        ).toString(),
      },
    }).catch(() => undefined);
  }
});

self.addEventListener('notificationclick', (event: SwNotificationEvent) => {
  event.notification?.close();
  const noteId = event.notification?.data?.noteId;
  const targetUrl = event.notification?.data?.url || new URL(
    '?filter=upcoming',
    self.registration?.scope || new URL('./', self.location.href).href
  ).toString();

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      if (allClients.length > 0) {
        const client = allClients[0];
        if (typeof client.focus === 'function') {
          await client.focus().catch(() => undefined);
        }
        client.postMessage({ type: 'DROPKEEP_OPEN_REMINDER', noteId });
        return;
      }
      if (typeof self.clients.openWindow === 'function') {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});
