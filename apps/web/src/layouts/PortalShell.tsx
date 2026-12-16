import { NavLink, Outlet } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useAuth } from '@/lib/AuthContext';
import { cn } from '@/lib/utils';

const linkClass = ({ isActive }: { isActive: boolean }) =>
  cn(
    'rounded-md px-3 py-2 text-sm font-medium transition-colors',
    isActive
      ? 'bg-surface-muted text-foreground'
      : 'text-muted hover:bg-surface-muted hover:text-foreground'
  );

export function PortalShell({ area }: { area: 'staff' | 'admin' }) {
  const { staff, logout } = useAuth();

  return (
    <div className="min-h-dvh bg-background">
      <header className="border-b border-border bg-surface">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 py-4">
          <div className="space-y-1">
            <p className="text-xs font-semibold tracking-[0.14em] text-csun-red uppercase">
              CSUN Career Center
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-lg font-semibold">
                {area === 'staff' ? 'Staff Portal' : 'Admin Portal'}
              </h1>
              <span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted">
                Phase 3 foundation
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-muted">{staff?.displayName}</p>
            <Button
              variant="secondary"
              onClick={() => {
                void logout().then(() => {
                  window.location.assign('/login');
                });
              }}
            >
              Sign out
            </Button>
          </div>
        </div>
        <nav className="mx-auto flex max-w-6xl gap-1 px-6 pb-3" aria-label="Portal">
          <NavLink to="/staff" className={linkClass} end>
            Staff home
          </NavLink>
          <NavLink to="/admin" className={linkClass} end>
            Admin home
          </NavLink>
          <NavLink to="/admin/staff" className={linkClass}>
            Staff accounts
          </NavLink>
        </nav>
      </header>
      <main className="mx-auto max-w-6xl px-6 py-8">
        <Outlet />
      </main>
    </div>
  );
}
