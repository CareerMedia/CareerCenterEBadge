import { Construction } from 'lucide-react';

/**
 * DEVELOPMENT-ONLY foundation landing page.
 * Not the final Staff Portal, Admin Portal, or public credential experience.
 */
export function FoundationHomePage() {
  return (
    <main className="mx-auto max-w-5xl px-6 py-12">
      <div className="rounded-lg border border-border bg-surface p-8">
        <div className="mb-4 inline-flex items-center gap-2 rounded-md bg-surface-muted px-3 py-1 text-xs font-medium uppercase tracking-wide text-muted">
          <Construction className="size-3.5" aria-hidden />
          Phase 2 database foundation
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">V2 application foundation</h1>
        <p className="mt-3 max-w-2xl text-muted">
          This screen confirms the React + Vite + Tailwind foundation is running with the Phase 2
          Supabase database and storage foundation. Staff authentication, portals, credential
          verification, lookup, and issuance remain intentionally unimplemented.
        </p>
        <ul className="mt-6 list-disc space-y-2 pl-5 text-sm text-foreground">
          <li>No fabricated production statistics are shown.</li>
          <li>No student or recipient records are displayed.</li>
          <li>Legacy V1 remains available via separate start scripts.</li>
        </ul>
      </div>
    </main>
  );
}
