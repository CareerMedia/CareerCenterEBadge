-- Phase 5 (forward-only): index the superseded-revision digest lookup used by
-- credential verification by integrity digest.

create index if not exists credential_revisions_verification_hash_idx
  on public.credential_revisions ((effective_state ->> 'verificationHash'));
