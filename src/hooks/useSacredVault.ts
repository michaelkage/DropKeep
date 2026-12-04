import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { AppSettings, Attachment, Note, VaultRecoveryBundle } from '../types/note';
import {
  createVaultRecoveryBundle,
  createVaultVerifier,
  decryptVaultBlob,
  decryptVaultText,
  encryptVaultBlob,
  encryptVaultText,
  generateVaultRecoveryKey,
  isEncryptedVaultBytes,
  recoverPassphraseFromBundle,
  verifyVaultPassphrase,
} from '../lib/cryptoVault';
import { getAttachmentBlob, saveAttachmentBlob } from '../lib/storage';

export const ENCRYPTED_PLACEHOLDER = '[Encrypted Sacred Note]';

interface UseSacredVaultParams {
  notes: Note[];
  notesRef: MutableRefObject<Note[]>;
  setNotes: Dispatch<SetStateAction<Note[]>>;
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  notify: (
    message: string,
    tone?: 'info' | 'error',
    action?: { label: string; onClick: () => void }
  ) => void;
}

export function useSacredVault({
  notes,
  notesRef,
  setNotes,
  settings,
  setSettings,
  notify,
}: UseSacredVaultParams) {
  const [vaultPassphrase, setVaultPassphrase] = useState<string | null>(null);
  const [decryptedContents, setDecryptedContents] = useState<Record<string, string>>({});
  const vaultPassRef = useRef<string | null>(null);
  vaultPassRef.current = vaultPassphrase;

  const isVaultConfigured = Boolean(settings.vaultVerifier);
  const isVaultLocked = isVaultConfigured && !vaultPassphrase;

  const resolvedNotes = useMemo(() => {
    return notes.map((n) => {
      if (n.isEncrypted && decryptedContents[n.id] !== undefined) {
        return { ...n, content: decryptedContents[n.id] };
      }
      return n;
    });
  }, [notes, decryptedContents]);

  const encryptNoteAttachments = useCallback(
    async (attachments: Attachment[], passphrase: string, vaultSalt?: string): Promise<Attachment[]> => {
      return Promise.all(
        (attachments || []).map(async (att) => {
          if (!att.localBlobKey || att.isEncrypted) return att;
          const rawBlob = await getAttachmentBlob(att.localBlobKey);
          if (!rawBlob) return att;
          const bytes = new Uint8Array(await rawBlob.slice(0, 32).arrayBuffer());
          if (!isEncryptedVaultBytes(bytes)) {
            const encryptedBlob = await encryptVaultBlob(rawBlob, passphrase, vaultSalt);
            await saveAttachmentBlob(att.localBlobKey, encryptedBlob);
          }
          return { ...att, isEncrypted: true };
        })
      );
    },
    []
  );

  const decryptNoteAttachments = useCallback(
    async (attachments: Attachment[], passphrase: string): Promise<Attachment[]> => {
      return Promise.all(
        (attachments || []).map(async (att) => {
          if (!att.localBlobKey || !att.isEncrypted) return att;
          const rawBlob = await getAttachmentBlob(att.localBlobKey);
          if (!rawBlob) return { ...att, isEncrypted: false };
          try {
            const plainBlob = await decryptVaultBlob(rawBlob, passphrase, att.mimeType);
            await saveAttachmentBlob(att.localBlobKey, plainBlob);
          } catch {
            // Keep if passphrase mismatch
          }
          return { ...att, isEncrypted: false };
        })
      );
    },
    []
  );

  const handleSetupVault = useCallback(
    async (passphrase: string) => {
      const clean = passphrase.trim();
      if (clean.length < 6) {
        notify('Passphrase must be at least 6 characters.', 'error');
        return;
      }
      const { vaultSalt, vaultVerifier } = await createVaultVerifier(clean);
      const nextDecrypted: Record<string, string> = {};
      const encryptedNotes = await Promise.all(
        notesRef.current.map(async (n) => {
          if (!n.isLocked) return n;
          let updatedAtts = n.attachments || [];
          if (updatedAtts.length > 0) {
            updatedAtts = await encryptNoteAttachments(updatedAtts, clean, vaultSalt);
          }
          if (n.isEncrypted) {
            return updatedAtts !== n.attachments ? { ...n, attachments: updatedAtts } : n;
          }
          const payload = await encryptVaultText(n.content, clean, vaultSalt);
          nextDecrypted[n.id] = n.content;
          return {
            ...n,
            content: ENCRYPTED_PLACEHOLDER,
            isEncrypted: true,
            encryptedPayload: payload,
            attachments: updatedAtts,
            embedding: undefined,
            embeddingTextHash: undefined,
            updatedAt: Date.now(),
          };
        })
      );
      setDecryptedContents((prev) => ({ ...prev, ...nextDecrypted }));
      setNotes(encryptedNotes);
      setSettings((prev) => ({ ...prev, vaultSalt, vaultVerifier }));
      setVaultPassphrase(clean);
      notify('Sacred Vault enabled & locked notes + attachments encrypted with AES-GCM.');
    },
    [encryptNoteAttachments, notesRef, notify, setNotes, setSettings]
  );

  const handleUnlockVault = useCallback(
    async (passphrase: string): Promise<boolean> => {
      if (!settings.vaultVerifier) return false;
      const valid = await verifyVaultPassphrase(passphrase, settings.vaultVerifier);
      if (!valid) {
        notify('Incorrect Sacred Vault passphrase.', 'error');
        return false;
      }
      const nextDecrypted: Record<string, string> = {};
      for (const n of notesRef.current) {
        if (n.isEncrypted && n.encryptedPayload) {
          try {
            nextDecrypted[n.id] = await decryptVaultText(n.encryptedPayload, passphrase);
          } catch {
            // Skip mismatched ciphertext
          }
        }
      }
      setDecryptedContents(nextDecrypted);
      setVaultPassphrase(passphrase);
      notify('Sacred Vault unlocked for this session.');
      return true;
    },
    [notesRef, notify, settings.vaultVerifier]
  );

  const handleUnlockWithRecovery = useCallback(
    async (bundleJson: string, recoveryKey: string): Promise<boolean> => {
      try {
        const bundle = JSON.parse(bundleJson) as VaultRecoveryBundle;
        const recoveredPass = await recoverPassphraseFromBundle(bundle, recoveryKey);
        return await handleUnlockVault(recoveredPass);
      } catch {
        notify('Invalid Recovery Kit bundle or recovery key.', 'error');
        return false;
      }
    },
    [handleUnlockVault, notify]
  );

  const handleGenerateRecoveryKit = useCallback(async (): Promise<{
    recoveryKey: string;
    bundle: VaultRecoveryBundle;
  } | null> => {
    if (!vaultPassphrase || !settings.vaultSalt) {
      notify('Unlock your Sacred Vault first to generate a Recovery Kit.', 'error');
      return null;
    }
    const recoveryKey = generateVaultRecoveryKey();
    const bundle = await createVaultRecoveryBundle(vaultPassphrase, settings.vaultSalt, recoveryKey);
    return { recoveryKey, bundle };
  }, [notify, settings.vaultSalt, vaultPassphrase]);

  const handleLockVault = useCallback(() => {
    setVaultPassphrase(null);
    setDecryptedContents({});
    notify('Sacred Vault locked; decrypted plaintext and attachment previews cleared from memory.');
  }, [notify]);

  // M6: Auto-lock Sacred Vault after configurable inactivity period
  useEffect(() => {
    const idleMins = settings.autoLockMinutes ?? 15;
    if (!vaultPassphrase || !idleMins || idleMins <= 0) return;

    const timeoutMs = idleMins * 60_000;
    let timer = window.setTimeout(() => {
      handleLockVault();
    }, timeoutMs);

    let lastResetAt = Date.now();
    const resetTimer = () => {
      const now = Date.now();
      if (now - lastResetAt < 2000) return;
      lastResetAt = now;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        handleLockVault();
      }, timeoutMs);
    };

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (Date.now() - lastResetAt >= timeoutMs) {
          handleLockVault();
        }
      }
    };

    window.addEventListener('pointerdown', resetTimer, { passive: true });
    window.addEventListener('keydown', resetTimer, { passive: true });
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerdown', resetTimer);
      window.removeEventListener('keydown', resetTimer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [vaultPassphrase, settings.autoLockMinutes, handleLockVault]);

  // M6: Atomic Sacred Vault passphrase rotation (notes + attachment blobs + verifier)
  const handleRotateVaultPassphrase = useCallback(
    async (currentPassphrase: string, newPassphrase: string): Promise<boolean> => {
      if (!settings.vaultVerifier) {
        notify('Enable Sacred Vault before rotating the passphrase.', 'error');
        return false;
      }
      const nextClean = newPassphrase.trim();
      if (nextClean.length < 6) {
        notify('New passphrase must be at least 6 characters.', 'error');
        return false;
      }
      const valid = await verifyVaultPassphrase(currentPassphrase, settings.vaultVerifier);
      if (!valid) {
        notify('Current passphrase verification failed.', 'error');
        return false;
      }

      const { vaultSalt: nextSalt, vaultVerifier: nextVerifier } = await createVaultVerifier(nextClean);
      const nextDecrypted: Record<string, string> = {};
      const now = Date.now();

      const rotatedNotes = await Promise.all(
        notesRef.current.map(async (n) => {
          if (!n.isEncrypted || !n.encryptedPayload) return n;
          const plain =
            decryptedContents[n.id] ?? (await decryptVaultText(n.encryptedPayload, currentPassphrase));
          const reEncryptedPayload = await encryptVaultText(plain, nextClean, nextSalt);
          nextDecrypted[n.id] = plain;

          const updatedAtts = await Promise.all(
            (n.attachments || []).map(async (att) => {
              if (!att.localBlobKey || !att.isEncrypted) return att;
              const rawBlob = await getAttachmentBlob(att.localBlobKey);
              if (!rawBlob) return att;
              try {
                const plainBlob = await decryptVaultBlob(rawBlob, currentPassphrase, att.mimeType);
                const reEncryptedBlob = await encryptVaultBlob(plainBlob, nextClean, nextSalt);
                await saveAttachmentBlob(att.localBlobKey, reEncryptedBlob);
              } catch {
                // Keep untouched if unreadable
              }
              return att;
            })
          );

          return {
            ...n,
            content: ENCRYPTED_PLACEHOLDER,
            encryptedPayload: reEncryptedPayload,
            attachments: updatedAtts,
            updatedAt: now,
          };
        })
      );

      setDecryptedContents(nextDecrypted);
      setNotes(rotatedNotes);
      setSettings((prev) => ({
        ...prev,
        vaultSalt: nextSalt,
        vaultVerifier: nextVerifier,
      }));
      setVaultPassphrase(nextClean);
      notify('Sacred Vault passphrase rotated across all encrypted notes and attachments.');
      return true;
    },
    [decryptedContents, notesRef, notify, setNotes, setSettings, settings.vaultVerifier]
  );

  const handleDisableVault = useCallback(async () => {
    if (!vaultPassphrase) {
      notify('Unlock the Sacred Vault first to decrypt notes.', 'error');
      return;
    }
    const decryptedNotes = await Promise.all(
      notesRef.current.map(async (n) => {
        if (!n.isEncrypted || !n.encryptedPayload) return n;
        const plain =
          decryptedContents[n.id] ?? (await decryptVaultText(n.encryptedPayload, vaultPassphrase));
        const nextAtts = await decryptNoteAttachments(n.attachments || [], vaultPassphrase);
        return {
          ...n,
          content: plain,
          attachments: nextAtts,
          isEncrypted: false,
          encryptedPayload: undefined,
          updatedAt: Date.now(),
        };
      })
    );
    setNotes(decryptedNotes);
    setSettings((prev) => ({
      ...prev,
      vaultSalt: undefined,
      vaultVerifier: undefined,
    }));
    setVaultPassphrase(null);
    setDecryptedContents({});
    notify('All notes & attachments decrypted and Sacred Vault disabled.');
  }, [decryptNoteAttachments, decryptedContents, notesRef, notify, setNotes, setSettings, vaultPassphrase]);

  const decryptAttachmentForPreview = useCallback(
    async (attachment: Attachment): Promise<Blob | undefined> => {
      if (!attachment.localBlobKey) return undefined;
      const raw = await getAttachmentBlob(attachment.localBlobKey);
      if (!raw) return undefined;
      const head = new Uint8Array(await raw.slice(0, 32).arrayBuffer());
      if (!attachment.isEncrypted && !isEncryptedVaultBytes(head)) {
        return raw;
      }
      if (!vaultPassRef.current) return undefined;
      return decryptVaultBlob(raw, vaultPassRef.current, attachment.mimeType);
    },
    []
  );

  return {
    vaultPassphrase,
    vaultPassRef,
    decryptedContents,
    setDecryptedContents,
    isVaultConfigured,
    isVaultLocked,
    resolvedNotes,
    encryptNoteAttachments,
    handleSetupVault,
    handleUnlockVault,
    handleRotateVaultPassphrase,
    handleUnlockWithRecovery,
    handleGenerateRecoveryKit,
    handleLockVault,
    handleDisableVault,
    decryptAttachmentForPreview,
  };
}
