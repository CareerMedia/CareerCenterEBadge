import { useEffect, useState } from 'react';

type ReadyPayload = {
  ok: boolean;
  ready: boolean;
  phase: number;
  checks?: Record<string, string | boolean>;
};

/**
 * DEVELOPMENT-ONLY status page for foundation smoke checks.
 */
export function DevStatusPage() {
  const [payload, setPayload] = useState<ReadyPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const response = await fetch('/readyz');
        const json = (await response.json()) as ReadyPayload;
        if (!cancelled) {
          setPayload(json);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load readiness');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <main className="mx-auto max-w-5xl px-6 py-12">
      <h1 className="text-2xl font-semibold">Development status</h1>
      <p className="mt-2 text-sm text-muted">
        Temporary Phase 1 page. Not a product feature. Polls <code>/readyz</code> only.
      </p>
      {loading ? <p className="mt-6 text-muted">Loading…</p> : null}
      {error ? (
        <p className="mt-6 text-csun-red" role="alert">
          {error}
        </p>
      ) : null}
      {payload ? (
        <pre className="mt-6 overflow-x-auto rounded-lg border border-border bg-surface p-4 text-xs">
          {JSON.stringify(payload, null, 2)}
        </pre>
      ) : null}
    </main>
  );
}
