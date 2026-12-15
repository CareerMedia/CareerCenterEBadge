import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

type Props = { children: ReactNode };
type State = { hasError: boolean };

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { hasError: false };

  static getDerivedStateFromError(): State {
    return { hasError: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('UI error boundary caught', error, info);
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <main className="mx-auto flex min-h-dvh max-w-lg flex-col justify-center gap-4 p-8">
          <h1 className="text-2xl font-semibold">Something went wrong</h1>
          <p className="text-muted">
            The page encountered an unexpected error. This is the V2 foundation shell, not a
            finished product screen.
          </p>
          <Button onClick={() => this.setState({ hasError: false })}>Try again</Button>
        </main>
      );
    }

    return this.props.children;
  }
}
