import { Link, Outlet } from 'react-router-dom';
import { BadgeCheck } from 'lucide-react';
import { useRuntime } from '@/lib/RuntimeContext';

export function AppShell() {
  const runtime = useRuntime();

  return (
    <div className="min-h-dvh">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-4 px-6 py-4">
          <Link to="/" className="flex items-center gap-2 text-foreground no-underline">
            <BadgeCheck className="size-5 text-csun-red" aria-hidden />
            <span className="font-semibold tracking-tight">CSUN Career Center E-Badges</span>
          </Link>
          <nav aria-label="Foundation" className="flex items-center gap-4 text-sm">
            <Link to="/" className="text-muted no-underline hover:text-foreground">
              Foundation home
            </Link>
            {runtime.enableDevRoutes ? (
              <Link to="/dev/status" className="text-muted no-underline hover:text-foreground">
                Dev status
              </Link>
            ) : null}
          </nav>
        </div>
      </header>
      <Outlet />
    </div>
  );
}
