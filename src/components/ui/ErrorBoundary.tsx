import * as React from 'react';
import { AlertBanner, Button } from './primitives.tsx';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return {
      hasError: true,
      message:
        error instanceof Error && error.message
          ? error.message
          : 'An unexpected rendering error occurred.',
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-[#F4F8FD] dark:bg-[#070E1A] flex items-center justify-center p-6">
          <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-[#22344D] bg-white dark:bg-[#0F1A2B] p-8 space-y-5 shadow-xs">
            <h1 className="font-display text-xl font-bold text-slate-900 dark:text-white">
              Something went wrong
            </h1>
            <AlertBanner tone="error" title="Application display interrupted">
              {this.state.message}
            </AlertBanner>
            <Button
              className="w-full"
              onClick={() => {
                this.setState({ hasError: false, message: '' });
                window.location.reload();
              }}
            >
              Reload PaySplit
            </Button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
