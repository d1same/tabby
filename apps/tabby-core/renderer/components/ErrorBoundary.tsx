import React from 'react';

interface State {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  public override state: State = { error: null };

  public static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  public override componentDidCatch(error: Error): void {
    console.error('[tabby-renderer] Unhandled UI error:', error);
  }

  public override render(): React.ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }

    return (
      <div
        className="app-shell"
        style={{
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
        }}
      >
        <div className="modal-panel" style={{ maxWidth: 460, padding: 24 }}>
          <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>Tabby UI encountered an error</h2>
          <p className="form-hint" style={{ margin: '0 0 14px' }}>
            Your apps and logins are safe. Reload the workspace shell to recover.
          </p>
          <pre
            style={{
              margin: '0 0 16px',
              padding: 10,
              borderRadius: 8,
              background: 'var(--bg-root)',
              border: '1px solid var(--border-subtle)',
              fontSize: 12,
              color: 'var(--danger)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
              maxHeight: 140,
              overflow: 'auto',
            }}
          >
            {this.state.error.message || 'Unexpected rendering error'}
          </pre>
          <button
            className="btn btn-primary"
            onClick={() => {
              this.setState({ error: null });
              window.location.reload();
            }}
          >
            Reload Workspace
          </button>
        </div>
      </div>
    );
  }
}
