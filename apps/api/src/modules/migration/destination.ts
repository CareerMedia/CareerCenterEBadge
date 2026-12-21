import { hashCanonical, sha256Hex } from './canonical.js';
import { MigrationError } from './errors.js';
import type { AssetBucketName, JsonRecord } from './types.js';

export type RunStatus =
  'running' | 'interrupted' | 'failed' | 'completed' | 'completed_with_blocked_records';

export type RunRow = {
  id: string;
  status: RunStatus;
  planHash: string;
  manifestHash: string;
  engineVersion: string;
  sourceLabel: 'synthetic' | 'authorized_snapshot';
  syntheticNamespace: string | null;
  stage: string | null;
  attempt: number;
  summary: JsonRecord;
  errorCode: string | null;
  errorMessage: string | null;
  startedAt: string;
  finishedAt: string | null;
};

export type RecordOutcome = 'created' | 'already_present' | 'updated' | 'blocked' | 'failed';

export type RunRecord = {
  recordKind: string;
  sourceKey: string;
  destinationTable: string | null;
  destinationKey: string | null;
  sourceHash: string | null;
  outcome: RecordOutcome;
  detailCode: string | null;
};

export type AssetRow = {
  id: string;
  bucket: AssetBucketName;
  objectPath: string;
  mimeType: string;
  byteSize: number;
  contentHash: string | null;
  originalFilename: string | null;
};

export type LayoutRow = {
  id: string;
  name: string;
  config: JsonRecord;
  backgroundAssetId: string | null;
};

export type TemplateRow = {
  id: string;
  title: string;
  status: 'draft' | 'published' | 'archived';
  currentVersionId: string | null;
};

export type VersionRow = {
  id: string;
  templateId: string;
  versionNumber: number;
  isPublished: boolean;
  snapshot: JsonRecord;
  artworkAssetId: string | null;
  certificateLayoutId: string | null;
  publishedAt: string | null;
};

export type RecipientRow = {
  id: string;
  displayName: string;
  emailOriginal: string | null;
  emailNormalized: string | null;
};

export type CredentialRow = {
  id: string;
  slug: string;
  recipientId: string | null;
  recipientSnapshot: JsonRecord;
  templateId: string;
  templateVersionId: string;
  templateSnapshot: JsonRecord;
  status: string;
  neverExpires: boolean;
  issuanceSource: string | null;
  verificationHash: string | null;
  issueDate: string;
  issuedAt: string;
  publicPath: string;
  deletedAt: string | null;
  legacyRecord: JsonRecord | null;
};

export type ArtifactRow = {
  credentialId: string;
  kind: string;
  content: JsonRecord;
  contentHash: string | null;
};

export interface DestinationTx {
  getAssetByPath(bucket: AssetBucketName, objectPath: string): Promise<AssetRow | null>;
  insertAsset(row: AssetRow): Promise<void>;
  getLayout(id: string): Promise<LayoutRow | null>;
  insertLayout(row: LayoutRow): Promise<void>;
  getTemplate(id: string, forUpdate?: boolean): Promise<TemplateRow | null>;
  insertTemplate(row: TemplateRow): Promise<void>;
  updateTemplate(row: TemplateRow): Promise<void>;
  listVersions(templateId: string): Promise<VersionRow[]>;
  getVersion(id: string): Promise<VersionRow | null>;
  insertVersion(row: VersionRow): Promise<void>;
  getRecipient(id: string): Promise<RecipientRow | null>;
  insertRecipient(row: RecipientRow): Promise<void>;
  getCredential(id: string): Promise<CredentialRow | null>;
  getCredentialIdBySlug(slug: string): Promise<string | null>;
  insertCredential(row: CredentialRow): Promise<void>;
  markCredentialDeleted(id: string, deletedAt: string): Promise<void>;
  listArtifacts(credentialId: string): Promise<ArtifactRow[]>;
  insertArtifact(row: ArtifactRow): Promise<void>;
  getSetting(key: string): Promise<{ key: string; value: unknown } | null>;
  upsertSetting(key: string, value: unknown): Promise<void>;
  recordOutcome(runId: string, record: RunRecord): Promise<void>;
  /** True when a previous migration run wrote exactly this content (by hash) to the row. */
  wasWrittenByMigration(
    recordKind: string,
    destinationKey: string,
    sourceHash: string
  ): Promise<boolean>;
}

