import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const XCLIP_TIMEOUT_MS = 3000;
export const MAX_CLIPBOARD_TEXT_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_CLIPBOARD_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MB

export function isValidPng(buf: Buffer): boolean {
  return buf.length >= PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
}

function runXclipWrite(args: string[], input: Buffer, display: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // IMPORTANT: stdout/stderr MUST be 'ignore' because xclip forks a background holder
    // that inherits open pipes; piping stdout/stderr would hang until clipboard ownership changes.
    const child = spawn('xclip', args, {
      env: { ...process.env, DISPLAY: display },
      stdio: ['pipe', 'ignore', 'ignore'],
    });

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Clipboard write timed out'));
    }, XCLIP_TIMEOUT_MS);

    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`xclip exited with code ${code}`));
    });

    child.stdin.on('error', () => {
      // ignore EPIPE if xclip exits early
    });
    child.stdin.end(input);
  });
}

const MAX_CONCURRENT_CLIPBOARD_READS = 2;

function runXclipRead(
  args: string[],
  display: string,
  maxBytes: number,
  signal?: AbortSignal
): Promise<Buffer> {
  if (signal?.aborted) {
    return Promise.reject(new Error('Clipboard read aborted'));
  }
  return new Promise((resolve, reject) => {
    const child = spawn('xclip', args, {
      env: { ...process.env, DISPLAY: display },
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      reject(err);
    };

    const onAbort = () => fail(new Error('Clipboard read aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      fail(new Error('Clipboard read timed out'));
    }, XCLIP_TIMEOUT_MS);

    child.stdout.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new Error('Clipboard content exceeds size limit'));
        return;
      }
      chunks.push(chunk);
    });

    child.once('error', (err) => {
      fail(err);
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error(`xclip read exited with code ${code}`));
    });
  });
}

export class ClipboardBusyError extends Error {
  constructor() {
    super('Clipboard bridge busy — please retry shortly');
    this.name = 'ClipboardBusyError';
  }
}

export class X11ClipboardBridge {
  private activeReads = 0;

  constructor(private readonly display: string = process.env.DISPLAY || ':1') {}

  public async setText(text: string): Promise<void> {
    const buf = Buffer.from(text, 'utf8');
    if (buf.length > MAX_CLIPBOARD_TEXT_BYTES) {
      throw new Error('Clipboard text exceeds 2 MB limit');
    }
    await runXclipWrite(['-selection', 'clipboard', '-t', 'UTF8_STRING', '-i'], buf, this.display);
  }

  public async setPngImage(pngBuffer: Buffer): Promise<void> {
    if (pngBuffer.length === 0 || pngBuffer.length > MAX_CLIPBOARD_IMAGE_BYTES) {
      throw new Error('Clipboard image must be between 1 byte and 25 MB');
    }
    if (!isValidPng(pngBuffer)) {
      throw new Error('Clipboard image must be a valid PNG');
    }
    await runXclipWrite(['-selection', 'clipboard', '-t', 'image/png', '-i'], pngBuffer, this.display);
  }

  /**
   * Places one or more verified File Vault files into the X11 clipboard as file URIs
   * so Ctrl+V inside WhatsApp, Telegram, Discord, Gmail, or Android SMS attaches them directly.
   */
  public async setFileUris(absPaths: string[]): Promise<void> {
    const uris = absPaths.map((p) => pathToFileURL(p).href);
    const uriList = `${uris.join('\r\n')}\r\n`;
    await runXclipWrite(
      ['-selection', 'clipboard', '-t', 'text/uri-list', '-i'],
      Buffer.from(uriList, 'utf8'),
      this.display
    );
  }

  public async readClipboard(signal?: AbortSignal): Promise<
    | { kind: 'image'; mimeType: 'image/png'; data: Buffer }
    | { kind: 'text'; mimeType: 'text/plain'; text: string }
    | { kind: 'empty' }
  > {
    if (this.activeReads >= MAX_CONCURRENT_CLIPBOARD_READS) {
      throw new ClipboardBusyError();
    }
    this.activeReads += 1;
    try {
      let targetsRaw: Buffer;
      try {
        targetsRaw = await runXclipRead(
          ['-selection', 'clipboard', '-t', 'TARGETS', '-o'],
          this.display,
          64 * 1024,
          signal
        );
      } catch {
        return { kind: 'empty' };
      }

      const targets = new Set(
        targetsRaw
          .toString('utf8')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      );

      if (targets.has('image/png')) {
        try {
          const png = await runXclipRead(
            ['-selection', 'clipboard', '-t', 'image/png', '-o'],
            this.display,
            MAX_CLIPBOARD_IMAGE_BYTES,
            signal
          );
          if (isValidPng(png)) {
            return { kind: 'image', mimeType: 'image/png', data: png };
          }
        } catch {
          // fallback to text if image read fails
        }
      }

      if (targets.has('UTF8_STRING') || targets.has('text/plain;charset=utf-8') || targets.has('STRING')) {
        const target = targets.has('UTF8_STRING')
          ? 'UTF8_STRING'
          : targets.has('text/plain;charset=utf-8')
            ? 'text/plain;charset=utf-8'
            : 'STRING';
        try {
          const data = await runXclipRead(
            ['-selection', 'clipboard', '-t', target, '-o'],
            this.display,
            MAX_CLIPBOARD_TEXT_BYTES,
            signal
          );
          return { kind: 'text', mimeType: 'text/plain', text: data.toString('utf8') };
        } catch {
          return { kind: 'empty' };
        }
      }

      return { kind: 'empty' };
    } finally {
      this.activeReads = Math.max(0, this.activeReads - 1);
    }
  }
}
