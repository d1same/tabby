import crypto from 'node:crypto';

export interface FilePickerOpenEvent {
  requestId: string;
  serviceId: string;
  serviceName: string;
  origin?: string;
  multiple: boolean;
  accept: string;
}

export interface FilePickerResult {
  cancelled: boolean;
  paths: string[];
  reason?: string;
}

export interface DownloadReadyEvent {
  fileName: string;
  path: string;
  size: number;
}

export type FilePickerHubEvent =
  | { type: 'file-picker'; data: FilePickerOpenEvent }
  | { type: 'file-picker-closed'; data: { requestId: string } }
  | { type: 'download-ready'; data: DownloadReadyEvent }
  | { type: 'clipboard-cleared'; data: { clearedAt: number } };

interface PendingPicker {
  event: FilePickerOpenEvent;
  resolve: (result: FilePickerResult) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

export class FilePickerHub {
  private readonly pending = new Map<string, PendingPicker>();
  private readonly listeners = new Set<(evt: FilePickerHubEvent) => void>();

  subscribe(listener: (evt: FilePickerHubEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  hasSubscribers(): boolean {
    return this.listeners.size > 0;
  }

  private broadcast(evt: FilePickerHubEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(evt);
      } catch {
        // ignore broken SSE subscriber
      }
    }
  }

  requestFiles(input: {
    serviceId?: string;
    serviceName?: string;
    origin?: string;
    multiple?: boolean;
    accept?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<FilePickerResult> {
    if (!this.hasSubscribers()) {
      return Promise.resolve({ cancelled: true, paths: [], reason: 'no-browser-client' });
    }
    if (input.signal?.aborted) {
      return Promise.resolve({ cancelled: true, paths: [], reason: 'caller-disconnected' });
    }

    // Cancel any stale prior picker so only one dialog is active at a time
    for (const oldId of Array.from(this.pending.keys())) {
      this.cancelRequest(oldId, 'superseded');
    }

    const requestId = crypto.randomBytes(16).toString('hex');
    const cleanOrigin = typeof input.origin === 'string' ? input.origin.trim().slice(0, 200) : '';
    const event: FilePickerOpenEvent = {
      requestId,
      serviceId: String(input.serviceId || '').slice(0, 80),
      serviceName: String(input.serviceName || 'Tabby').slice(0, 80),
      ...(cleanOrigin ? { origin: cleanOrigin } : {}),
      multiple: Boolean(input.multiple),
      accept: String(input.accept || '').slice(0, 300),
    };

    return new Promise<FilePickerResult>((resolve) => {
      const onAbort = () => {
        this.cancelRequest(requestId, 'caller-disconnected');
      };
      const timer = setTimeout(() => {
        this.cancelRequest(requestId, 'timeout');
      }, input.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      timer.unref();

      input.signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(requestId, {
        event,
        resolve: (result) => {
          input.signal?.removeEventListener('abort', onAbort);
          resolve(result);
        },
        timer,
      });
      this.broadcast({ type: 'file-picker', data: event });
    });
  }

  hasPending(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  resolveRequest(requestId: string, paths: string[]): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    entry.resolve({ cancelled: false, paths });
    this.broadcast({ type: 'file-picker-closed', data: { requestId } });
    return true;
  }

  cancelRequest(requestId: string, reason = 'cancelled'): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.pending.delete(requestId);
    entry.resolve({ cancelled: true, paths: [], reason });
    this.broadcast({ type: 'file-picker-closed', data: { requestId } });
    return true;
  }

  emitDownloadReady(evt: DownloadReadyEvent): void {
    this.broadcast({ type: 'download-ready', data: evt });
  }

  emitClipboardCleared(): void {
    this.broadcast({ type: 'clipboard-cleared', data: { clearedAt: Date.now() } });
  }

  closeAll(): void {
    for (const id of Array.from(this.pending.keys())) {
      this.cancelRequest(id, 'shutdown');
    }
    this.listeners.clear();
  }
}