export interface MigrationDestination {
  readonly label: string;
  transaction<T>(fn: (tx: DestinationTx) => Promise<T>): Promise<T>;
  /** Read-only transaction; implementations must reject writes. */
  read<T>(fn: (tx: DestinationTx) => Promise<T>): Promise<T>;
  tryLock(planHash: string): Promise<boolean>;
  unlock(planHash: string): Promise<void>;
  getRunsForPlan(planHash: string): Promise<RunRow[]>;
  insertRun(row: RunRow): Promise<void>;
  updateRun(id: string, patch: Partial<RunRow>): Promise<void>;
  listRunRecords(runId: string): Promise<RunRecord[]>;
  getObject(bucket: AssetBucketName, objectPath: string): Promise<Buffer | null>;
  putObject(
    bucket: AssetBucketName,
    objectPath: string,
    bytes: Buffer,
    mimeType: string
  ): Promise<'created' | 'exists'>;
  close(): Promise<void>;
}

const clone = <T>(value: T): T =>
  value == null ? value : (JSON.parse(JSON.stringify(value)) as T);

/**
 * In-memory destination that mirrors the constraints the migration relies on
 * (unique keys, immutable credential identity/snapshots, immutable published
 * versions, all-or-nothing transactions). Used by offline tests only.
 */
export class MemoryDestination implements MigrationDestination {
  readonly label = 'memory';
  assets = new Map<string, AssetRow>();
  layouts = new Map<string, LayoutRow>();
  templates = new Map<string, TemplateRow>();
  versions = new Map<string, VersionRow>();
  recipients = new Map<string, RecipientRow>();
  credentials = new Map<string, CredentialRow>();
  artifacts = new Map<string, ArtifactRow>();
  settings = new Map<string, unknown>();
  runs = new Map<string, RunRow>();
  records = new Map<string, RunRecord & { runId: string }>();
  objects = new Map<string, { bytes: Buffer; mimeType: string }>();
  locks = new Set<string>();
  /** Fault injection for storage writes (tests). */
  failNextPut = false;

  private snapshotState() {
    return {
      assets: new Map([...this.assets].map(([k, v]) => [k, clone(v)])),
      layouts: new Map([...this.layouts].map(([k, v]) => [k, clone(v)])),
      templates: new Map([...this.templates].map(([k, v]) => [k, clone(v)])),
      versions: new Map([...this.versions].map(([k, v]) => [k, clone(v)])),
      recipients: new Map([...this.recipients].map(([k, v]) => [k, clone(v)])),
      credentials: new Map([...this.credentials].map(([k, v]) => [k, clone(v)])),
      artifacts: new Map([...this.artifacts].map(([k, v]) => [k, clone(v)])),
      settings: new Map([...this.settings].map(([k, v]) => [k, clone(v)])),
      records: new Map([...this.records].map(([k, v]) => [k, clone(v)]))
    };
  }

  async transaction<T>(fn: (tx: DestinationTx) => Promise<T>): Promise<T> {
    const saved = this.snapshotState();
    try {
      return await fn(this.tx());
    } catch (error) {
      Object.assign(this, saved);
      throw error;
    }
  }

  async read<T>(fn: (tx: DestinationTx) => Promise<T>): Promise<T> {
    const before = this.fingerprint();
    const result = await fn(this.tx());
    if (this.fingerprint() !== before) {
      throw new MigrationError('read_only_violation', 'Read-only transaction attempted a write.');
    }
    return result;
  }

