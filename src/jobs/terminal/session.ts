// Adapted from pi-interactive-shell 0.18.0 pty-session.ts (MIT, third-party/licenses/pi-interactive-shell.txt).
// pi-suite changes: output goes to the job's disk log instead of an in-memory raw buffer;
// process-tree stops are owned by the job backend, so this class only signals for disposal.
import { TerminalScreen } from './screen.ts';
import type { TerminalSnapshot } from './snapshot.ts';
import { buildCursorPositionResponse, buildPrimaryDeviceAttributesResponse, splitAroundDeviceQueries, type DeviceQuery } from './protocol.ts';
import { shellInvocation, type ResolvedShellConfig } from './shell.ts';
import { createPtyProcess, type PtyExitEvent, type PtyProcess } from '../backends/pty.ts';

type OutputBatch = { chunks: string[]; queryAfter?: DeviceQuery };

export interface PtySessionOptions {
  command: string; shellConfig: ResolvedShellConfig; cwd: string;
  cols?: number; rows?: number; scrollback?: number;
  /** Receives program output in order, before listeners; the job log sink. */
  sink: (data: string) => void;
}

export class PtyTerminalSession extends TerminalScreen {
  private ptyProcess: PtyProcess;
  private disposed = false;
  private exitEvent?: PtyExitEvent;
  private alternateScreen = false;
  private finalSnapshot?: TerminalSnapshot;
  private pending: OutputBatch[] = [];
  private draining = false;
  private dataListeners = new Set<(data: string) => void>();
  readonly exit = Promise.withResolvers<{ exitCode: number; signal?: number }>();

  constructor(private options: PtySessionOptions, spawnPty = createPtyProcess) {
    const { cols = 80, rows = 24, scrollback = 5000 } = options;
    super(cols, rows, scrollback);
    if (options.shellConfig.commandTransport === 'stdin') {
      throw new Error(`PTY jobs cannot use "${options.shellConfig.shell}" because it reads commands from stdin; set shellPath to Git Bash in Pi settings.json`);
    }
    this.xterm.buffer.onBufferChange(buffer => { if (buffer.type === 'alternate') this.alternateScreen = true; });
    const { args, env: shellEnv } = shellInvocation(options.shellConfig, options.command);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({ TERM: 'xterm-256color', ...shellEnv })) if (value !== undefined) env[key] = value;
    this.ptyProcess = spawnPty(options.shellConfig.shell, args, { name: 'xterm-256color', cols, rows, cwd: options.cwd, env });
    this.ptyProcess.onData(data => {
      if (this.disposed) return;
      const { segments, trailingText } = splitAroundDeviceQueries(typeof data === 'string' ? data : data.toString('utf8'));
      for (const segment of segments) this.enqueue(segment.text, segment.queryAfter);
      if (trailingText) this.enqueue(trailingText);
    });
    this.ptyProcess.onExit(event => {
      if (this.disposed || this.exitEvent) return;
      this.exitEvent = event;
      this.scheduleDrain();
    });
  }

  private enqueue(text: string, queryAfter?: DeviceQuery): void {
    if (this.disposed) return;
    // Log the original segments in arrival order, independently of xterm's write timer.
    if (text) {
      try { this.options.sink(text); }
      catch (error) { this.reportRenderFailure(error); return; }
    }
    if (this.disposed) return;
    let batch = this.pending.at(-1);
    if (!batch || batch.queryAfter) this.pending.push(batch = { chunks: [] });
    if (text) batch.chunks.push(text);
    batch.queryAfter = queryAfter;
    this.scheduleDrain();
  }

  private scheduleDrain(): void {
    if (this.draining) return;
    this.draining = true;
    setImmediate(() => void this.drainOutput());
  }

  private async drainOutput(): Promise<void> {
    while (!this.disposed && this.pending.length) {
      // Output arriving while xterm parses these batches collects for the next write,
      // avoiding a separate xterm timer (notably on Windows) for each PTY read.
      const ready = this.pending;
      this.pending = [];
      for (const { chunks, queryAfter } of ready) {
        if (this.disposed) break;
        try {
          if (chunks.length) await this.renderText(chunks.join(''));
          for (const text of chunks) {
            if (this.disposed) break;
            this.notifyData(text);
          }
          // A query ends its batch: it must observe all preceding text and no later text.
          if (!queryAfter || this.disposed) continue;
          const buffer = this.xterm.buffer.active;
          this.ptyProcess.write(queryAfter === 'cursor-position' ? buildCursorPositionResponse(buffer.cursorY + 1, buffer.cursorX + 1) : buildPrimaryDeviceAttributesResponse());
        } catch (error) { this.reportRenderFailure(error); }
      }
    }
    this.draining = false;
    // Exit is viewer metadata and can only settle after the last screen write completes.
    if (this.exitEvent) {
      const { exitCode, signal } = this.exitEvent;
      this.exit.resolve({ exitCode, signal: signal || undefined });
    }
  }

  private notifyData(text: string): void {
    try { for (const listener of [...this.dataListeners]) listener(text); }
    catch (error) { this.reportRenderFailure(error); }
  }

  private reportRenderFailure(error: unknown): void {
    if (!this.disposed) this.options.sink(`\n[pi-suite: terminal render failed: ${String(error)}]\n`);
  }

  onData(listener: (data: string) => void): () => void { this.dataListeners.add(listener); return () => this.dataListeners.delete(listener); }
  get pid(): number { return this.ptyProcess.pid; }
  get processExited(): boolean { return this.ptyProcess.processExited; }
  get fullScreen(): boolean { return this.alternateScreen; }

  write(data: string): void {
    if (this.disposed || this.exitEvent) throw new Error('Terminal no longer accepts input');
    this.ptyProcess.write(data);
  }
  override resize(cols: number, rows: number): void {
    if (this.disposed || (cols === this.cols && rows === this.rows) || cols < 1 || rows < 1) return;
    super.resize(cols, rows);
    if (!this.exitEvent) this.ptyProcess.resize(cols, rows);
  }

  /** Captured exactly once at settlement, independently of a viewer's scroll position. */
  override snapshot(): TerminalSnapshot { return this.finalSnapshot ??= super.snapshot(); }

  /** Signal only the PTY backend; the job backend performs group/tree stop and confirmation. */
  kill(signal: NodeJS.Signals = 'SIGKILL'): void { if (!this.disposed) this.ptyProcess.kill(signal); }
  /** History deletion, unlike closing a viewer, owns destruction of the saved buffer. */
  releaseScreen(): void { super.dispose(); }
  override get closed(): boolean { return this.disposed || !!this.exitEvent; }
  override dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.pending = [];
    try { this.ptyProcess.close(); } finally {
      this.visualChanged(); this.dataListeners.clear();
      // The ended owner retains its bounded xterm buffer for history scrolling. A viewer
      // only unsubscribes; it must never destroy a terminal still owned by the manager.
    }
  }
}
