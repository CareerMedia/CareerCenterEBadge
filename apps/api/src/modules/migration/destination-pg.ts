import type { TLSSocket } from 'node:tls';
import type pg from 'pg';
import type { AppConfig } from '../../../../../shared/src/index.js';
import {
  createServiceSupabaseClient,
  type ServiceSupabaseClient
} from '../../infra/supabase/clients.js';
import { sanitizeDbError } from '../../infra/supabase/errors.js';
import { createPgPool, type PgPool } from '../../infra/supabase/pool.js';
import { assertAllowedUpload, assertSafeObjectPath } from '../../infra/supabase/storage.js';
import type {
  ArtifactRow,
  AssetRow,
  CredentialRow,
  DestinationTx,
  LayoutRow,
  MigrationDestination,
  RecipientRow,
  RunRecord,
  RunRow,
  TemplateRow,
  VersionRow
} from './destination.js';
import type { CredentialExpiration } from '../credentials/expiration.js';
import { MigrationError } from './errors.js';
import type { AssetBucketName, JsonRecord } from './types.js';

type Q = Pick<pg.PoolClient, 'query'>;

const ISO = (column: string) =>
  `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

function lockKey(planHash: string): string {
  // Signed 64-bit advisory lock key derived from the plan hash.
  return BigInt.asIntN(64, BigInt(`0x${planHash.slice(0, 16)}`)).toString();
}

function txFor(client: Q): DestinationTx {
  return {
    async getAssetByPath(bucket, objectPath) {
      const r = await client.query(
        `select id, bucket, object_path, mime_type, byte_size, content_hash, original_filename
           from public.assets where bucket = $1 and object_path = $2`,
        [bucket, objectPath]
      );
      const row = r.rows[0];
      return row
        ? {
            id: row.id,
            bucket: row.bucket,
            objectPath: row.object_path,
            mimeType: row.mime_type,
            byteSize: Number(row.byte_size),
            contentHash: row.content_hash,
            originalFilename: row.original_filename
          }
        : null;
    },
    async insertAsset(row: AssetRow) {
      await client.query(
        `insert into public.assets (id, bucket, object_path, mime_type, byte_size, content_hash, original_filename)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [
          row.id,
          row.bucket,
          row.objectPath,
          row.mimeType,
          row.byteSize,
          row.contentHash,
          row.originalFilename
        ]
      );
    },
    async getLayout(id) {
      const r = await client.query(
        'select id, name, config, background_asset_id from public.certificate_layouts where id = $1',
        [id]
      );
      const row = r.rows[0];
      return row
        ? {
            id: row.id,
            name: row.name,
            config: row.config,
            backgroundAssetId: row.background_asset_id
          }
        : null;
    },
    async insertLayout(row: LayoutRow) {
      await client.query(
        'insert into public.certificate_layouts (id, name, config, background_asset_id) values ($1, $2, $3::jsonb, $4)',
        [row.id, row.name, JSON.stringify(row.config), row.backgroundAssetId]
      );
    },
    async getTemplate(id, forUpdate) {
      const r = await client.query(
        `select id, title, status, current_published_version_id from public.badge_templates where id = $1${forUpdate ? ' for update' : ''}`,
        [id]
      );
      const row = r.rows[0];
      return row
        ? {
            id: row.id,
            title: row.title,
            status: row.status,
            currentVersionId: row.current_published_version_id
          }
        : null;
    },
    async insertTemplate(row: TemplateRow) {
      await client.query(
        'insert into public.badge_templates (id, title, status, current_published_version_id) values ($1, $2, $3, $4)',
        [row.id, row.title, row.status, row.currentVersionId]
      );
    },
    async updateTemplate(row: TemplateRow) {
      await client.query(
        'update public.badge_templates set title = $2, status = $3, current_published_version_id = $4 where id = $1',
        [row.id, row.title, row.status, row.currentVersionId]
      );
    },
    async listVersions(templateId) {
      const r = await client.query(
        `select id, template_id, version_number, is_published, snapshot, artwork_asset_id, certificate_layout_id,
                ${ISO('published_at')} as published_at
           from public.badge_template_versions where template_id = $1 order by version_number`,
        [templateId]
      );
      return r.rows.map(mapVersion);
    },
    async getVersion(id) {
      const r = await client.query(
        `select id, template_id, version_number, is_published, snapshot, artwork_asset_id, certificate_layout_id,
                ${ISO('published_at')} as published_at
           from public.badge_template_versions where id = $1`,
        [id]
      );
      return r.rows[0] ? mapVersion(r.rows[0]) : null;
    },
    async insertVersion(row: VersionRow) {
      await client.query(
        `insert into public.badge_template_versions
           (id, template_id, version_number, is_published, snapshot, artwork_asset_id, certificate_layout_id, published_at)
         values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
        [
          row.id,
          row.templateId,
          row.versionNumber,
          row.isPublished,
          JSON.stringify(row.snapshot),
          row.artworkAssetId,
          row.certificateLayoutId,
          row.publishedAt
        ]
      );
    },
    async getRecipient(id) {
      const r = await client.query(
        'select id, display_name, email_original, email_normalized, row_version from public.recipients where id = $1',
        [id]
      );
      const row = r.rows[0];
      return row
        ? {
            id: row.id,
            displayName: row.display_name,
            emailOriginal: row.email_original,
            emailNormalized: row.email_normalized,
            rowVersion: Number(row.row_version)
          }
        : null;
    },
    async insertRecipient(row: RecipientRow) {
      await client.query(
        'insert into public.recipients (id, display_name, email_original, email_normalized) values ($1, $2, $3, $4)',
        [row.id, row.displayName, row.emailOriginal, row.emailNormalized]
      );
    },
    async getCredential(id) {
      const r = await client.query(
        `select id, slug, recipient_id, recipient_snapshot, template_id, template_version_id, template_snapshot,
                status, never_expires, issuance_source, verification_hash, issue_date::text as issue_date,
                ${ISO('issued_at')} as issued_at, public_path,
                case when deleted_at is null then null else ${ISO('deleted_at')} end as deleted_at,
                legacy_record, row_version, current_revision,
                case when c.current_revision = 0
                     then public.credential_effective_state(c) -> 'expiration'
                     else (select r.previous_state -> 'expiration' from public.credential_revisions r
                            where r.credential_id = c.id and r.revision_number = 1)
                end as base_expiration
           from public.credentials c where id = $1`,
        [id]
      );
      const row = r.rows[0];
      return row ? mapCredential(row) : null;
    },
    async getConflictResolution(recordKind, destinationKey) {
      const r = await client.query(
        `select decision, source_hash, destination_hash_after from public.legacy_conflict_resolutions
          where record_kind = $1 and destination_key = $2
          order by resolved_at desc, id desc limit 1`,
        [recordKind, destinationKey]
      );
      const row = r.rows[0];
      return row
        ? {
            decision: row.decision,
            sourceHash: row.source_hash,
            destinationHashAfter: row.destination_hash_after
          }
        : null;
    },
    async getPreservedArtifact(credentialId, kind, revision) {
      const r = await client.query(
        `select credential_id, artifact_kind, content, content_hash, origin, credential_revision
           from public.credential_artifact_revisions
          where credential_id = $1 and artifact_kind = $2 and credential_revision = $3`,
        [credentialId, kind, revision]
      );
      return r.rows[0] ? mapArtifact(r.rows[0]) : null;
    },
    async reserveIdentifier(credentialId, sourceReference) {
      const r = await client.query(
        `insert into public.credential_identifier_reservations (credential_id, reason, source_reference)
         values ($1, 'legacy_v1_unimportable', $2)
         on conflict do nothing`,
        [credentialId, sourceReference]
      );
      return r.rowCount ? 'created' : 'exists';
    },
    async isIdentifierReserved(credentialId) {
      const r = await client.query(
        'select 1 from public.credential_identifier_reservations where credential_id = $1',
        [credentialId]
      );
      return r.rows.length > 0;
    },
    async getCredentialIdBySlug(slug) {
      const r = await client.query('select id from public.credentials where slug = $1', [slug]);
      return r.rows[0]?.id ?? null;
    },
    async insertCredential(row: CredentialRow) {
      await client.query(
        `insert into public.credentials
           (id, slug, recipient_id, recipient_snapshot, template_id, template_version_id, template_snapshot,
            status, never_expires, issuance_source, verification_hash, issue_date, issued_at, public_path,
            deleted_at, legacy_record, expiration_kind, expires_on, expires_at, expiration_timezone,
            expiration_source)
         values ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, $9, $10, $11, $12::date, $13, $14, $15, $16::jsonb,
                 $17, $18::date, $19::timestamptz, $20, 'legacy_v1')`,
        [
          row.id,
          row.slug,
          row.recipientId,
          JSON.stringify(row.recipientSnapshot),
          row.templateId,
          row.templateVersionId,
          JSON.stringify(row.templateSnapshot),
          row.status,
          row.neverExpires,
          row.issuanceSource,
          row.verificationHash,
          row.issueDate,
          row.issuedAt,
          row.publicPath,
          row.deletedAt,
          row.legacyRecord ? JSON.stringify(row.legacyRecord) : null,
          row.expiration.kind,
          row.expiration.expiresOn,
          row.expiration.expiresAt,
          row.expiration.timezone
        ]
      );
    },
    async markCredentialDeleted(id, deletedAt) {
      await client.query(
        `update public.credentials set status = 'identifier_reserved', deleted_at = $2 where id = $1 and deleted_at is null`,
        [id, deletedAt]
      );
    },
    async listArtifacts(credentialId) {
      const r = await client.query(
        `select credential_id, artifact_kind, content, content_hash, origin, credential_revision
           from public.credential_artifacts where credential_id = $1`,
        [credentialId]
      );
      return r.rows.map(mapArtifact);
    },
    async insertArtifact(row: ArtifactRow) {
      await client.query(
        'insert into public.credential_artifacts (credential_id, artifact_kind, content, content_hash) values ($1, $2, $3::jsonb, $4)',
        [row.credentialId, row.kind, JSON.stringify(row.content), row.contentHash]
      );
    },
    async getSetting(key) {
      const r = await client.query('select key, value from public.app_settings where key = $1', [
        key
      ]);
      return r.rows[0] ? { key: r.rows[0].key, value: r.rows[0].value } : null;
    },
    async upsertSetting(key, value) {
      await client.query(
        `insert into public.app_settings (key, value) values ($1, $2::jsonb)
         on conflict (key) do update set value = excluded.value`,
        [key, JSON.stringify(value)]
      );
    },
    async wasWrittenByMigration(recordKind: string, destinationKey: string, sourceHash: string) {
      const r = await client.query(
        `select 1 from public.legacy_migration_records
          where record_kind = $1 and destination_key = $2 and source_hash = $3
            and outcome in ('created', 'updated')
          limit 1`,
        [recordKind, destinationKey, sourceHash]
      );
      return r.rows.length > 0;
    },
    async recordOutcome(runId: string, record: RunRecord) {
      await client.query(
        `insert into public.legacy_migration_records
           (run_id, record_kind, source_key, destination_table, destination_key, source_hash, outcome, detail_code)
         values ($1, $2, $3, $4, $5, $6, $7, $8)
         on conflict (run_id, record_kind, source_key) do update
           set destination_table = excluded.destination_table,
               destination_key = excluded.destination_key,
               source_hash = excluded.source_hash,
               outcome = excluded.outcome,
               detail_code = excluded.detail_code,
               recorded_at = now()`,
        [
          runId,
          record.recordKind,
          record.sourceKey,
          record.destinationTable,
          record.destinationKey,
          record.sourceHash,
          record.outcome,
          record.detailCode
        ]
      );
    }
  };
}

function mapVersion(row: Record<string, unknown>): VersionRow {
  return {
    id: String(row.id),
    templateId: String(row.template_id),
    versionNumber: Number(row.version_number),
    isPublished: Boolean(row.is_published),
    snapshot: row.snapshot as JsonRecord,
    artworkAssetId: (row.artwork_asset_id as string | null) ?? null,
    certificateLayoutId: (row.certificate_layout_id as string | null) ?? null,
    publishedAt: (row.published_at as string | null) ?? null
  };
}

function mapCredential(row: Record<string, unknown>): CredentialRow {
  const base = (row.base_expiration as Record<string, unknown> | null) ?? { kind: 'unresolved' };
  return {
    id: String(row.id),
    slug: String(row.slug),
    recipientId: (row.recipient_id as string | null) ?? null,
    recipientSnapshot: row.recipient_snapshot as JsonRecord,
    templateId: String(row.template_id),
    templateVersionId: String(row.template_version_id),
    templateSnapshot: row.template_snapshot as JsonRecord,
    status: String(row.status),
    // Issue-time value: the column tracks the effective (possibly corrected) expiration.
    neverExpires: base.kind === 'none',
    issuanceSource: (row.issuance_source as string | null) ?? null,
    verificationHash: (row.verification_hash as string | null) ?? null,
    issueDate: String(row.issue_date),
    issuedAt: String(row.issued_at),
    publicPath: String(row.public_path),
    deletedAt: (row.deleted_at as string | null) ?? null,
    legacyRecord: (row.legacy_record as JsonRecord | null) ?? null,
    expiration: {
      kind: base.kind as CredentialExpiration['kind'],
      expiresOn: (base.expiresOn as string | null) ?? null,
      expiresAt: (base.expiresAt as string | null) ?? null,
      timezone: (base.timezone as string | null) ?? null
    },
    rowVersion: Number(row.row_version),
    currentRevision: Number(row.current_revision)
  };
}

function mapArtifact(row: Record<string, unknown>): ArtifactRow {
  return {
    credentialId: String(row.credential_id),
    kind: String(row.artifact_kind),
    content: row.content as JsonRecord,
    contentHash: (row.content_hash as string | null) ?? null,
    origin: row.origin as ArtifactRow['origin'],
    credentialRevision: Number(row.credential_revision)
  };
}

function mapRun(row: Record<string, unknown>): RunRow {
  return {
    id: String(row.id),
    status: row.status as RunRow['status'],
    planHash: String(row.plan_hash),
    manifestHash: String(row.manifest_hash),
    engineVersion: String(row.engine_version),
    sourceLabel: row.source_label as RunRow['sourceLabel'],
    syntheticNamespace: (row.synthetic_namespace as string | null) ?? null,
    stage: (row.stage as string | null) ?? null,
    attempt: Number(row.attempt),
    summary: (row.summary as JsonRecord) ?? {},
    errorCode: (row.error_code as string | null) ?? null,
    errorMessage: (row.error_message as string | null) ?? null,
    startedAt: String(row.started_at),
    finishedAt: (row.finished_at as string | null) ?? null
  };
}

/**
 * Hosted destination: Postgres via the guarded pool (verified TLS, identity
 * checked) and Supabase Storage via the server-only service client.
 * Construct only through `openVerifiedDestination` (guard.ts).
 */
export class PgStorageDestination implements MigrationDestination {
  readonly label: string;
  private readonly pool: PgPool;
  private readonly storage: ServiceSupabaseClient;
  private lockClient: pg.PoolClient | null = null;

  constructor(config: AppConfig, connectionString: string) {
    this.label = `supabase:${config.supabaseProjectRef ?? 'unknown'}`;
    this.pool = createPgPool({
      config,
      connectionString,
      ephemeral: true,
      max: 2,
      connectionTimeoutMillis: 10_000
    });
    this.storage = createServiceSupabaseClient(config);
  }

  async query<T extends pg.QueryResultRow = Record<string, unknown>>(
    text: string,
    values: unknown[] = []
  ) {
    return this.pool.query<T>(text, values);
  }

  /** Client-side TLS state of a pooled connection (pg_stat_ssl reflects the pooler hop, not ours). */
  async tlsStatus(): Promise<{ encrypted: boolean; authorized: boolean; protocol: string | null }> {
    const client = await this.pool.connect();
    try {
      await client.query('select 1');
      const stream = (client as unknown as { connection?: { stream?: TLSSocket } }).connection
        ?.stream;
      return {
        encrypted: Boolean(stream?.encrypted),
        authorized: Boolean(stream?.authorized),
        protocol: stream?.getProtocol?.() ?? null
      };
    } finally {
      client.release();
    }
  }

  private async runIn<T>(begin: string, fn: (tx: DestinationTx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query(begin);
      const result = await fn(txFor(client));
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      if (
        error instanceof MigrationError ||
        (error as { code?: string })?.code === 'injected_interruption'
      )
        throw error;
      throw new MigrationError('db_transaction_failed', sanitizeDbError(error));
    } finally {
      client.release();
    }
  }

  transaction<T>(fn: (tx: DestinationTx) => Promise<T>) {
    return this.runIn('begin', fn);
  }

  /**
   * One transaction exposing both the migration view (DestinationTx) and the
   * raw client, for conflict resolution that must run credential-engine
   * lifecycle/correction logic atomically with its audit rows.
   */
  async resolutionTransaction<T>(fn: (client: pg.PoolClient, tx: DestinationTx) => Promise<T>) {
    const client = await this.pool.connect();
    try {
      await client.query('begin');
      await client.query("set local lock_timeout = '5s'");
      const result = await fn(client, txFor(client));
      await client.query('commit');
      return result;
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  read<T>(fn: (tx: DestinationTx) => Promise<T>) {
    return this.runIn('begin transaction read only', fn);
  }

  async tryLock(planHash: string) {
    if (this.lockClient) return false;
    const client = await this.pool.connect();
    const r = await client.query<{ locked: boolean }>(
      'select pg_try_advisory_lock($1::bigint) as locked',
      [lockKey(planHash)]
    );
    if (!r.rows[0]?.locked) {
      client.release();
      return false;
    }
    this.lockClient = client;
    return true;
  }

  async unlock(planHash: string) {
    if (!this.lockClient) return;
    await this.lockClient
      .query('select pg_advisory_unlock($1::bigint)', [lockKey(planHash)])
      .catch(() => undefined);
    this.lockClient.release();
    this.lockClient = null;
  }

  async getRunsForPlan(planHash: string) {
    const r = await this.pool.query(
      `select id, status, plan_hash, manifest_hash, engine_version, source_label, synthetic_namespace, stage, attempt,
              summary, error_code, error_message, ${ISO('started_at')} as started_at,
              case when finished_at is null then null else ${ISO('finished_at')} end as finished_at
         from public.legacy_migration_runs where plan_hash = $1 order by started_at`,
      [planHash]
    );
    return r.rows.map(mapRun);
  }

  async insertRun(row: RunRow) {
    await this.pool.query(
      `insert into public.legacy_migration_runs
         (id, status, plan_hash, manifest_hash, engine_version, source_label, synthetic_namespace, stage, attempt, summary)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
      [
        row.id,
        row.status,
        row.planHash,
        row.manifestHash,
        row.engineVersion,
        row.sourceLabel,
        row.syntheticNamespace,
        row.stage,
        row.attempt,
        JSON.stringify(row.summary)
      ]
    );
  }

  async updateRun(id: string, patch: Partial<RunRow>) {
    const columns: Record<string, string> = {
      status: 'status',
      stage: 'stage',
      attempt: 'attempt',
      summary: 'summary',
      errorCode: 'error_code',
      errorMessage: 'error_message',
      finishedAt: 'finished_at'
    };
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const [key, column] of Object.entries(columns)) {
      if (!(key in patch)) continue;
      const value = (patch as Record<string, unknown>)[key];
      values.push(key === 'summary' ? JSON.stringify(value) : value);
      sets.push(`${column} = $${values.length}${key === 'summary' ? '::jsonb' : ''}`);
    }
    if (!sets.length) return;
    await this.pool.query(
      `update public.legacy_migration_runs set ${sets.join(', ')} where id = $1`,
      values
    );
  }

  async listRunRecords(runId: string) {
    const r = await this.pool.query(
      `select record_kind, source_key, destination_table, destination_key, source_hash, outcome, detail_code
         from public.legacy_migration_records where run_id = $1`,
      [runId]
    );
    return r.rows.map((row): RunRecord => ({
      recordKind: row.record_kind,
      sourceKey: row.source_key,
      destinationTable: row.destination_table,
      destinationKey: row.destination_key,
      sourceHash: row.source_hash,
      outcome: row.outcome,
      detailCode: row.detail_code
    }));
  }

  async getObject(bucket: AssetBucketName, objectPath: string) {
    assertSafeObjectPath(objectPath);
    const { data, error } = await this.storage.storage.from(bucket).download(objectPath);
    if (error || !data) {
      const status = (error as { statusCode?: string | number; status?: number } | null)
        ?.statusCode;
      const message = error ? sanitizeDbError(error.message) : '';
      if (String(status) === '404' || /not.?found|does not exist/i.test(message) || !message)
        return null;
      throw new MigrationError('storage_download_failed', message);
    }
    return Buffer.from(await data.arrayBuffer());
  }

  async putObject(bucket: AssetBucketName, objectPath: string, bytes: Buffer, mimeType: string) {
    assertSafeObjectPath(objectPath);
    assertAllowedUpload({ bucket, mimeType, byteSize: bytes.byteLength });
    const { error } = await this.storage.storage.from(bucket).upload(objectPath, bytes, {
      contentType: mimeType,
      upsert: false
    });
    if (!error) return 'created' as const;
    const status = String((error as { statusCode?: string | number }).statusCode ?? '');
    if (status === '409' || /already exists|duplicate/i.test(error.message))
      return 'exists' as const;
    throw new MigrationError('storage_upload_failed', sanitizeDbError(error.message));
  }

  private async listObjectsRecursive(
    bucket: AssetBucketName,
    prefix: string,
    depth = 0
  ): Promise<string[]> {
    if (depth > 6) return [];
    const { data, error } = await this.storage.storage.from(bucket).list(prefix, { limit: 1000 });
    if (error) throw new MigrationError('storage_list_failed', sanitizeDbError(error.message));
    const out: string[] = [];
    for (const item of data ?? []) {
      const full = `${prefix}/${item.name}`;
      if (item.id === null) out.push(...(await this.listObjectsRecursive(bucket, full, depth + 1)));
      else out.push(full);
    }
    return out;
  }

  /**
   * Removes one synthetic namespace: its credentials (artifacts cascade),
   * recipients, settings, private preservation archives, and run records.
   * Shared synthetic catalog rows (published template versions, layouts they
   * reference, and content-addressed artwork) are immutable by design and are
   * left in place; they contain only constant synthetic content.
   */
  async cleanupSyntheticNamespace(namespace: string) {
    if (!/^ZZ[A-Z0-9]{1,24}$/.test(namespace)) {
      throw new MigrationError(
        'cleanup_namespace_invalid',
        'Cleanup requires a ZZ-prefixed synthetic namespace.'
      );
    }
    const lower = namespace.toLowerCase();
    const archivePrefix = `zz-synthetic/${lower}`;
    const client = await this.pool.connect();
    let result: {
      conflictResolutionsDeleted: number;
      reservationsDeleted: number;
      auditLogsDeleted: number;
      credentialsDeleted: number;
      recipientsDeleted: number;
      settingsDeleted: number;
      archiveAssetRowsDeleted: number;
      runsDeleted: number;
    };
    let archivePaths: string[] = [];
    try {
      await client.query('begin');
      const running = await client.query(
        `select 1 from public.legacy_migration_runs where synthetic_namespace = $1 and status = 'running' limit 1`,
        [namespace]
      );
      if (running.rowCount)
        throw new MigrationError(
          'cleanup_run_active',
          'A run for this namespace is still running.'
        );

      const resolutions = await client.query(
        `delete from public.legacy_conflict_resolutions where synthetic_namespace = $1`,
        [namespace]
      );
      const reservations = await client.query(
        `delete from public.credential_identifier_reservations
          where credential_id like $1 and reason = 'legacy_v1_unimportable'`,
        [`${namespace}%`]
      );
      const audit = await client.query(
        `delete from public.audit_logs
          where (entity_type = 'credential' and entity_id like $1)
             or metadata ->> 'syntheticRun' = $2`,
        [`${namespace}%`, namespace]
      );
      const creds = await client.query<{ id: string; recipient_id: string | null }>(
        `delete from public.credentials
          where id like $1 and template_id like 'zz-synthetic%' and legacy_record is not null
          returning id, recipient_id`,
        [`${namespace}%`]
      );
      const recipientIds = [
        ...new Set(creds.rows.map((r) => r.recipient_id).filter((id): id is string => Boolean(id)))
      ];
      const recipients = recipientIds.length
        ? await client.query(
            `delete from public.recipients r
              where r.id = any($1::uuid[])
                and (r.email_normalized is null or r.email_normalized like '%.invalid')
                and not exists (select 1 from public.credentials c where c.recipient_id = r.id)`,
            [recipientIds]
          )
        : { rowCount: 0 };
      const settings = await client.query(`delete from public.app_settings where key like $1`, [
        `zz\\_synthetic\\_${lower}\\_%`
      ]);
      const archives = await client.query<{ object_path: string }>(
        `delete from public.assets where bucket = 'private-assets' and object_path like $1 returning object_path`,
        [`${archivePrefix}/%`]
      );
      archivePaths = archives.rows.map((r) => r.object_path);
      const runs = await client.query(
        `delete from public.legacy_migration_runs where synthetic_namespace = $1 and source_label = 'synthetic'`,
        [namespace]
      );
      await client.query('commit');
      result = {
        conflictResolutionsDeleted: resolutions.rowCount ?? 0,
        reservationsDeleted: reservations.rowCount ?? 0,
        auditLogsDeleted: audit.rowCount ?? 0,
        credentialsDeleted: creds.rowCount ?? 0,
        recipientsDeleted: recipients.rowCount ?? 0,
        settingsDeleted: settings.rowCount ?? 0,
        archiveAssetRowsDeleted: archives.rowCount ?? 0,
        runsDeleted: runs.rowCount ?? 0
      };
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      if (error instanceof MigrationError) throw error;
      throw new MigrationError('cleanup_failed', sanitizeDbError(error));
    } finally {
      client.release();
    }

    const objects = new Set([
      ...archivePaths,
      ...(await this.listObjectsRecursive('private-assets', archivePrefix))
    ]);
    for (const objectPath of objects) {
      if (!objectPath.startsWith(`${archivePrefix}/`)) {
        throw new MigrationError(
          'cleanup_scope_violation',
          'Refusing to remove an object outside the synthetic namespace.'
        );
      }
    }
    const paths = [...objects];
    for (let i = 0; i < paths.length; i += 100) {
      const { error } = await this.storage.storage
        .from('private-assets')
        .remove(paths.slice(i, i + 100));
      if (error) throw new MigrationError('storage_remove_failed', sanitizeDbError(error.message));
    }
    return { ...result, privateObjectsRemoved: paths.length };
  }

  async close() {
    if (this.lockClient) {
      this.lockClient.release();
      this.lockClient = null;
    }
    await this.pool.end().catch(() => undefined);
  }
}
