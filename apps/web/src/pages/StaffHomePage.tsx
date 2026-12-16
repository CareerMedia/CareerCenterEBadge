import { Link } from 'react-router-dom';
import { useAuth } from '@/lib/AuthContext';

export function StaffHomePage() {
  const { staff } = useAuth();
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h2 className="text-3xl font-semibold tracking-tight">Welcome, {staff?.displayName}</h2>
        <p className="max-w-2xl text-muted">
          This is the authenticated Staff Portal landing area for Phase 3. Credential workflows
          arrive in later phases. Use the Admin Portal to manage staff accounts.
        </p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <section className="rounded-lg border border-border bg-surface p-5">
          <h3 className="font-semibold">Session</h3>
          <p className="mt-2 text-sm text-muted">{staff?.email}</p>
          <p className="mt-1 text-sm text-muted">Status: active staff</p>
        </section>
        <section className="rounded-lg border border-border bg-surface p-5">
          <h3 className="font-semibold">Admin Portal</h3>
          <p className="mt-2 text-sm text-muted">Same session — no separate login required.</p>
          <Link className="mt-3 inline-block text-sm font-medium" to="/admin/staff">
            Manage staff accounts
          </Link>
        </section>
      </div>
    </div>
  );
}
