import { Link } from 'react-router-dom';

export function NotFoundPage() {
  return (
    <main className="mx-auto flex min-h-[70dvh] max-w-lg flex-col justify-center gap-4 px-6">
      <p className="text-sm font-medium uppercase tracking-wide text-muted">404</p>
      <h1 className="text-3xl font-semibold">Page not found</h1>
      <p className="text-muted">
        This route is not part of the Phase 2 foundation surface. Public credential and portal
        routes will be introduced in later phases.
      </p>
      <Link
        to="/"
        className="inline-flex w-fit items-center justify-center rounded-md bg-csun-red px-4 py-2 text-sm font-medium text-csun-red-foreground no-underline hover:bg-[#b51b28]"
      >
        Back to foundation home
      </Link>
    </main>
  );
}
