import { useId, useState } from 'react';
import { Link, Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import { AuthLayout } from '@/components/auth/AuthLayout';
import { PasswordField } from '@/components/auth/PasswordField';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiFetch, clearClientCsrf, type StaffSession } from '@/lib/api';
import { useAuth } from '@/lib/AuthContext';

function safeReturnTo(value: string | null): string {
  if (!value || !value.startsWith('/') || value.startsWith('//') || value.includes('://')) {
    return '/staff';
  }
  return value;
}

export function LoginPage() {
  const emailId = useId();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { staff, setStaff, loading } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const returnTo = safeReturnTo(params.get('returnTo'));

  if (!loading && staff) {
    return <Navigate to={returnTo} replace />;
  }

  async function onSubmit(event: React.FormEvent) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const result = await apiFetch<{ ok: true; staff: StaffSession; returnTo: string }>(
        '/api/v1/auth/login',
        {
          method: 'POST',
          body: JSON.stringify({ email, password, returnTo })
        }
      );
      // Login rotates eb_csrf; drop any pre-login cached token.
      clearClientCsrf();
      setStaff(result.staff);
      navigate(safeReturnTo(result.returnTo), { replace: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <AuthLayout
      title="Welcome back"
      subtitle="Sign in with your Career Center staff account."
      footer={
        <p className="text-sm text-muted">Need help? Contact the Career Center technology team.</p>
      }
    >
      <form className="space-y-5" onSubmit={onSubmit} noValidate>
        <div className="space-y-2">
          <Label htmlFor={emailId}>Email</Label>
          <Input
            id={emailId}
            type="email"
            name="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
        <PasswordField
          name="password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <div className="flex items-center justify-between gap-3">
          <Link className="text-sm" to="/auth/forgot-password">
            Forgot password?
          </Link>
        </div>
        {error ? (
          <p
            className="rounded-md border border-[#f0c7cb] bg-[#fff5f5] px-3 py-2 text-sm text-[#8a1f28]"
            role="alert"
          >
            {error}
          </p>
        ) : null}
        <Button type="submit" className="h-11 w-full" disabled={submitting}>
          {submitting ? 'Signing in…' : 'Sign in'}
        </Button>
      </form>
    </AuthLayout>
  );
}
