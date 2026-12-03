export type NoteColor = 'default' | 'amber' | 'emerald' | 'sky' | 'violet' | 'rose' | 'slate';

export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  localBlobKey?: string;
  driveFileId?: string;
  createdAt: number;
}

export type VersionReason = 'manual' | 'merge' | 'ai-format' | 'smart-organize' | 'restore';

export interface NoteVersion {
  id: string;
  title: string;
  content: string;
  timestamp: number;
  reason: VersionReason;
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
  attachments: Attachment[];
  relatedNoteIds: string[];
  history: NoteVersion[];
  embedding?: number[];
  embeddingTextHash?: string;
  takeoutSourceHash?: string;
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
}

export interface FormatNoteResult {
  title: string;
  formattedContent: string;
  suggestedFolder: string;
  suggestedTags: string[];
  summary: string;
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
