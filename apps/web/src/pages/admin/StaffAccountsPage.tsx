import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiFetch } from '@/lib/api';
import { useAuth } from '@/lib/AuthContext';
import { cn } from '@/lib/utils';

type StaffRow = {
  id: string;
  email: string;
  displayName: string;
  status: 'invited' | 'active' | 'disabled';
  invitedAt: string | null;
  activatedAt: string | null;
  disabledAt: string | null;
  lastSignInAt: string | null;
  createdAt: string;
  updatedAt: string;
};

function statusLabel(status: StaffRow['status']): string {
  if (status === 'invited') return 'Invited';
  if (status === 'active') return 'Active';
  return 'Disabled';
}

function formatWhen(value: string | null): string {
  if (!value) return '—';
  try {
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short'
    }).format(new Date(value));
  } catch {
    return value;
  }
}

export function StaffAccountsPage() {
  const { staff: me } = useAuth();
  const [rows, setRows] = useState<StaffRow[]>([]);
  const [q, setQ] = useState('');
  const [status, setStatus] = useState<'all' | StaffRow['status']>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const dialogTitleId = useId();
  const searchId = useId();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams();
      if (q.trim()) params.set('q', q.trim());
      if (status !== 'all') params.set('status', status);
      const data = await apiFetch<{ staff: StaffRow[] }>(`/api/v1/staff?${params.toString()}`, {
        method: 'GET',
        csrf: false
      });
      setRows(data.staff);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load staff accounts.');
    } finally {
      setLoading(false);
    }
  }, [q, status]);

  useEffect(() => {
    void load();
  }, [load]);

  const activeCount = useMemo(() => rows.filter((row) => row.status === 'active').length, [rows]);

  async function inviteStaff(event: React.FormEvent) {
    event.preventDefault();
    setNotice(null);
    setError(null);
    setBusyId('invite');
    try {
      const result = await apiFetch<{
        invitationSent: boolean;
        deliveryMode: string;
        staff: { displayName: string };
      }>('/api/v1/staff/invitations', {
        method: 'POST',
        body: JSON.stringify({ email: inviteEmail, displayName: inviteName })
      });
      setInviteOpen(false);
      setInviteEmail('');
      setInviteName('');
      setNotice(
        result.invitationSent
          ? `Invitation email sent to ${result.staff.displayName}.`
          : `Invitation created for ${result.staff.displayName} (staging: no Auth email sent; deliveryMode=${result.deliveryMode}).`
      );
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Invitation failed.');
    } finally {
      setBusyId(null);
    }
  }

  async function runAction(id: string, path: string, confirmMessage: string) {
    if (!window.confirm(confirmMessage)) return;
    setBusyId(id);
    setError(null);
    setNotice(null);
    try {
      await apiFetch(path, { method: 'POST', body: '{}' });
      setNotice('Staff account updated.');
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="space-y-2">
          <h2 className="text-3xl font-semibold tracking-tight">Staff accounts</h2>
          <p className="max-w-2xl text-muted">
            Invitation-only staff access. All active staff share the same application permissions.
          </p>
        </div>
        <Button onClick={() => setInviteOpen(true)}>Invite staff</Button>
      </div>

      <div className="flex flex-wrap gap-3">
        <div className="min-w-[220px] flex-1 space-y-2">
          <Label htmlFor={searchId}>Search</Label>
          <Input
            id={searchId}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Name or email"
          />
        </div>
        <div className="space-y-2">
          <Label htmlFor="status-filter">Status</Label>
          <select
            id="status-filter"
            className="flex h-11 rounded-md border border-border bg-surface px-3 text-sm"
            value={status}
            onChange={(e) => setStatus(e.target.value as typeof status)}
          >
            <option value="all">All</option>
            <option value="active">Active</option>
            <option value="invited">Invited</option>
            <option value="disabled">Disabled</option>
          </select>
        </div>
      </div>

      {notice ? (
        <p
          className="rounded-md border border-border bg-surface-muted px-3 py-2 text-sm"
          role="status"
        >
          {notice}
        </p>
      ) : null}
      {error ? (
        <p
          className="rounded-md border border-[#f0c7cb] bg-[#fff5f5] px-3 py-2 text-sm text-[#8a1f28]"
          role="alert"
        >
          {error}
        </p>
      ) : null}

      <div className="overflow-x-auto rounded-lg border border-border bg-surface">
        <table className="min-w-full text-left text-sm">
          <caption className="sr-only">Staff accounts</caption>
          <thead className="border-b border-border bg-surface-muted/60 text-muted">
            <tr>
              <th className="px-4 py-3 font-medium">Name</th>
              <th className="px-4 py-3 font-medium">Email</th>
              <th className="px-4 py-3 font-medium">Status</th>
              <th className="px-4 py-3 font-medium">Updated</th>
              <th className="px-4 py-3 font-medium">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td className="px-4 py-6 text-muted" colSpan={5}>
                  Loading staff accounts…
                </td>
              </tr>
            ) : null}
            {!loading && rows.length === 0 ? (
              <tr>
                <td className="px-4 py-6 text-muted" colSpan={5}>
                  No staff accounts match the current filters.
                </td>
              </tr>
            ) : null}
            {rows.map((row) => (
              <tr key={row.id} className="border-b border-border last:border-0">
                <td className="px-4 py-3 font-medium">{row.displayName}</td>
                <td className="px-4 py-3">{row.email}</td>
                <td className="px-4 py-3">
                  <span
                    className={cn(
                      'inline-flex rounded-full border px-2 py-0.5 text-xs font-medium',
                      row.status === 'active' && 'border-[#b7d7bf] bg-[#f1f8f2] text-[#1f5b32]',
                      row.status === 'invited' && 'border-[#e6d7a8] bg-[#fff9e9] text-[#6a540f]',
                      row.status === 'disabled' && 'border-border bg-surface-muted text-muted'
                    )}
                  >
                    {statusLabel(row.status)}
                  </span>
                </td>
                <td className="px-4 py-3 text-muted">
                  {formatWhen(row.updatedAt || row.createdAt)}
                </td>
                <td className="px-4 py-3">
                  <div className="flex flex-wrap gap-2">
                    {row.status === 'invited' ? (
                      <>
                        <Button
                          variant="secondary"
                          disabled={busyId === row.id}
                          onClick={() =>
                            void runAction(
                              row.id,
                              `/api/v1/staff/${row.id}/resend-invitation`,
                              `Resend invitation for ${row.email}?`
                            )
                          }
                        >
                          Resend
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={busyId === row.id}
                          onClick={() =>
                            void runAction(
                              row.id,
                              `/api/v1/staff/${row.id}/cancel-invitation`,
                              `Cancel invitation for ${row.email}?`
                            )
                          }
                        >
                          Cancel
                        </Button>
                      </>
                    ) : null}
                    {row.status === 'active' ? (
                      <Button
                        variant="secondary"
                        disabled={
                          busyId === row.id ||
                          row.id === me?.id ||
                          (activeCount <= 1 && row.status === 'active')
                        }
                        onClick={() =>
                          void runAction(
                            row.id,
                            `/api/v1/staff/${row.id}/deactivate`,
                            `Disable staff access for ${row.email}?`
                          )
                        }
                      >
                        Disable
                      </Button>
                    ) : null}
                    {row.status === 'disabled' ? (
                      <Button
                        variant="secondary"
                        disabled={busyId === row.id}
                        onClick={() =>
                          void runAction(
                            row.id,
                            `/api/v1/staff/${row.id}/reactivate`,
                            `Reactivate staff access for ${row.email}?`
                          )
                        }
                      >
                        Reactivate
                      </Button>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {inviteOpen ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="presentation"
          onClick={() => setInviteOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby={dialogTitleId}
            className="w-full max-w-md rounded-lg border border-border bg-surface p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 id={dialogTitleId} className="text-xl font-semibold">
              Invite staff
            </h3>
            <p className="mt-2 text-sm text-muted">
              Creates an invitation-only account. Public self-registration remains disabled.
            </p>
            <form className="mt-5 space-y-4" onSubmit={inviteStaff}>
              <div className="space-y-2">
                <Label htmlFor="invite-name">Display name</Label>
                <Input
                  id="invite-name"
                  required
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="invite-email">Email</Label>
                <Input
                  id="invite-email"
                  type="email"
                  required
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                />
              </div>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" onClick={() => setInviteOpen(false)}>
                  Cancel
                </Button>
                <Button type="submit" disabled={busyId === 'invite'}>
                  {busyId === 'invite' ? 'Sending…' : 'Send invitation'}
                </Button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </div>
  );
}