  private tx(): DestinationTx {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    return {
      async getAssetByPath(bucket, objectPath) {
        return clone(
          [...self.assets.values()].find(
            (a) => a.bucket === bucket && a.objectPath === objectPath
          ) ?? null
        );
      },
      async insertAsset(row) {
        if (
          self.assets.has(row.id) ||
          [...self.assets.values()].some(
            (a) => a.bucket === row.bucket && a.objectPath === row.objectPath
          )
        ) {
          throw new MigrationError('unique_violation', 'assets unique violation');
        }
        self.assets.set(row.id, clone(row));
      },
      async getLayout(id) {
        return clone(self.layouts.get(id) ?? null);
      },
      async insertLayout(row) {
        if (self.layouts.has(row.id)) throw new MigrationError('unique_violation', 'layout exists');
        if (row.backgroundAssetId && !self.assets.has(row.backgroundAssetId)) {
          throw new MigrationError('fk_violation', 'layout background asset missing');
        }
        self.layouts.set(row.id, clone(row));
      },
      async getTemplate(id) {
        return clone(self.templates.get(id) ?? null);
      },
      async insertTemplate(row) {
        if (self.templates.has(row.id))
          throw new MigrationError('unique_violation', 'template exists');
        self.templates.set(row.id, clone(row));
      },
      async updateTemplate(row) {
        if (!self.templates.has(row.id)) throw new MigrationError('missing', 'template missing');
        if (row.currentVersionId && !self.versions.has(row.currentVersionId)) {
          throw new MigrationError('fk_violation', 'current version missing');
        }
        self.templates.set(row.id, clone(row));
      },
      async listVersions(templateId) {
        return clone([...self.versions.values()].filter((v) => v.templateId === templateId));
      },
      async getVersion(id) {
        return clone(self.versions.get(id) ?? null);
      },
      async insertVersion(row) {
        if (self.versions.has(row.id))
          throw new MigrationError('unique_violation', 'version exists');
        if (
          [...self.versions.values()].some(
            (v) => v.templateId === row.templateId && v.versionNumber === row.versionNumber
          )
        ) {
          throw new MigrationError('unique_violation', 'version number exists');
        }
        if (!self.templates.has(row.templateId))
          throw new MigrationError('fk_violation', 'template missing');
        if (row.artworkAssetId && !self.assets.has(row.artworkAssetId))
          throw new MigrationError('fk_violation', 'artwork missing');
        if (row.certificateLayoutId && !self.layouts.has(row.certificateLayoutId)) {
          throw new MigrationError('fk_violation', 'layout missing');
        }
        self.versions.set(row.id, clone(row));
      },
      async getRecipient(id) {
        return clone(self.recipients.get(id) ?? null);
      },
      async insertRecipient(row) {
        if (self.recipients.has(row.id))
          throw new MigrationError('unique_violation', 'recipient exists');
        self.recipients.set(row.id, clone(row));
      },
      async getCredential(id) {
        return clone(self.credentials.get(id) ?? null);
      },
      async getCredentialIdBySlug(slug) {
        return [...self.credentials.values()].find((c) => c.slug === slug)?.id ?? null;
      },
      async insertCredential(row) {
        if (
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(row.id) ||
          !/^[a-z0-9][a-z0-9-]*$/.test(row.slug) ||
          row.publicPath !== `/badges/${row.slug}/`
        ) {
          throw new MigrationError('check_violation', 'credentials id/slug/public_path constraint');
        }
        if (self.credentials.has(row.id))
          throw new MigrationError('unique_violation', 'credential exists');
        if ([...self.credentials.values()].some((c) => c.slug === row.slug)) {
          throw new MigrationError('unique_violation', 'slug exists');
        }
        if (!self.versions.has(row.templateVersionId))
          throw new MigrationError('fk_violation', 'version missing');
        if (row.recipientId && !self.recipients.has(row.recipientId))
          throw new MigrationError('fk_violation', 'recipient missing');
        const deletedOk =
          (row.deletedAt === null && row.status !== 'identifier_reserved') ||
          (row.deletedAt !== null && row.status === 'identifier_reserved');
        if (!deletedOk) throw new MigrationError('check_violation', 'credentials_deleted_status');
        self.credentials.set(row.id, clone(row));
      },
      async markCredentialDeleted(id, deletedAt) {
        const existing = self.credentials.get(id);
        if (!existing) throw new MigrationError('missing', 'credential missing');
        self.credentials.set(id, { ...existing, status: 'identifier_reserved', deletedAt });
      },
      async listArtifacts(credentialId) {
        return clone([...self.artifacts.values()].filter((a) => a.credentialId === credentialId));
      },
      async insertArtifact(row) {
        const key = `${row.credentialId}|${row.kind}`;
        if (self.artifacts.has(key))
          throw new MigrationError('unique_violation', 'artifact exists');
        if (!self.credentials.has(row.credentialId))
          throw new MigrationError('fk_violation', 'credential missing');
        self.artifacts.set(key, clone(row));
      },
      async getSetting(key) {
        return self.settings.has(key) ? { key, value: clone(self.settings.get(key)) } : null;
      },
      async upsertSetting(key, value) {
        if (
          !/^[a-z][a-z0-9_]*$/.test(key) ||
          /(password|secret|token|api_key|private|database_url|connection_string)/i.test(key)
        ) {
          throw new MigrationError('check_violation', 'app_settings_no_secret_keys');
        }
        self.settings.set(key, clone(value));
      },
      async recordOutcome(runId, record) {
        if (
          !/^[a-z][a-z_]*$/.test(record.recordKind) ||
          !/^[A-Za-z0-9._:/-]{1,256}$/.test(record.sourceKey)
        ) {
          throw new MigrationError('check_violation', 'legacy_migration_records key constraint');
        }
        self.records.set(`${runId}|${record.recordKind}|${record.sourceKey}`, { ...record, runId });
      },
      async wasWrittenByMigration(recordKind, destinationKey, sourceHash) {
        return [...self.records.values()].some(
          (r) =>
            r.recordKind === recordKind &&
            r.destinationKey === destinationKey &&
            r.sourceHash === sourceHash &&
            (r.outcome === 'created' || r.outcome === 'updated')
        );
      }
    };
  }

