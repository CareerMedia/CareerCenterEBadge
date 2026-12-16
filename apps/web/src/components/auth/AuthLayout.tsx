import type { ReactNode } from 'react';

export function AuthLayout({
  title,
  subtitle,
  children,
  footer
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="min-h-dvh bg-background lg:grid lg:grid-cols-2">
      <aside className="relative hidden overflow-hidden bg-[#161616] text-white lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div
          className="pointer-events-none absolute inset-0 opacity-40"
          style={{
            background:
              'radial-gradient(circle at 20% 20%, rgba(210,32,48,0.45), transparent 45%), radial-gradient(circle at 80% 80%, rgba(255,255,255,0.08), transparent 40%)'
          }}
          aria-hidden
        />
        <div className="relative z-10 space-y-8">
          <img
            src="/brand/career-center-lockup.png"
            alt="CSUN Career Center"
            className="h-14 w-auto max-w-[280px] object-contain"
          />
          <div className="max-w-md space-y-3">
            <p className="text-sm font-medium tracking-[0.14em] text-white/70 uppercase">
              E-Badges
            </p>
            <h1 className="font-serif text-4xl leading-tight text-white">Staff access</h1>
            <p className="text-base leading-relaxed text-white/75">
              Secure sign-in for Career Center staff who manage digital credentials.
            </p>
          </div>
        </div>
        <p className="relative z-10 text-sm text-white/55">
          California State University, Northridge
        </p>
      </aside>

      <main className="flex min-h-dvh flex-col justify-center px-6 py-12 sm:px-10">
        <div className="mx-auto w-full max-w-md space-y-8">
          <div className="space-y-3 lg:hidden">
            <img
              src="/brand/career-center-lockup.png"
              alt="CSUN Career Center"
              className="h-12 w-auto object-contain"
            />
          </div>
          <div className="space-y-2">
            <h2 className="text-3xl font-semibold tracking-tight text-foreground">{title}</h2>
            {subtitle ? <p className="text-muted">{subtitle}</p> : null}
          </div>
          {children}
          {footer}
        </div>
      </main>
    </div>
  );
}
