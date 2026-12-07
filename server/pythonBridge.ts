import { spawn, ChildProcessWithoutNullStreams } from 'child_process';
import readline from 'readline';
import { randomUUID } from 'crypto';

interface PendingCall {
  resolve: (value: any) => void;
  reject: (reason?: any) => void;
  timer: NodeJS.Timeout;
}

class PythonQuantBridge {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, PendingCall>();
  private rl: readline.Interface | null = null;
  private restarting = false;
  private shuttingDown = false;

  private ensureWorker() {
    if (this.shuttingDown) return;
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      return;
    }

    this.proc = spawn('python3', ['-m', 'quant_engine.worker'], {
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed);
        const entry = this.pending.get(msg.id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(msg.id);
          if (msg.ok) {
            entry.resolve(msg.result);
          } else {
            entry.reject(new Error(msg.error || 'Python worker error'));
          }
        }
      } catch (err) {
        console.error('[PythonBridge] Failed to parse line:', err);
      }
    });

    this.proc.stderr.on('data', (chunk) => {
      const text = chunk.toString().trim();
      if (text) console.error('[PythonQuant stderr]', text);
    });

    this.proc.on('exit', (code) => {
      for (const [id, entry] of this.pending.entries()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`Python worker exited with code ${code}`));
        this.pending.delete(id);
      }
      this.proc = null;
      this.rl = null;
      if (!this.restarting && !this.shuttingDown) {
        this.restarting = true;
        setTimeout(() => {
          this.restarting = false;
          this.ensureWorker();
        }, 500);
      }
    });
  }

  public async call<T = any>(method: string, params: Record<string, any> = {}, timeoutMs = 25000): Promise<T> {
    const remoteUrl = process.env.PYTHON_ENGINE_URL?.trim();
    if (remoteUrl) {
      let parsedRemote: URL;
      try {
        parsedRemote = new URL(remoteUrl);
      } catch {
        throw new Error('Invalid PYTHON_ENGINE_URL configuration');
      }
      if (parsedRemote.protocol !== 'http:' && parsedRemote.protocol !== 'https:') {
        throw new Error('PYTHON_ENGINE_URL must use http: or https:');
      }
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      const engineToken = process.env.PYTHON_ENGINE_TOKEN?.trim();
      if (engineToken) {
        headers['X-Engine-Token'] = engineToken;
      }
      const res = await fetch(`${parsedRemote.toString().replace(/\/$/, '')}/rpc/${encodeURIComponent(method)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`Remote Python engine HTTP ${res.status}`);
      }
      const data = await res.json();
      return data.result as T;
    }

    this.ensureWorker();
    const id = randomUUID();

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Python call '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc!.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  public isAlive(): boolean {
    return Boolean(this.proc && !this.proc.killed && this.proc.exitCode === null);
  }

  public shutdown(): void {
    this.shuttingDown = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('Python worker shutting down'));
      this.pending.delete(id);
    }
    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    if (this.proc && !this.proc.killed) {
      this.proc.kill('SIGTERM');
    }
    this.proc = null;
    this.rl = null;
  }
}

export const pythonEngine = new PythonQuantBridge();
