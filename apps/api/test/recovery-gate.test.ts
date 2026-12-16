import { describe, expect, it } from 'vitest';
import type { User } from '@supabase/supabase-js';
import {
  RECOVERY_REQUIRED_META_KEY,
  userRequiresPasswordRecovery
} from '../src/modules/auth/recovery-gate.js';

function fakeUser(appMetadata: Record<string, unknown> | undefined): User {
  return {
    id: '00000000-0000-4000-8000-000000000001',
    app_metadata: appMetadata || {},
    user_metadata: {},
    aud: 'authenticated',
    created_at: new Date().toISOString()
  } as User;
}

describe('recovery gate (server-side app_metadata)', () => {
  it('treats missing metadata as not in recovery', () => {
    expect(userRequiresPasswordRecovery(fakeUser(undefined))).toBe(false);
    expect(userRequiresPasswordRecovery(fakeUser({}))).toBe(false);
    expect(userRequiresPasswordRecovery(null)).toBe(false);
  });

  it('requires explicit true flag', () => {
    expect(userRequiresPasswordRecovery(fakeUser({ [RECOVERY_REQUIRED_META_KEY]: true }))).toBe(
      true
    );
    expect(userRequiresPasswordRecovery(fakeUser({ [RECOVERY_REQUIRED_META_KEY]: false }))).toBe(
      false
    );
    expect(userRequiresPasswordRecovery(fakeUser({ [RECOVERY_REQUIRED_META_KEY]: 'true' }))).toBe(
      false
    );
  });
});
