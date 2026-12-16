import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { RequireStaff } from '@/components/routing/RequireStaff';
import { AppShell } from '@/layouts/AppShell';
import { PortalShell } from '@/layouts/PortalShell';
import { AuthProvider } from '@/lib/AuthContext';
import { RuntimeProvider } from '@/lib/RuntimeContext';
import { fetchRuntime, type RuntimeInfo } from '@/lib/runtime';
import { AdminHomePage } from '@/pages/AdminHomePage';
import { StaffAccountsPage } from '@/pages/admin/StaffAccountsPage';
import { AcceptInvitePage } from '@/pages/auth/AcceptInvitePage';
import { ForgotPasswordPage } from '@/pages/auth/ForgotPasswordPage';
import { LoginPage } from '@/pages/auth/LoginPage';
import { ResetPasswordPage } from '@/pages/auth/ResetPasswordPage';
import { DevStatusPage } from '@/pages/DevStatusPage';
import { FoundationHomePage } from '@/pages/FoundationHomePage';
import { NotFoundPage } from '@/pages/NotFoundPage';
import { StaffHomePage } from '@/pages/StaffHomePage';

function AppRoutes({ enableDevRoutes }: { enableDevRoutes: boolean }) {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/auth/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/auth/reset-password" element={<ResetPasswordPage />} />
      <Route path="/auth/accept-invite" element={<AcceptInvitePage />} />

      <Route
        path="/staff"
        element={
          <RequireStaff>
            <PortalShell area="staff" />
          </RequireStaff>
        }
      >
        <Route index element={<StaffHomePage />} />
      </Route>

      <Route
        path="/admin"
        element={
          <RequireStaff>
            <PortalShell area="admin" />
          </RequireStaff>
        }
      >
        <Route index element={<AdminHomePage />} />
        <Route path="staff" element={<StaffAccountsPage />} />
      </Route>

      <Route element={<AppShell />}>
        <Route index element={<FoundationHomePage />} />
        {enableDevRoutes ? (
          <>
            <Route path="dev/status" element={<DevStatusPage />} />
            <Route path="dev" element={<Navigate to="/dev/status" replace />} />
          </>
        ) : null}
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}

export function App() {
  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void fetchRuntime()
      .then((info) => {
        if (!cancelled) setRuntime(info);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load runtime metadata');
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (error) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center gap-3 p-8">
        <h1 className="text-2xl font-semibold">Unable to start application UI</h1>
        <p className="text-muted" role="alert">
          {error}
        </p>
      </main>
    );
  }

  if (!runtime) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center p-8">
        <p className="text-muted">Loading…</p>
      </main>
    );
  }

  return (
    <ErrorBoundary>
      <RuntimeProvider value={runtime}>
        <AuthProvider>
          <BrowserRouter>
            <AppRoutes enableDevRoutes={runtime.enableDevRoutes} />
          </BrowserRouter>
        </AuthProvider>
      </RuntimeProvider>
    </ErrorBoundary>
  );
}
