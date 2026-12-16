import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTHORITATIVE_SUPABASE_PROJECTS, parseAppConfig } from '../../shared/src/index.js';
import { createServiceSupabaseClient } from '../../apps/api/src/infra/supabase/clients.js';
import { writeAuditLog } from '../../apps/api/src/modules/auth/audit.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function loadDotEnv(): void {
  const filePath = path.join(root, '.env');
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

async function main(): Promise<void> {
  loadDotEnv();
  const config = parseAppConfig(process.env);

  if (
    config.APP_ENV === 'production' ||
    config.supabaseProjectRef === AUTHORITATIVE_SUPABASE_PROJECTS.production
  ) {
    console.error('Blocked: production bootstrap is forbidden.');
    process.exit(2);
  }
  if (config.supabaseProjectRef !== AUTHORITATIVE_SUPABASE_PROJECTS.staging) {
    console.error('Blocked: bootstrap requires authoritative staging Supabase identity.');
    process.exit(2);
  }
  if (process.env.BOOTSTRAP_STAFF_CONFIRM !== 'CREATE_STAGING_STAFF') {
    console.error('Blocked: set BOOTSTRAP_STAFF_CONFIRM=CREATE_STAGING_STAFF to authorize.');
    process.exit(2);
  }

  const email = String(process.env.BOOTSTRAP_STAFF_EMAIL || '')
    .trim()
    .toLowerCase();
  const password = String(process.env.BOOTSTRAP_STAFF_PASSWORD || '');
  const displayName = String(process.env.BOOTSTRAP_STAFF_DISPLAY_NAME || '').trim();

  if (!email || !email.includes('@') || !displayName || password.length < 12) {
    console.error(
      'Blocked: BOOTSTRAP_STAFF_EMAIL, BOOTSTRAP_STAFF_DISPLAY_NAME, and BOOTSTRAP_STAFF_PASSWORD (>=12) are required.'
    );
    process.exit(2);
  }

  const admin = createServiceSupabaseClient(config);
  const existingProfile = await admin
    .from('staff_profiles')
    .select('id,status,email')
    .eq('email', email)
    .maybeSingle();

  let userId = existingProfile.data?.id as string | undefined;
  if (!userId) {
    const listed = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
    const found = listed.data.users.find((u) => (u.email || '').toLowerCase() === email);
    if (found) userId = found.id;
  }

  if (!userId) {
    const created = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { display_name: displayName }
    });
    if (created.error || !created.data.user) {
      console.error('Bootstrap failed creating auth user:', created.error?.message || 'unknown');
      process.exit(1);
    }
    userId = created.data.user.id;
  } else {
    const updated = await admin.auth.admin.updateUserById(userId, {
      password,
      email_confirm: true,
      ban_duration: 'none',
      user_metadata: { display_name: displayName }
    });
    if (updated.error) {
      console.error('Bootstrap failed updating auth user:', updated.error.message);
      process.exit(1);
    }
  }

  const upsert = await admin
    .from('staff_profiles')
    .upsert(
      {
        id: userId,
        email,
        display_name: displayName,
        status: 'active',
        is_active: true,
        activated_at: new Date().toISOString()
      },
      { onConflict: 'id' }
    )
    .select('id,email,status')
    .single();

  if (upsert.error || !upsert.data) {
    console.error('Bootstrap failed writing staff profile:', upsert.error?.message || 'unknown');
    process.exit(1);
  }

  await writeAuditLog(config, {
    actorStaffId: userId,
    action: 'staff.bootstrap',
    entityType: 'staff_profiles',
    entityId: userId,
    metadata: { email, mode: 'guarded_script' }
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        staffId: upsert.data.id,
        email: upsert.data.email,
        status: upsert.data.status,
        target: AUTHORITATIVE_SUPABASE_PROJECTS.staging
      },
      null,
      2
    )
  );
}

main().catch((error) => {
  console.error('Bootstrap failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
