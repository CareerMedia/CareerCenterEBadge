export type Disposition = 'Direct' | 'Deferred' | 'Derived' | 'Retired' | 'Requires owner review';

export type CoverageRow = {
  category: string;
  v1Source: string;
  disposition: Disposition;
  destination: string;
  status: string;
  phase: string;
  outstanding: string;
};

/**
 * V1 → V2 migration coverage matrix. Every V1 data category discovered in
 * the V1 store, site generator, Brevo mailer, analytics, GitHub sync modules,
 * and the V1 server appears exactly once.
 */
export const COVERAGE_MATRIX: CoverageRow[] = [
  {
    category: 'Active credentials',
    v1Source: 'data/badges.json (or app-state.json badges, V1 precedence)',
    disposition: 'Direct',
    destination: 'credentials (+ legacy_record), recipients, badge_template_versions',
    status: 'Implemented and certified on synthetic data',
    phase: 'Phase 4 (import); Phase 5 (engine); Phase 12 (public pages)',
    outstanding: 'Live /badges/<slug>/ route compatibility (Phase 12, use legacy URL manifest).'
  },
  {
    category: 'Deleted credentials / reserved identifiers',
    v1Source: 'data/deleted-badges.json (flat or {badge, deletedAt})',
    disposition: 'Direct',
    destination: "credentials status='identifier_reserved' + deleted_at; slug stays reserved",
    status:
      'Implemented; Phase 5 allocator skips every existing (incl. deleted) and reserved id; well-formed ids of blocked records go to credential_identifier_reservations',
    phase: 'Phase 4; Phase 5 (allocator + reservations)',
    outstanding:
      'Slugs of blocked records are not separately reserved (V2 slugs always embed the unique id, so they cannot collide).'
  },
  {
    category: 'Recipient names and emails',
    v1Source: 'awardeeName / awardeeEmail on each credential',
    disposition: 'Direct',
    destination: 'recipients + immutable credentials.recipient_snapshot',
    status: 'Implemented (no silent merges; ambiguities flagged)',
    phase: 'Phase 4; Phase 6/12 UI',
    outstanding: 'Owner review of flagged shared-email/name-conflict cases.'
  },
  {
    category: 'Issue dates',
    v1Source: 'issueDateISO, issueDate (display), createdAt',
    disposition: 'Direct',
    destination: 'issue_date, issued_at, legacy_record.issueDate/createdAt',
    status: 'Implemented',
    phase: 'Phase 4',
    outstanding: 'None.'
  },
  {
    category: 'Expiration semantics',
    v1Source:
      'neverExpires and any expiresAt/expirationDate/expiration/validUntil/expires key (current V1 code sets neverExpires=true at issuance; production records not inspected)',
    disposition: 'Direct',
    destination:
      'expiration_kind / expires_on / expires_at / expiration_timezone (expiration_source legacy_v1); never_expires kept consistent; original value verbatim in legacy_record',
    status:
      'Typed: date-only values valid through end of day in America/Los_Angeles; zoned timestamps exclusive; naive timestamps, contradictory, missing, malformed, and before-issue values blocked; typed records flagged expiring_credential_typed for review',
    phase: 'Phase 4 (preserve); Phase 5 (typed, drives computed validity)',
    outstanding:
      'Production expiration values and patterns are unknown until an authorized snapshot is reviewed; the owner must confirm the organization timezone before real import.'
  },
  {
    category: 'Credential status',
    v1Source: 'status (valid / revoked / invalid)',
    disposition: 'Direct',
    destination: 'credentials.status',
    status: 'Implemented; unknown values blocked for owner review',
    phase: 'Phase 4; Phase 5 (conflict resolution); Phase 16 (final reconciliation)',
    outstanding:
      'Implemented in Phase 5: V1/V2 lifecycle differences surface as conflicts resolved through the guarded, audited `conflicts` / `resolve-conflicts` CLI (synthetic only until an authorized snapshot).'
  },
  {
    category: 'Verification hash',
    v1Source: 'verificationHash (buildVerificationHash at issuance)',
    disposition: 'Direct',
    destination: 'credentials.verification_hash (stored value, never regenerated)',
    status: 'Implemented',
    phase: 'Phase 4; Phase 12 rendering',
    outstanding:
      'V1 artifacts recompute the hash at render time; Phase 12 must reproduce that behavior.'
  },
  {
    category: 'Slugs, public URLs, repo paths',
    v1Source: 'slug, publicUrl, relativeUrl, relativeJsonUrl, repoPath, *JsonPath',
    disposition: 'Direct',
    destination: 'slug, public_path, legacy_record (original URL/path strings)',
    status: 'Implemented (record-level)',
    phase: 'Phase 12',
    outstanding: 'Live URL compatibility is NOT certified in Phase 4.'
  },
  {
    category: 'Issuance source',
    v1Source: "source ('admin' | 'admin-bulk-issue' | 'public-generator')",
    disposition: 'Direct',
    destination: 'issuance_source (admin/bulk/public) + original in legacy_record',
    status: 'Implemented; unknown values flagged',
    phase: 'Phase 4',
    outstanding: 'None.'
  },
  {
    category: 'Recipient evidence submissions',
    v1Source: 'evidenceUrl, evidenceText',
    disposition: 'Direct',
    destination: 'legacy_record; included in details.json artifact as in V1',
    status: 'Implemented',
    phase: 'Phase 4; Phase 12',
    outstanding: 'None.'
  },
  {
    category: 'Issue-time badge content',
    v1Source:
      'badgeTitle, description, criteria, skills, pathway*, issuer*, badgeImage, certificate fields',
    disposition: 'Direct',
    destination: 'credentials.template_snapshot + reconstructed badge_template_versions',
    status: 'Implemented',
    phase: 'Phase 4',
    outstanding: 'None.'
  },
  {
    category: 'Badge template catalog',
    v1Source: 'data/badge-catalog.json (or app-state.json templates)',
    disposition: 'Direct',
    destination: "badge_templates (published) + exact 'catalog_definition' version",
    status: 'Implemented',
    phase: 'Phase 4; Phase 5 template management',
    outstanding: 'Template editor (Phase 5/6) must read catalog_definition snapshots.'
  },
  {
    category: 'Historical template versions',
    v1Source: 'Issue-time fields of issued credentials',
    disposition: 'Derived',
    destination:
      "badge_template_versions provenance='reconstructed_from_issued_credentials' (exact=false)",
    status: 'Implemented (deduplicated by content)',
    phase: 'Phase 4',
    outstanding:
      'Template-only authoring fields at past dates are not recoverable (V1 never stored them).'
  },
  {
    category: 'Templates deleted from the catalog',
    v1Source: 'badgeTemplateId on credentials without a catalog entry',
    disposition: 'Direct',
    destination: "badge_templates status='archived' with reconstructed versions",
    status: 'Implemented',
    phase: 'Phase 4',
    outstanding: 'Archived title is taken from the earliest issued credential.'
  },
  {
    category:
      'Template-specific settings (generator/widget, email association, certificate, verification)',
    v1Source:
      'template widgetLayout, emailAwardTemplateId, certificateTemplateOverrideEnabled, certificateTemplate, verificationSections (V1 has no separate generator configuration file; the generator and widget are driven by these template fields)',
    disposition: 'Direct',
    destination:
      'catalog_definition snapshot; app_settings legacy_v1_generator_widget_config / legacy_v1_email_award_templates.templateAssociations',
    status: 'Preserved (synthetic regression test)',
    phase: 'Phase 12 (generator/widget), Phase 13 (email association)',
    outstanding: 'Owning phases must activate and validate these values.'
  },
  {
    category: 'Global certificate template',
    v1Source: 'data/certificate-template.json (or app-state.json certificateTemplate)',
    disposition: 'Direct',
    destination: 'certificate_layouts + app_settings legacy_v1_certificate_default',
    status: 'Implemented (coordinates unchanged, background-image pixel space)',
    phase: 'Phase 4; certificate rendering in a later product phase',
    outstanding: 'Rendering must use the background image natural size as the canvas (V1 site.js).'
  },
  {
    category: 'Per-template certificate overrides',
    v1Source: 'template.certificateTemplate + certificateTemplateOverrideEnabled',
    disposition: 'Direct',
    destination: 'certificate_layouts (effective layout per V1 getCertificateTemplateForTemplate)',
    status: 'Implemented',
    phase: 'Phase 4',
    outstanding: 'None.'
  },
  {
    category: 'Issue-time certificate layout',
    v1Source: 'certificateTemplateApplied on each credential',
    disposition: 'Direct',
    destination: 'certificate_layouts (dedup by content) linked from versions; template_snapshot',
    status: 'Implemented',
    phase: 'Phase 4',
    outstanding: 'None.'
  },
  {
    category: 'Built-in artwork and branding images',
    v1Source:
      'docs/assets/** images from the deployed V1 code commit (default badge art, certificate backgrounds, CC_Logo_Lockup_Main@5x.png logo)',
    disposition: 'Direct',
    destination: 'public-assets bucket (content-addressed) + assets rows',
    status: 'Implemented (only images V1 already serves publicly under /assets/)',
    phase: 'Phase 4; Phase 6/12 usage',
    outstanding: 'Snapshot must include docs/assets from the V1 code commit.'
  },
  {
    category: 'Uploaded badge icons and certificate backgrounds',
    v1Source: 'docs/assets/uploads/{badge-icons,certificate-backgrounds}/**',
    disposition: 'Direct',
    destination: 'public-assets bucket + assets rows',
    status: 'Implemented (missing/corrupt/oversized assets reported)',
    phase: 'Phase 4',
    outstanding: 'Assets over 5 MiB need an owner decision (public bucket limit).'
  },
  {
    category: 'Portable artifacts (details.json, open-badge.json, credential.json)',
    v1Source: 'Generated by site-generator publishBadgeArtifacts (not synced to badge-data)',
    disposition: 'Derived',
    destination: 'credential_artifacts (deterministic V1 reconstruction; V1 byte hash recorded)',
    status:
      'Implemented; exported originals compared, discrepant originals preserved privately (exported_artifact_discrepancies)',
    phase: 'Phase 12 (serving; mandatory privacy review)',
    outstanding:
      'Mandatory Phase 12 privacy review before serving: V1 artifacts publish recipient names and evidence.'
  },
  {
    category: 'Generated static site',
    v1Source:
      'docs/badges/*/index.html, docs/data/*, registry, lookup, sitemap.xml, generator/, widget/, docs/assets CSS/JS (page copy lives in V1 code + site config)',
    disposition: 'Derived',
    destination: 'Regenerated by V2 public routes',
    status: 'Not migrated (reproducible)',
    phase: 'Phase 12',
    outstanding: 'Route parity tests driven by the legacy URL manifest.'
  },
  {
    category: 'Site configuration, branding text, and public-facing content',
    v1Source:
      'data/site-config.json: siteName, organizationName, heroTitle, heroIntro, publicSiteUrl, defaultCareerCenterUrl, supportEmail, credentialPrefix, footerNote (plus any unknown non-secret keys)',
    disposition: 'Direct',
    destination: 'app_settings legacy_v1_site_config (nested secrets redacted)',
    status: 'Implemented (synthetic regression test)',
    phase:
      'Phase 5 (credential_engine_settings via activate-legacy), Phase 6/12 (branding and public content)',
    outstanding:
      'Credential engine settings are activated from this value by an audited staff action; owning phases must read these values instead of re-entering them.'
  },
  {
    category: 'Email sender settings (non-secret)',
    v1Source: 'data/email-config.json emailBrevoEnabled/SenderEmail/SenderName/ReplyTo/Transport',
    disposition: 'Deferred',
    destination: 'app_settings legacy_v1_email_settings (preserved, inactive)',
    status: 'Preserved',
    phase: 'Phase 13',
    outstanding: 'Phase 13 must import and validate sender settings.'
  },
  {
    category: 'Award email templates, variables, associations',
    v1Source:
      'emailAwardTemplates[] {id, name, subject, bodyPlain, bodyHtml}, emailAwardDefaultTemplateId, legacy flat emailAwardSubjectTemplate/HtmlTemplate/TextTemplate, template.emailAwardTemplateId; variables {recipient-name} {badge-name} {badge-link} {badge-id} {sender-name} {site-name} {organization-name} {support-email} are defined in V1 code (lib/brevo-mailer.js) and kept verbatim in template text',
    disposition: 'Deferred',
    destination: 'app_settings legacy_v1_email_award_templates + configuration archive',
    status: 'Preserved verbatim (synthetic regression test)',
    phase: 'Phase 13',
    outstanding:
      'Phase 13 must import templates, support the eight V1 variables, reproduce the V1 built-in default (lib/award-email-shared.js) when none is configured, and validate rendering parity.'
  },
  {
    category: 'Email delivery history',
    v1Source: 'data/email-log.ndjson',
    disposition: 'Deferred',
    destination: 'private-assets preservation archive (email_delivery_log)',
    status: 'Preserved (secrets redacted)',
    phase: 'Phase 13',
    outstanding: 'Phase 13 must import historical delivery records.'
  },
  {
    category: 'Bulk issuance jobs',
    v1Source: 'data/bulk-issue-jobs.json (or app-state.json bulkIssueJobs)',
    disposition: 'Deferred',
    destination: 'private-assets preservation archive (bulk_issue_jobs)',
    status: 'Preserved',
    phase: 'Phase 10',
    outstanding: 'Phase 10 must import historical bulk jobs when bulk issuance is implemented.'
  },
  {
    category: 'Analytics events',
    v1Source: 'data/analytics-events.ndjson',
    disposition: 'Deferred',
    destination: 'private-assets preservation archive (analytics_events)',
    status: 'Preserved',
    phase: 'Phase 14',
    outstanding: 'Events include recipient emails; Phase 14 import must respect privacy rules.'
  },
  {
    category: 'Analytics summary',
    v1Source: 'data/analytics-summary.json (or app-state.json analyticsSummary)',
    disposition: 'Deferred',
    destination: 'private-assets preservation archive (analytics_summary)',
    status: 'Preserved',
    phase: 'Phase 14',
    outstanding: 'Phase 14 must import or reconcile against recomputed totals.'
  },
  {
    category: 'Audit log',
    v1Source: 'data/audit-log.ndjson',
    disposition: 'Deferred',
    destination: 'private-assets preservation archive (audit_log)',
    status: 'Preserved',
    phase: 'Phase 14',
    outstanding:
      'V1 entries have no staff identity mapping; Phase 14 imports them as historical-only events.'
  },
  {
    category: 'Application error/debug log',
    v1Source: 'data/app-error-log.ndjson',
    disposition: 'Deferred',
    destination: 'private-assets preservation archive (app_error_log)',
    status: 'Preserved (secrets redacted)',
    phase: 'Phase 14',
    outstanding: 'Phase 14 imports or records an owner retirement decision; retained until then.'
  },
  {
    category: 'Backup snapshots and restoration metadata',
    v1Source:
      'data/backups/manifest.json, data/backups/<id>/{metadata.json,app-state.json,badge-links.csv}',
    disposition: 'Deferred',
    destination: 'private-assets preservation archive (backup_metadata, backup_<id>_*)',
    status: 'Preserved',
    phase: 'Phase 14',
    outstanding:
      'Phase 14 imports restoration metadata or records an owner retention decision (backups duplicate credential data).'
  },
  {
    category: 'Badge links export',
    v1Source: 'data/badge-links.csv',
    disposition: 'Derived',
    destination: 'Reproducible from credentials (buildBadgeLinksCsv)',
    status: 'Not migrated (reproducible); historical copies kept inside backups',
    phase: 'Phase 5/6 export feature',
    outstanding: 'None.'
  },
  {
    category: 'Combined state file',
    v1Source: 'data/app-state.json',
    disposition: 'Derived',
    destination: 'Used as the effective source (V1 precedence); non-credential keys archived',
    status: 'Implemented',
    phase: 'Phase 4',
    outstanding: 'Divergence from individual files blocks the run for owner review.'
  },
  {
    category: 'Brevo API key / SMTP credentials',
    v1Source: 'emailBrevoApiKey in data files; BREVO_*/SENDINBLUE_* env',
    disposition: 'Retired',
    destination: 'Never migrated; V2 uses host environment variables',
    status: 'Excluded (redacted in archives)',
    phase: 'Phase 13 (re-provision in host env)',
    outstanding: 'Owner re-provisions keys in the V2 host environment.'
  },
  {
    category: 'Shared access passwords',
    v1Source: 'ADMIN_PASSWORD / PUBLIC_PASSWORD env',
    disposition: 'Retired',
    destination: 'Replaced by Supabase Auth staff accounts (Phase 3)',
    status: 'Excluded',
    phase: 'Phase 3 (done)',
    outstanding: 'Public generator access model decided in Phase 12.'
  },
  {
    category: 'GitHub synchronization configuration',
    v1Source:
      'GITHUB_TOKEN, GITHUB_REPO, GITHUB_DATA_BRANCH, commit identity env; badge-data branch',
    disposition: 'Retired',
    destination: 'None (V2 persistence is Supabase)',
    status:
      'Excluded; V2 has no GitHub sync code (static tests forbid GitHub access from the migration module)',
    phase: 'Phase 16 (decommission)',
    outstanding: 'Keep badge-data read-only as the cutover source until Phase 16.'
  },
  {
    category: 'Unrecognized snapshot files',
    v1Source: 'Any file outside the known layout',
    disposition: 'Requires owner review',
    destination: 'Listed in the manifest/report; not migrated',
    status: 'Reported per run',
    phase: 'Phase 16 (release-blocking)',
    outstanding: 'Owner decides per file before production cutover.'
  }
];
