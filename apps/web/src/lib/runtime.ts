export type RuntimeInfo = {
  ok: boolean;
  appEnv: string;
  enableDevRoutes: boolean;
  phase: number;
  scope: string;
  platformReady: boolean;
};

export async function fetchRuntime(): Promise<RuntimeInfo> {
  const response = await fetch('/api/v1/runtime');
  if (!response.ok) {
    throw new Error(`Runtime metadata unavailable (${response.status})`);
  }
  return (await response.json()) as RuntimeInfo;
}
