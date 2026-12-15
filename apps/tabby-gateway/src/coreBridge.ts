export interface CoreDropFilesEvent {
  paths: string[];
  nx: number;
  ny: number;
}

export interface CoreFocusNotificationEvent {
  serviceId: string;
  notifId?: string;
}

export interface CoreWorkspaceUpdatedEvent {
  updatedAt: string;
}

export type CoreBridgeEvent =
  | { type: 'drop-files'; data: CoreDropFilesEvent }
  | { type: 'focus-notification'; data: CoreFocusNotificationEvent }
  | { type: 'workspace-updated'; data: CoreWorkspaceUpdatedEvent };

/**
 * Lightweight internal pub/sub hub allowing tabby-gateway to push real-time
 * RDP-like actions (native drag-and-drop file injection, OS notification click
 * routing, instant workspace sync signals) to the internal Electron tabby-core process over loopback SSE.
 */
export class CoreBridge {
  private readonly listeners = new Set<(evt: CoreBridgeEvent) => void>();

  subscribe(listener: (evt: CoreBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  hasSubscribers(): boolean {
    return this.listeners.size > 0;
  }

  private broadcast(evt: CoreBridgeEvent): boolean {
    if (this.listeners.size === 0) return false;
    let delivered = false;
    for (const listener of this.listeners) {
      try {
        listener(evt);
        delivered = true;
      } catch {
        // ignore broken SSE subscriber
      }
    }
    return delivered;
  }

  dispatchDropFiles(payload: CoreDropFilesEvent): boolean {
    return this.broadcast({ type: 'drop-files', data: payload });
  }

  dispatchFocusNotification(payload: CoreFocusNotificationEvent): boolean {
    return this.broadcast({ type: 'focus-notification', data: payload });
  }

  dispatchWorkspaceUpdated(updatedAt: string): boolean {
    return this.broadcast({ type: 'workspace-updated', data: { updatedAt } });
  }

  closeAll(): void {
    this.listeners.clear();
  }
}
