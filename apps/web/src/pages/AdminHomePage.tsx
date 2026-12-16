import { Link } from 'react-router-dom';

export function AdminHomePage() {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h2 className="text-3xl font-semibold tracking-tight">Admin Portal</h2>
        <p className="max-w-2xl text-muted">
          Phase 3 delivers staff account management. Template studios, issuance tools, and reporting
          belong to later phases and are intentionally omitted here.
        </p>
      </div>
      <section className="rounded-lg border border-border bg-surface p-5">
        <h3 className="font-semibold">Staff accounts</h3>
        <p className="mt-2 text-sm text-muted">
          Invite colleagues, review invitation status, and activate or disable staff access.
        </p>
        <Link className="mt-3 inline-block text-sm font-medium" to="/admin/staff">
          Open Staff Accounts
        </Link>
      </section>
    </div>
  );
}
