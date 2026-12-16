import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { PasswordField } from '@/components/auth/PasswordField';
import { Button } from '@/components/ui/button';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/lib/AuthContext';

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { setStaff } = useAuth();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const code = params.get('code');
    const tokenHash = params.get('token_hash') || params.get('tokenHash');
    const type = (params.get('type') as 'recovery' | null) || 'recovery';
    let cancelled = false;
    void (async () => {
      try {
        await apiFetch('/api/v1/auth/csrf', { method: 'GET', csrf: false });
        if (code || tokenHash) {
          await apiFetch('/api/v1/auth/exchange', {
            method: 'POST',
            body: JSON.stringify(
              code ? { code, type: 'recovery' } : { tokenHash, type: type || 'recovery' }
            )
          });
        }
        if (!cancelled) setReady(true);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'This reset link is invalid or expired.');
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
      await apiFetch('/api/v1/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({ password })
      });
      const session = await apiFetch<{
        staff: { id: string; email: string; displayName: string; status: string };
      }>('/api/v1/auth/me', { method: 'GET', csrf: false });
      setStaff(session.staff);
      navigate('/staff', { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to reset password.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthLayout
      title="Choose a new password"
      subtitle="Use at least 12 characters."
      footer={
        <p className="text-sm">
          <Link to="/login">Back to sign in</Link>
        </p>
      }
    >
      {!ready && !error ? <p className="text-muted">Validating recovery link…</p> : null}
      {error ? (
        <p className="text-sm text-[#8a1f28]" role="alert">
          {error}
        </p>
      ) : null}
      {ready ? (
        <form className="space-y-5" onSubmit={onSubmit}>
          <PasswordField
            label="New password"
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
            {submitting ? 'Updating…' : 'Update password'}
          </Button>
        </form>
      ) : null}
    </AuthLayout>
  );
}
