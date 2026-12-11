export type NoteColor = 'default' | 'amber' | 'emerald' | 'sky' | 'violet' | 'rose' | 'slate';

export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  localBlobKey?: string;
  driveFileId?: string;
  extractedText?: string;
  caption?: string;
  isEncrypted?: boolean;
  createdAt: number;
}

export type VersionReason =
  | 'manual'
  | 'merge'
  | 'ai-format'
  | 'ai-clean'
  | 'smart-organize'
  | 'restore';

export interface NoteVersion {
  id: string;
  title: string;
  content: string;
  timestamp: number;
  reason: VersionReason;
}

export interface EncryptedPayload {
  version: 1;
  iv: string;
  salt: string;
  ciphertext: string;
}

export type NoteRecurrence = 'none' | 'daily' | 'weekdays' | 'weekly' | 'monthly';

export interface TranscriptSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  folder: string;
  tags: string[];
  color: NoteColor;
  isPinned: boolean;
  isArchived: boolean;
  isLocked: boolean;
  isEncrypted?: boolean;
  /** Never serialize this note into a cloud sync payload. */
  isLocalOnly?: boolean;
  /** Optional custom CSS-compatible background token or hex color. */
  background?: string;
  /** Reusable template identifier, when instantiated from a template. */
  templateId?: string;
  /** Location metadata only; geofence monitoring requires explicit platform permission. */
  reminderLocation?: { latitude: number; longitude: number; radiusMeters: number; label?: string };
  /** Timestamp of the last location-triggered reminder; prevents repeated alerts while nearby. */
  locationRemindedAt?: number;
  /** Timestamp-aligned voice transcript segments. */
  transcriptSegments?: TranscriptSegment[];
  encryptedPayload?: EncryptedPayload;
  attachments: Attachment[];
  relatedNoteIds: string[];
  history: NoteVersion[];
  historyCount?: number;
  embedding?: number[];
  embeddingTextHash?: string;
  takeoutSourceHash?: string;
  dueAt?: number | null;
  recurrence?: NoteRecurrence;
  remindedAt?: number;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
}

export interface FolderItem {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  deletedAt?: number | null;
}

export interface SavedSmartView {
  id: string;
  name: string;
  query: string;
  filterType?: 'all' | 'upcoming' | 'folder' | 'tag' | 'archived' | 'trash';
  filterValue?: string;
  typeFilter?: 'all' | 'checklists' | 'locked' | 'attachments';
  createdAt: number;
}

export interface QuarantinedRecord {
  id: string;
  entity: 'note' | 'folder';
  reason: string;
  rawPreview: string;
  quarantinedAt: number;
}

export interface AppSettings {
  autoRunFormatOnAppend: boolean;
  autoSortOnCapture: boolean;
  folderSort: 'alpha' | 'count' | 'recent';
  noteSort: 'updated' | 'created' | 'title' | 'folder';
  viewMode: 'grid' | 'list';
  proxyPin: string;
  customGisClientId: string;
  theme: 'light' | 'dark' | 'system';
  lastSyncedAt?: number;
  lastSyncedSnapshotHash?: string;
  lastRemoteModifiedTime?: string;
  vaultSalt?: string;
  vaultVerifier?: EncryptedPayload;
  autoLockMinutes?: 0 | 5 | 15 | 60;
  trashRetentionDays?: 0 | 7 | 30 | 90;
  savedViews?: SavedSmartView[];
  readerFontScale?: 'compact' | 'default' | 'large';
  readerMeasure?: 'comfortable' | 'wide';
}

export interface AiClarificationOption {
  id: string;
  label: string;
  action: 'keep' | 'apply_change' | 'delete';
  replacementText?: string;
}

export interface AiClarificationQuestion {
  id: string;
  kind: 'delete' | 'change' | 'merge';
  targetSnippet: string;
  question: string;
  reason: string;
  options: AiClarificationOption[];
  recommendedOptionId?: string;
}

