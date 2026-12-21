import type { CredentialExpiration } from '../credentials/expiration.js';

export const ENGINE_VERSION = 'legacy-v1-migration/1.1.0';

export type IssueSeverity = 'blocking' | 'review' | 'info';

/**
 * Validation/reconciliation finding. `subject` is always a safe reference
 * (credential id, template id, snapshot path, array index, or opaque hash) and
 * never a recipient name or email address.
 */
export type MigrationIssue = {
  code: string;
  severity: IssueSeverity;
  subject: string;
  detail?: string;
};

export type JsonRecord = Record<string, unknown>;

export type SourceLabel = 'synthetic' | 'authorized_snapshot';

export type AssetBucketName = 'public-assets' | 'private-assets';

export type PlannedAsset = {
  id: string;
  bucket: AssetBucketName;
  objectPath: string;
  mimeType: string;
  byteSize: number;
  contentHash: string;
  /** Snapshot path the bytes are read from. */
  sourcePath: string;
  /** Every V1 reference string that resolves to this asset (paths, not PII). */
  legacyReferences: string[];
  originalFilename: string;
};

export type PlannedLayout = {
  id: string;
  name: string;
  config: JsonRecord;
  configHash: string;
  backgroundAssetId: string | null;
};

export type PlannedVersion = {
  id: string;
  templateId: string;
  contentHash: string;
  /** Deterministic order used to assign version numbers for new rows. */
  order: number;
  snapshot: JsonRecord;
  artworkAssetId: string | null;
  certificateLayoutId: string | null;
  publishedAt: string;
};

export type PlannedTemplate = {
  id: string;
  title: string;
  status: 'published' | 'archived';
  origin: 'catalog' | 'retired_reference' | 'untemplated';
  currentVersionId: string | null;
  versions: PlannedVersion[];
};

export type PlannedRecipient = {
  id: string;
  /** Opaque key (hash); never contains email or name. */
  sourceKey: string;
  displayName: string;
  emailOriginal: string | null;
  emailNormalized: string | null;
};

export type PlannedArtifact = {
  kind: 'details_json' | 'open_badge_json' | 'credential_json';
  content: JsonRecord;
  /** SHA-256 of the exact V1 file bytes (`JSON.stringify(content, null, 2) + "\n"`). */
  contentHash: string;
};

export type PlannedCredential = {
  id: string;
  slug: string;
  collection: 'active' | 'deleted';
  recipientId: string;
  recipientSnapshot: JsonRecord;
  templateId: string;
  templateVersionId: string;
  templateSnapshot: JsonRecord;
  status: 'valid' | 'revoked' | 'invalid' | 'identifier_reserved';
  neverExpires: boolean;
  /** Typed expiration (Phase 5). `neverExpires` is derived: kind === 'none'. */
  expiration: CredentialExpiration;
  issuanceSource: 'admin' | 'public' | 'bulk' | null;
  verificationHash: string | null;
  issueDate: string;
  issuedAt: string;
  publicPath: string;
  deletedAt: string | null;
  legacyRecord: JsonRecord;
  /** Canonical hash of the original V1 record (reconstruction target). */
  sourceHash: string;
  artifacts: PlannedArtifact[];
};

export type PlannedSetting = {
  key: string;
  value: unknown;
};

export type PlannedArchive = {
  category: string;
  objectPath: string;
  mimeType: 'application/json' | 'text/plain';
  byteSize: number;
  contentHash: string;
  /** Built lazily at apply time from the verified snapshot. */
  part: number;
  totalParts: number;
  assetId: string;
};

export type BlockedRecord = {
  kind: 'credential' | 'template' | 'asset';
  sourceKey: string;
  codes: string[];
};

export type PlanCounts = Record<string, number>;

export type MigrationPlan = {
  planFormat: 1;
  engineVersion: string;
  manifestHash: string;
  sourceLabel: SourceLabel;
  syntheticNamespace: string | null;
  assets: PlannedAsset[];
  layouts: PlannedLayout[];
  templates: PlannedTemplate[];
  recipients: PlannedRecipient[];
  credentials: PlannedCredential[];
  settings: PlannedSetting[];
  archives: PlannedArchive[];
  blocked: BlockedRecord[];
  issues: MigrationIssue[];
  counts: PlanCounts;
  planHash: string;
};
