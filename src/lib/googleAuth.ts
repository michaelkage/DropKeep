import { initializeApp, getApps } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';

const app = getApps().length > 0 ? getApps()[0] : initializeApp(firebaseConfig);
const auth = getAuth(app);

const provider = new GoogleAuthProvider();
provider.addScope(DRIVE_SCOPE);

// Strictly in-memory OAuth access token cache (never stored in localStorage/sessionStorage)
let cachedAccessToken: string | null = null;
let cachedTokenExpiresAt = 0;
let isSigningIn = false;

export interface GoogleSessionUser {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoURL: string | null;
}

interface GisTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
}

interface GisNamespace {
  accounts?: {
    oauth2?: {
      initTokenClient: (config: {
        client_id: string;
        scope: string;
        prompt?: string;
        callback: (resp: GisTokenResponse) => void;
      }) => {
        requestAccessToken: (overrideConfig?: { prompt?: string }) => void;
      };
    };
  };
}

function toSessionUser(user: User): GoogleSessionUser {
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
    photoURL: user.photoURL,
  };
}

export function initGoogleAuth(
  onAuthenticated: (user: GoogleSessionUser, token: string | null) => void,
  onSignedOut: () => void
): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (user) {
      if (!isSigningIn && (!cachedAccessToken || Date.now() >= cachedTokenExpiresAt)) {
        cachedAccessToken = null;
      }
      onAuthenticated(toSessionUser(user), getCachedAccessToken());
    } else {
      cachedAccessToken = null;
      cachedTokenExpiresAt = 0;
      onSignedOut();
    }
  });
}

export function getCachedAccessToken(): string | null {
  if (!cachedAccessToken) return null;
  if (cachedTokenExpiresAt && Date.now() >= cachedTokenExpiresAt - 30_000) {
    return null;
  }
  return cachedAccessToken;
}

export async function signInWithGoogleDrive(): Promise<{
  user: GoogleSessionUser;
  accessToken: string;
}> {
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Google Drive permission token was not returned.');
    }
    cachedAccessToken = credential.accessToken;
    cachedTokenExpiresAt = Date.now() + 55 * 60 * 1000;
    return {
      user: toSessionUser(result.user),
      accessToken: cachedAccessToken,
    };
  } finally {
    isSigningIn = false;
  }
}

export async function refreshTokenWithGis(customClientId?: string): Promise<string> {
  const gis = (window as unknown as { google?: GisNamespace }).google;
  const clientId = customClientId?.trim() || firebaseConfig.oAuthClientId;

  if (!gis?.accounts?.oauth2 || !clientId) {
    // Fall back to Firebase popup re-auth if GIS library is unavailable
    const res = await signInWithGoogleDrive();
    return res.accessToken;
  }

  return new Promise<string>((resolve, reject) => {
    try {
      const tokenClient = gis.accounts!.oauth2!.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (resp.error || !resp.access_token) {
            reject(new Error(resp.error || 'Failed to refresh Google Drive token.'));
            return;
          }
          cachedAccessToken = resp.access_token;
          const expiresInSec = Number(resp.expires_in || 3300);
          cachedTokenExpiresAt = Date.now() + expiresInSec * 1000;
          resolve(resp.access_token);
        },
      });
      tokenClient.requestAccessToken({ prompt: '' });
    } catch (err) {
      reject(err instanceof Error ? err : new Error('GIS token request failed.'));
    }
  });
}

export async function signOutGoogle(): Promise<void> {
  cachedAccessToken = null;
  cachedTokenExpiresAt = 0;
  await signOut(auth);
}