export interface AiSuggestedAddition {
  id: string;
  category: 'missing-detail' | 'next-step' | 'reference' | 'checklist' | 'warning';
  title: string;
  contentToAdd: string;
  reason: string;
}

export interface FormatNoteResult {
  title: string;
  formattedContent: string;
  suggestedFolder: string;
  suggestedTags: string[];
  summary: string;
  clarificationQuestions?: AiClarificationQuestion[];
  suggestedAdditions?: AiSuggestedAddition[];
}

export interface AutoCleanProposal {
  noteId: string;
  originalTitle: string;
  originalContent: string;
  originalFolder: string;
  originalTags: string[];
  cleanedTitle: string;
  cleanedContent: string;
  suggestedFolder: string;
  suggestedTags: string[];
  summary: string;
  clarificationQuestions: AiClarificationQuestion[];
  suggestedAdditions: AiSuggestedAddition[];
}

export interface AutoCleanResolution {
  noteId: string;
  applyClean: boolean;
  finalTitle: string;
  finalContent: string;
  finalFolder: string;
  finalTags: string[];
}

export interface FolderMoveProposal {
  noteId: string;
  suggestedFolder: string;
  suggestedTags: string[];
  reason: string;
  isLocked: boolean;
}

export interface MergeProposal {
  targetNoteId: string;
  sourceNoteIds: string[];
  mergedTitle: string;
  mergedContent: string;
  reason: string;
}

export interface LinkProposal {
  noteIdA: string;
  noteIdB: string;
  reason: string;
}

export interface SmartOrganizePlan {
  folderMoves: FolderMoveProposal[];
  mergeProposals: MergeProposal[];
  linkProposals: LinkProposal[];
}

export interface DuplicateMatch {
  note: Note;
  score: number;
  tier: 'exact-url' | 'lexical' | 'semantic';
  matchedUrls?: string[];
}

export interface ShareTargetPayload {
  id: string;
  title: string;
  text: string;
  url: string;
  files: Array<{
    name: string;
    type: string;
    size: number;
    data: ArrayBuffer;
  }>;
  receivedAt: number;
}

export interface SyncConflictRecord {
  id: string;
  noteId: string;
  noteTitle: string;
  winnerSide?: 'local' | 'remote';
  winnerUpdatedAt: number;
  winnerContent?: string;
  winnerFolder?: string;
  winnerTags?: string[];
  loserUpdatedAt: number;
  loserTitle?: string;
  loserContent?: string;
  loserFolder?: string;
  loserTags?: string[];
  loserContentPreview: string;
  detectedAt: number;
  resolved?: boolean;
}

export interface SyncOutboxItem {
  id: string;
  type: 'sync-workspace' | 'delete-drive-file' | 'upload-attachment';
  driveFileId?: string;
  noteId?: string;
  attachmentId?: string;
  blobKey?: string;
  fileName?: string;
  attempts: number;
  nextRetryAt: number;
  lastError?: string;
  createdAt: number;
}

export interface OfflineAiTask {
  id: string;
  kind: 'auto-sort' | 'embed' | 'ocr' | 'transcribe';
  noteId: string;
  attachmentId?: string;
  createdAt: number;
  attempts: number;
  lastError?: string;
}

export interface StorageDiagnostics {
  quotaBytes: number | null;
  usageBytes: number | null;
  noteCount: number;
  blobCount: number;
  orphanBlobKeys: string[];
  expiredTombstoneCount: number;
}

export interface VaultRecoveryBundle {
  app: 'DropKeep';
  version: 1;
  createdAt: string;
  recoveryKeyHint: string;
  vaultSalt: string;
  wrappedPassphrase: EncryptedPayload;
}

export interface BackfillCheckpoint {
  done: number;
  total: number;
  lastNoteId?: string;
  updatedAt: number;
}

export interface AttachmentExtractionResult {
  extractedText: string;
  caption: string;
  suggestedTags: string[];
  suggestedFolder: string;
}
