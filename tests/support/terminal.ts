import { TuiMainScreen, type TUI, type Terminal } from "@earendil-works/pi-tui";
import { initTheme, type ExtensionUIContext, type Theme } from "@earendil-works/pi-coding-agent";

initTheme("dark", false);
export function terminal(rows = 24, columns = 40): TUI {
  const device: Terminal = {
    rows, columns, kittyProtocolActive: false,
    start() {}, stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  return new TuiMainScreen(device);
}

/** Shared SDK binding stub: execute the same widget factory boundary as interactive Pi. */
export function terminalUI(screen: TUI | (() => TUI) = terminal()): ExtensionUIContext {
  const tui = () => typeof screen === 'function' ? screen() : screen;
  const theme = globalThis[Symbol.for('@earendil-works/pi-coding-agent:theme') as unknown as keyof typeof globalThis] as unknown as Theme;
  const widgets = new Map<string, { dispose?(): void }>();
  const setWidget: ExtensionUIContext['setWidget'] = (key, content) => {
    widgets.get(key)?.dispose?.(); widgets.delete(key);
    if (typeof content === 'function') widgets.set(key, content(tui(), theme));
  };
  return { theme, setWidget, setTitle: (title: string) => tui().terminal.setTitle(title), setStatus() {}, notify() {},
    addAutocompleteProvider() {}, onTerminalInput: () => () => {}, getEditorText: () => '' } as unknown as ExtensionUIContext;
}
