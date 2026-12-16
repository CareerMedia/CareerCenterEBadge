import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { PasswordField } from '@/components/auth/PasswordField';
import { Button } from '@/components/ui/button';
import { apiFetch, type StaffSession } from '@/lib/api';
import { useAuth } from '@/lib/AuthContext';

export function AcceptInvitePage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { setStaff } = useAuth();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [ready, setReady] = useState(false);
  const [email, setEmail] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const code = params.get('code');
    const tokenHash = params.get('token_hash') || params.get('tokenHash');
    const type = (params.get('type') as 'invite' | null) || 'invite';
    let cancelled = false;
    void (async () => {
      try {
        await apiFetch('/api/v1/auth/csrf', { method: 'GET', csrf: false });
        if (code || tokenHash) {
          const exchanged = await apiFetch<{ email?: string; requiresPasswordSetup?: boolean }>(
            '/api/v1/auth/exchange',
            {
              method: 'POST',
              body: JSON.stringify(
                code ? { code, type: type || 'invite' } : { tokenHash, type: type || 'invite' }
              )
            }
          );
          if (!cancelled) setEmail(exchanged.email ?? null);
        }
        if (!cancelled) setReady(true);
      } catch (err) {
        if (!cancelled) {
          setError(
            err instanceof Error ? err.message : 'This invitation link is invalid or expired.'
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [params]);

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const result = await apiFetch<{ staff: StaffSession }>('/api/v1/auth/accept-invite', {
        method: 'POST',
        body: JSON.stringify({ password })
      });
      setStaff(result.staff);
      navigate('/staff', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to activate invitation.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthLayout
      title="Accept your invitation"
      subtitle={
        email
          ? `Create a password for ${email} to activate your staff account.`
          : 'Create a password to activate your staff account.'
      }
      footer={
        <p className="text-sm">
          <Link to="/login">Already activated? Sign in</Link>
        </p>
      }
    >
      {!ready && !error ? <p className="text-muted">Validating invitation…</p> : null}
      {error ? (
        <p className="text-sm text-[#8a1f28]" role="alert">
          {error}
        </p>
      ) : null}
      {ready ? (
        <form className="space-y-5" onSubmit={onSubmit}>
          <PasswordField
            label="Create password"
            autoComplete="new-password"
            required
            minLength={12}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <PasswordField
            label="Confirm password"
            autoComplete="new-password"
            required
            minLength={12}
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
          />
          <Button type="submit" className="h-11 w-full" disabled={submitting}>
            {submitting ? 'Activating…' : 'Activate account'}
          </Button>
        </form>
      ) : null}
    </AuthLayout>
  );
}
