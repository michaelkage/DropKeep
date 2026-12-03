import { clientsClaim } from 'workbox-core';
import { cleanupOutdatedCaches, precacheAndRoute, type PrecacheEntry } from 'workbox-precaching';
import { set } from 'idb-keyval';

export const SHARE_TARGET_IDB_KEY = 'dropkeep-pending-share-target';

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

declare const self: {
  __WB_MANIFEST: Array<PrecacheEntry | string>;
  skipWaiting(): Promise<void>;
  addEventListener(type: 'fetch', listener: (event: SwFetchEvent) => void): void;
  addEventListener(type: string, listener: (event: Event) => void): void;
};

self.skipWaiting();
clientsClaim();

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

self.addEventListener('fetch', (event: SwFetchEvent) => {
  const url = new URL(event.request.url);
  if (url.pathname === '/share-target' && event.request.method === 'POST') {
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
        return Response.redirect('/?shared=1', 303);
      })()
    );
  }
});
