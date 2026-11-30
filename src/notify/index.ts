import type { EventEmitter } from 'node:events';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { isKeyRelease, parseKey, StdinBuffer, type TUI } from '@earendil-works/pi-tui';
import type { SuiteConfig } from '../runtime/config.ts';

export type FocusInput = Pick<EventEmitter, 'on' | 'off'> & { readonly readableFlowing: boolean | null };
type Focus = 'unknown' | 'focused' | 'unfocused';
const WIDGET = 'pi-suite:notify-terminal';

/** Writes one BEL when Pi waits for the user while the terminal is known to be in the background. */
export class CompletionNotifier {
  private focus: Focus = 'unknown';
  private ctx?: ExtensionContext;
  private input?: FocusInput;
  private tui?: TUI;
  private buffer?: StdinBuffer;
  private ownsFocusReporting = false;

  constructor(private config: () => SuiteConfig['notify'], private source?: FocusInput) {}

  bind(ctx: ExtensionContext): void {
    this.detach();
    if (ctx.mode !== 'tui') return;
    const input = this.source ?? (process.stdin.isTTY ? process.stdin : undefined);
    if (!input) return;
    this.ctx = ctx; this.input = input;
    input.on('pause', this.stop).on('resume', this.start);
    this.start();
  }

  private start = (): void => {
    const { ctx, input } = this;
    if (!ctx || input?.readableFlowing !== true || this.buffer) return;
    // The public widget factory receives the current renderer synchronously. Pi replaces
    // that object on mode changes, so reacquire it after every stdin handoff.
    ctx.ui.setWidget(WIDGET, tui => { this.tui = tui; return { render: () => [], invalidate() {} }; }, { placement: 'belowEditor' });
    ctx.ui.setWidget(WIDGET, undefined);
    if (!this.tui) return;
    this.buffer = new StdinBuffer();
    this.buffer.on('data', this.sequence); // A bracketed paste is emitted separately; its payload is not terminal input events.
    input.on('data', this.observe);
    if (this.tui.mode === 'regular') this.ownsFocusReporting = this.write('\x1b[?1004h');
  };

  private stop = (): void => {
    this.input?.off('data', this.observe);
    this.buffer?.destroy(); this.buffer = undefined;
    this.focus = 'unknown';
    if (this.ownsFocusReporting && this.tui?.mode === 'regular') this.write('\x1b[?1004l');
    this.ownsFocusReporting = false; this.tui = undefined;
  };

  detach(): void {
    this.input?.off('pause', this.stop).off('resume', this.start);
    this.stop(); this.ctx = undefined; this.input = undefined;
  }

  private observe = (chunk: string | Buffer): void => {
    try { this.buffer?.process(chunk); }
    catch (error) {
      this.focus = 'unknown';
      process.emitWarning(`pi-suite focus input: ${String(error)}`);
    }
  };

  private sequence = (data: string): void => {
    if (data === '\x1b[O') { this.focus = 'unfocused'; return; }
    // Ignore mouse/terminal replies and Kitty key releases. Plain Unicode text may
    // have no key identifier, but StdinBuffer still emits it as a single code unit.
    if (data === '\x1b[I' || (!isKeyRelease(data) && (parseKey(data) || data.length === 1 && data.charCodeAt(0) >= 0x80))) {
      this.focus = 'focused';
    }
  };

  /** Rings once when enabled and the terminal has reported that it lost focus. How it shows is up to the terminal. */
  show(): void {
    if (!this.tui || this.focus !== 'unfocused' || !this.config().enabled) return;
    this.write('\x07');
  }

  private write(sequence: string): boolean {
    try { this.tui!.terminal.write(sequence); return true; }
    catch (error) { process.emitWarning(`pi-suite terminal output: ${String(error)}`); return false; }
  }
}
