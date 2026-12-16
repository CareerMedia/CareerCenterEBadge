import { Construction } from 'lucide-react';
import { Link } from 'react-router-dom';

/**
 * Public foundation landing. Not the final marketing/public credential experience.
 */
export function FoundationHomePage() {
  return (
    <main className="mx-auto max-w-5xl px-6 py-12">
      <div className="rounded-lg border border-border bg-surface p-8">
        <div className="mb-4 inline-flex items-center gap-2 rounded-md bg-surface-muted px-3 py-1 text-xs font-medium tracking-wide text-muted uppercase">
          <Construction className="size-3.5" aria-hidden />
          Phase 3 authentication foundation
        </div>
        <h1 className="text-3xl font-semibold tracking-tight">E-Badges V2</h1>
        <p className="mt-3 max-w-2xl text-muted">
          Staff authentication and account management are available. Credential issuance, public
          verification, and final portal designs remain later-phase work.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link
            to="/login"
            className="inline-flex h-11 items-center justify-center rounded-md bg-csun-red px-4 text-sm font-medium text-csun-red-foreground no-underline hover:bg-[#b51b28] hover:no-underline"
          >
            Staff sign in
          </Link>
        </div>
        <ul className="mt-6 list-disc space-y-2 pl-5 text-sm text-foreground">
          <li>No fabricated production statistics are shown.</li>
          <li>No student or recipient records are displayed.</li>
          <li>Legacy V1 remains available via separate start scripts.</li>
        </ul>
      </div>
    </main>
  );
}
