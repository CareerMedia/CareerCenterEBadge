/**
 * Hand-maintained database types aligned with Phase 2 migrations.
 * Regenerate or extend when migrations change (Phase 2 has no codegen dependency).
 */

export type CredentialStatus = 'valid' | 'revoked' | 'invalid' | 'identifier_reserved';
export type BadgeTemplateStatus = 'draft' | 'published' | 'archived';
export type ArtifactKind = 'details_json' | 'open_badge_json' | 'credential_json';
export type AssetBucket = 'public-assets' | 'private-assets';

export type StaffProfileRow = {
  id: string;
  email: string;
  display_name: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
};

export type RecipientRow = {
  id: string;
  display_name: string;
  email_original: string | null;
  email_normalized: string | null;
  created_at: string;
  updated_at: string;
};

export type AssetRow = {
  id: string;
  bucket: AssetBucket;
  object_path: string;
  mime_type: string;
  byte_size: number;
  content_hash: string | null;
  original_filename: string | null;
  created_by_staff_id: string | null;
  created_at: string;
};

export type CertificateLayoutRow = {
  id: string;
  name: string;
  background_asset_id: string | null;
  config: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

export type BadgeTemplateRow = {
  id: string;
  title: string;
  status: BadgeTemplateStatus;
  current_published_version_id: string | null;
  created_at: string;
  updated_at: string;
};

export type BadgeTemplateVersionRow = {
  id: string;
  template_id: string;
  version_number: number;
  is_published: boolean;
  snapshot: Record<string, unknown>;
  artwork_asset_id: string | null;
  certificate_layout_id: string | null;
  published_at: string | null;
  created_at: string;
};

export type CredentialRow = {
  id: string;
  slug: string;
  recipient_id: string | null;
  recipient_snapshot: Record<string, unknown>;
  template_id: string;
  template_version_id: string;
  template_snapshot: Record<string, unknown>;
  status: CredentialStatus;
  never_expires: boolean;
  issuance_source: 'admin' | 'public' | 'bulk' | 'migration' | null;
  verification_hash: string | null;
  issue_date: string;
  issued_at: string;
  public_path: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

export type CredentialArtifactRow = {
  id: string;
  credential_id: string;
  artifact_kind: ArtifactKind;
  content: Record<string, unknown>;
  content_hash: string | null;
  created_at: string;
  updated_at: string;
};

export type AppSettingsRow = {
  key: string;
  value: unknown;
  updated_at: string;
  updated_by_staff_id: string | null;
};

export type AuditLogRow = {
  id: string;
  actor_staff_id: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
};

export type AppSchemaMetaRow = {
  singleton: boolean;
  phase: number;
  schema_version: string;
  applied_at: string;
};

/** Supabase generated-style Database map for createClient generics. */
export type Database = {
  public: {
    Tables: {
      staff_profiles: {
        Row: StaffProfileRow;
        Insert: Partial<StaffProfileRow> & Pick<StaffProfileRow, 'id' | 'email' | 'display_name'>;
        Update: Partial<StaffProfileRow>;
      };
      recipients: {
        Row: RecipientRow;
        Insert: Partial<RecipientRow> & Pick<RecipientRow, 'display_name'>;
        Update: Partial<RecipientRow>;
      };
      assets: {
        Row: AssetRow;
        Insert: Partial<AssetRow> &
          Pick<AssetRow, 'bucket' | 'object_path' | 'mime_type' | 'byte_size'>;
        Update: Partial<AssetRow>;
      };
      certificate_layouts: {
        Row: CertificateLayoutRow;
        Insert: Partial<CertificateLayoutRow> & Pick<CertificateLayoutRow, 'name'>;
        Update: Partial<CertificateLayoutRow>;
      };
      badge_templates: {
        Row: BadgeTemplateRow;
        Insert: Partial<BadgeTemplateRow> & Pick<BadgeTemplateRow, 'id' | 'title'>;
        Update: Partial<BadgeTemplateRow>;
      };
      badge_template_versions: {
        Row: BadgeTemplateVersionRow;
        Insert: Partial<BadgeTemplateVersionRow> &
          Pick<BadgeTemplateVersionRow, 'template_id' | 'version_number' | 'snapshot'>;
        Update: Partial<BadgeTemplateVersionRow>;
      };
      credentials: {
        Row: CredentialRow;
        Insert: Partial<CredentialRow> &
          Pick<
            CredentialRow,
            | 'id'
            | 'slug'
            | 'recipient_snapshot'
            | 'template_id'
            | 'template_version_id'
            | 'template_snapshot'
            | 'issue_date'
            | 'public_path'
          >;
        Update: Partial<CredentialRow>;
      };
      credential_artifacts: {
        Row: CredentialArtifactRow;
        Insert: Partial<CredentialArtifactRow> &
          Pick<CredentialArtifactRow, 'credential_id' | 'artifact_kind' | 'content'>;
        Update: Partial<CredentialArtifactRow>;
      };
      app_settings: {
        Row: AppSettingsRow;
        Insert: Partial<AppSettingsRow> & Pick<AppSettingsRow, 'key' | 'value'>;
        Update: Partial<AppSettingsRow>;
      };
      audit_logs: {
        Row: AuditLogRow;
        Insert: Partial<AuditLogRow> & Pick<AuditLogRow, 'action'>;
        Update: Partial<AuditLogRow>;
      };
      app_schema_meta: {
        Row: AppSchemaMetaRow;
        Insert: AppSchemaMetaRow;
        Update: Partial<AppSchemaMetaRow>;
      };
    };
    Views: Record<string, never>;
    Functions: {
      is_staff: { Args: Record<string, never>; Returns: boolean };
    };
  };
};

export const EXPECTED_SCHEMA_VERSION = 'phase2-20261215';
export const EXPECTED_SCHEMA_PHASE = 2;