  async tryLock(planHash: string) {
    if (this.locks.has(planHash)) return false;
    this.locks.add(planHash);
    return true;
  }

  async unlock(planHash: string) {
    this.locks.delete(planHash);
  }

  async getRunsForPlan(planHash: string) {
    return clone([...this.runs.values()].filter((run) => run.planHash === planHash));
  }

  async insertRun(row: RunRow) {
    if (
      row.status === 'running' &&
      [...this.runs.values()].some((r) => r.planHash === row.planHash && r.status === 'running')
    ) {
      throw new MigrationError('unique_violation', 'one running run per plan');
    }
    this.runs.set(row.id, clone(row));
  }

  async updateRun(id: string, patch: Partial<RunRow>) {
    const existing = this.runs.get(id);
    if (!existing) throw new MigrationError('missing', 'run missing');
    this.runs.set(id, { ...existing, ...clone(patch) });
  }

  async listRunRecords(runId: string) {
    return [...this.records.values()]
      .filter((r) => r.runId === runId)
      .map(({ runId: _r, ...rest }) => {
        void _r;
        return clone(rest);
      });
  }

  async getObject(bucket: AssetBucketName, objectPath: string) {
    const found = this.objects.get(`${bucket}/${objectPath}`);
    return found ? Buffer.from(found.bytes) : null;
  }

  async putObject(bucket: AssetBucketName, objectPath: string, bytes: Buffer, mimeType: string) {
    if (this.failNextPut) {
      this.failNextPut = false;
      throw new MigrationError('storage_upload_failed', 'Injected storage failure.');
    }
    const key = `${bucket}/${objectPath}`;
    if (this.objects.has(key)) return 'exists' as const;
    this.objects.set(key, { bytes: Buffer.from(bytes), mimeType });
    return 'created' as const;
  }

  async close() {}

  /** Test helper: fingerprint of all business state (excludes run bookkeeping). */
  fingerprint(): string {
    const sorted = <T>(map: Map<string, T>) =>
      [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    return hashCanonical({
      assets: sorted(this.assets),
      layouts: sorted(this.layouts),
      templates: sorted(this.templates),
      versions: sorted(this.versions),
      recipients: sorted(this.recipients),
      credentials: sorted(this.credentials),
      artifacts: sorted(this.artifacts),
      settings: sorted(this.settings),
      objects: sorted(this.objects).map(([k, v]) => [k, sha256Hex(v.bytes)])
    });
  }
}
