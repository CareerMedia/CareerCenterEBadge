import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { AppShell } from '@/layouts/AppShell';
import { RuntimeProvider } from '@/lib/RuntimeContext';
import { fetchRuntime, type RuntimeInfo } from '@/lib/runtime';
import { DevStatusPage } from '@/pages/DevStatusPage';
import { FoundationHomePage } from '@/pages/FoundationHomePage';
import { NotFoundPage } from '@/pages/NotFoundPage';

function AppRoutes({ enableDevRoutes }: { enableDevRoutes: boolean }) {
  return (
    <Routes>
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
        <h1 className="text-2xl font-semibold">Unable to start foundation UI</h1>
        <p className="text-muted" role="alert">
          {error}
        </p>
      </main>
    );
  }

  if (!runtime) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center p-8">
        <p className="text-muted">Loading foundation…</p>
      </main>
    );
  }

  return (
    <ErrorBoundary>
      <RuntimeProvider value={runtime}>
        <BrowserRouter>
          <AppRoutes enableDevRoutes={runtime.enableDevRoutes} />
        </BrowserRouter>
      </RuntimeProvider>
    </ErrorBoundary>
  );
}
