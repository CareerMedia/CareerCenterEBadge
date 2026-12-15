import { createContext, useContext, type ReactNode } from 'react';
import type { RuntimeInfo } from '@/lib/runtime';

const RuntimeContext = createContext<RuntimeInfo | null>(null);

export function RuntimeProvider({ value, children }: { value: RuntimeInfo; children: ReactNode }) {
  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): RuntimeInfo {
  const value = useContext(RuntimeContext);
  if (!value) {
    throw new Error('RuntimeProvider is required');
  }
  return value;
}
