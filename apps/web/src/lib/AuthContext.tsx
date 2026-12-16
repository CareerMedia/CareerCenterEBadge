import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react';
import { apiFetch, clearClientCsrf, type StaffSession } from '@/lib/api';

type AuthState = {
  loading: boolean;
  staff: StaffSession | null;
  refresh: () => Promise<void>;
  setStaff: (staff: StaffSession | null) => void;
  logout: () => Promise<void>;
};

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [loading, setLoading] = useState(true);
  const [staff, setStaff] = useState<StaffSession | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await apiFetch<{ authenticated: boolean; staff?: StaffSession }>(
        '/api/v1/auth/session',
        { method: 'GET', csrf: false }
      );
      setStaff(data.authenticated && data.staff ? data.staff : null);
    } catch {
      setStaff(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    await apiFetch('/api/v1/auth/logout', { method: 'POST', body: '{}' });
    clearClientCsrf();
    setStaff(null);
  }, []);

  const value = useMemo(
    () => ({ loading, staff, refresh, setStaff, logout }),
    [loading, staff, refresh, logout]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components -- hook paired with provider
export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within AuthProvider');
  return ctx;
}
