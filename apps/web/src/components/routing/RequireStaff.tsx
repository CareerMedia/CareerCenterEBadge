import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '@/lib/AuthContext';

export function RequireStaff({ children }: { children: React.ReactNode }) {
  const { loading, staff } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-lg items-center justify-center p-8">
        <p className="text-muted">Checking your session…</p>
      </main>
    );
  }

  if (!staff) {
    const returnTo = `${location.pathname}${location.search}`;
    return <Navigate to={`/login?returnTo=${encodeURIComponent(returnTo)}`} replace />;
  }

  return children;
}
