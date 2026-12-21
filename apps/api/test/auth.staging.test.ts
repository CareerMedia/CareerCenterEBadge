/**
 * Hosted staging Auth + RLS identity-class tests.
 * Run only via: npm run test:auth-staging
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createClient } from '@supabase/supabase-js';
import { AUTHORITATIVE_SUPABASE_PROJECTS, parseAppConfig } from '../../../shared/src/index.js';
import {
  createPublishableSupabaseClient,
  createServiceSupabaseClient
} from '../src/infra/supabase/index.js';
import { buildApp } from '../src/app.js';
import { closeSharedPgPool } from '../src/infra/supabase/pool.js';

if (process.env.V2_STAGING_INTEGRATION !== '1' || process.env.V2_AUTH_STAGING !== '1') {
  throw new Error('auth.staging.test.ts must run via npm run test:auth-staging');
}

const STAGING = AUTHORITATIVE_SUPABASE_PROJECTS.staging;
const suffix = `${Date.now()}`;
const password = `Phase3-Test-${suffix}-Aa1!`;

type Synth = { id: string; email: string; kind: string };

describe('Hosted staging Auth identity classes', () => {
  const config = parseAppConfig(process.env);
  const created: Synth[] = [];
  let activeStaff: Synth;
  let invitedStaff: Synth;
  let disabledStaff: Synth;
  let noProfileUser: Synth;

  beforeAll(async () => {
    if (config.supabaseProjectRef !== STAGING) {
      throw new Error('Refusing auth staging tests against non-staging project.');
    }
    if (config.APP_ENV === 'production') {
      throw new Error('Refusing auth staging tests with APP_ENV=production.');
    }

    const admin = createServiceSupabaseClient(config);

    async function createAuthUser(email: string): Promise<string> {
      const createdUser = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true
      });
      if (createdUser.error || !createdUser.data.user) {
        throw new Error(createdUser.error?.message || 'createUser failed');
      }
      return createdUser.data.user.id;
    }

    const activeEmail = `phase3.active.${suffix}@example.invalid`;
    const invitedEmail = `phase3.invited.${suffix}@example.invalid`;
    const disabledEmail = `phase3.disabled.${suffix}@example.invalid`;
    const noProfileEmail = `phase3.noprofile.${suffix}@example.invalid`;

    const activeId = await createAuthUser(activeEmail);
    const invitedId = await createAuthUser(invitedEmail);
    const disabledId = await createAuthUser(disabledEmail);
    const noProfileId = await createAuthUser(noProfileEmail);

    activeStaff = { id: activeId, email: activeEmail, kind: 'active' };
    invitedStaff = { id: invitedId, email: invitedEmail, kind: 'invited' };
    disabledStaff = { id: disabledId, email: disabledEmail, kind: 'disabled' };
    noProfileUser = { id: noProfileId, email: noProfileEmail, kind: 'noprofile' };
    created.push(activeStaff, invitedStaff, disabledStaff, noProfileUser);

    const upserts: Array<{
      id: string;
      email: string;
      display_name: string;
      status: 'invited' | 'active' | 'disabled';
      is_active: boolean;
      activated_at?: string;
      invited_at?: string;
      disabled_at?: string;
    }> = [
      {
        id: activeId,
        email: activeEmail,
        display_name: 'Phase3 Active',
        status: 'active',
        is_active: true,
        activated_at: new Date().toISOString()
      },
      {
        id: invitedId,
        email: invitedEmail,
        display_name: 'Phase3 Invited',
        status: 'invited',
        is_active: false,
        invited_at: new Date().toISOString()
      },
      {
        id: disabledId,
        email: disabledEmail,
        display_name: 'Phase3 Disabled',
        status: 'disabled',
        is_active: false,
        disabled_at: new Date().toISOString()
      }
    ];

    for (const row of upserts) {
      const result = await admin.from('staff_profiles').upsert(row, { onConflict: 'id' });
      if (result.error) throw new Error(result.error.message);
    }
  }, 120_000);

  afterAll(async () => {
    const admin = createServiceSupabaseClient(config);
    for (const user of created) {
      await admin.from('staff_profiles').delete().eq('id', user.id);
      await admin.auth.admin.deleteUser(user.id);
    }
    await closeSharedPgPool();
  }, 120_000);

  async function signIn(email: string) {
    const client = createPublishableSupabaseClient(config);
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (error || !data.session) throw new Error(error?.message || 'signIn failed');
    return data.session;
  }

  function userClient(accessToken: string) {
    return createClient(config.SUPABASE_URL!, config.SUPABASE_PUBLISHABLE_KEY!, {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
  }

  it('denies anonymous reads of recipients', async () => {
    const anon = createPublishableSupabaseClient(config);
    const { data, error } = await anon.from('recipients').select('id').limit(1);
    expect(data === null || data.length === 0).toBe(true);
    expect(error).toBeTruthy();
  });

  it('denies authenticated user without staff profile', async () => {
    const session = await signIn(noProfileUser.email);
    const client = userClient(session.access_token);
    const { data, error } = await client.from('recipients').select('id').limit(1);
    // RLS denial for SELECT commonly returns [] with null error
    expect(Boolean(error) || data === null || data.length === 0).toBe(true);

    const insert = await client.from('staff_profiles').insert({
      id: noProfileUser.id,
      email: noProfileUser.email,
      display_name: 'Hacker',
      status: 'active',
      is_active: true
    });
    expect(insert.error).toBeTruthy();
  });

  it('denies invited staff from protected tables', async () => {
    const session = await signIn(invitedStaff.email);
    const client = userClient(session.access_token);
    const { data, error } = await client.from('recipients').select('id').limit(1);
    expect(Boolean(error) || data === null || data.length === 0).toBe(true);
  });

  it('denies disabled staff from protected tables', async () => {
    const session = await signIn(disabledStaff.email);
    const client = userClient(session.access_token);
    const { data, error } = await client.from('recipients').select('id').limit(1);
    expect(Boolean(error) || data === null || data.length === 0).toBe(true);
  });

  it('allows active staff to read recipients via RLS', async () => {
    const session = await signIn(activeStaff.email);
    const client = userClient(session.access_token);
    const { error } = await client.from('recipients').select('id').limit(1);
    expect(error).toBeFalsy();
  });

  it('prevents authenticated staff from elevating another profile status via RLS', async () => {
    const session = await signIn(activeStaff.email);
    const client = userClient(session.access_token);
    const attempt = await client
      .from('staff_profiles')
      .update({ status: 'active', is_active: true })
      .eq('id', invitedStaff.id)
      .select('id,status');
    // Either error from trigger or zero rows / unchanged
    if (!attempt.error) {
      const check = await createServiceSupabaseClient(config)
        .from('staff_profiles')
        .select('status')
        .eq('id', invitedStaff.id)
        .single();
      expect(check.data?.status).toBe('invited');
    } else {
      expect(attempt.error).toBeTruthy();
    }
  });

  it('logs in active staff through server session cookies and rejects disabled', async () => {
    const app = await buildApp({ config, logger: false });
    const csrf = await app.inject({ method: 'GET', url: '/api/v1/auth/csrf' });
    const csrfToken = (csrf.json() as { csrfToken: string }).csrfToken;

    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: activeStaff.email, password }
    });
    expect(login.statusCode).toBe(200);
    expect(login.cookies.some((c) => c.name === 'eb_access_token')).toBe(true);

    const disabledLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: disabledStaff.email, password }
    });
    expect(disabledLogin.statusCode).toBe(403);

    const noProfileLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: {
        'content-type': 'application/json',
        'x-csrf-token': csrfToken,
        cookie: `eb_csrf=${csrfToken}`
      },
      payload: { email: noProfileUser.email, password }
    });
    expect(noProfileLogin.statusCode).toBe(403);

    await app.close();
  });

  it('documents public signup restriction attempt', async () => {
    const anon = createPublishableSupabaseClient(config);
    const result = await anon.auth.signUp({
      email: `phase3.signup.${suffix}@example.invalid`,
      password
    });
    // Prefer hard failure when dashboard disables signup; if signup unexpectedly succeeds, delete user.
    if (result.data.user?.id) {
      await createServiceSupabaseClient(config).auth.admin.deleteUser(result.data.user.id);
    }
    expect(Boolean(result.error) || !result.data.session).toBe(true);
  });
});
