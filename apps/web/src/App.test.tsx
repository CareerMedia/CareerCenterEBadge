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
              phase: 3,
              scope: 'phase3-auth',
              platformReady: false
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/auth/session')) {
          return new Response(JSON.stringify({ ok: false, authenticated: false }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          });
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

  it('renders the Phase 3 foundation surface with staff sign-in', async () => {
    render(<App />);
    expect(await screen.findByRole('heading', { name: /E-Badges V2/i })).toBeInTheDocument();
    expect(screen.getByText(/Phase 3 authentication foundation/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Staff sign in/i })).toBeInTheDocument();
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
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/api/v1/runtime')) {
          return new Response(
            JSON.stringify({
              ok: true,
              appEnv: 'staging',
              enableDevRoutes: false,
              phase: 3,
              scope: 'phase3-auth',
              platformReady: false
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url.includes('/api/v1/auth/session')) {
          return new Response(JSON.stringify({ ok: false, authenticated: false }), {
            status: 401,
            headers: { 'content-type': 'application/json' }
          });
        }
        return new Response('not found', { status: 404 });
      })
    );

    render(<App />);
    expect(await screen.findByRole('heading', { name: /E-Badges V2/i })).toBeInTheDocument();
    expect(screen.queryAllByRole('link', { name: 'Dev status' })).toHaveLength(0);
  });
});
