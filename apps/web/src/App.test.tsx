import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';

describe('App foundation', () => {
  beforeEach(() => {
    cleanup();
    window.history.pushState({}, '', '/');
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/v1/runtime')) {
          return new Response(
            JSON.stringify({
              ok: true,
              appEnv: 'test',
              enableDevRoutes: true,
              phase: 1,
              scope: 'phase1-foundation',
              platformReady: false
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        return new Response('not found', { status: 404 });
      })
    );
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    window.history.pushState({}, '', '/');
  });

  it('renders the Phase 1 development surface', async () => {
    render(<App />);
    expect(
      await screen.findByRole('heading', { name: /V2 application foundation/i })
    ).toBeInTheDocument();
    expect(screen.getByText(/Phase 1 development surface/i)).toBeInTheDocument();
    expect(screen.queryByText(/issued credentials/i)).not.toBeInTheDocument();
  });

  it('navigates to not-found for unknown paths', async () => {
    window.history.pushState({}, '', '/definitely-missing');
    render(<App />);
    expect(await screen.findByRole('heading', { name: /Page not found/i })).toBeInTheDocument();
  });

  it('loads without the Dev status nav link when runtime disables diagnostics', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        return new Response(
          JSON.stringify({
            ok: true,
            appEnv: 'staging',
            enableDevRoutes: false,
            phase: 1,
            scope: 'phase1-foundation',
            platformReady: false
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      })
    );

    render(<App />);
    expect(
      await screen.findByRole('heading', { name: /V2 application foundation/i })
    ).toBeInTheDocument();
    expect(screen.queryAllByRole('link', { name: 'Dev status' })).toHaveLength(0);
  });
});
