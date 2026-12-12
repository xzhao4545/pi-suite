import { getSelectListTheme, type ExtensionContext, type KeybindingsManager, type Theme } from '@earendil-works/pi-coding-agent';
import { Container, Input, Key, SelectList, Text, VStack, HStack, fuzzyFilter, matchesKey, truncateToWidth, visibleWidth,
  type SelectItem, type KeyId, type SelectListLayoutOptions, type TUI, type Component } from '@earendil-works/pi-tui';
import { sanitizeText } from '../runtime/text.ts';
import { ScrollView } from './scroll.ts';
import type { Dock } from './dock.ts';
import { InlineInput } from './inline-input.ts';
import { ActionBar, type DetailAction, type PendingActions } from './actions.ts';
import { commandFrame } from './frame.ts';
import { openReading, readingRows, readingText, readingWindow } from './reading.ts';
import { DoubleLeft, type ViewerNavigation } from './viewer/navigation.ts';
import { controlRows, cycle, divider, displayText, emptyRow, focusLabel, keyHint, paneHeading, readerHeading, recordStyle, selectedRow, separator, statusLabels, statusRow, titleRow, type BrowseChoice, type BrowseControl, type BrowseSelection, type DisplayText } from './browser-chrome.ts';
export type { BrowseChoice, BrowseControl, BrowseSelection } from './browser-chrome.ts';
import { detailsText, type StructuredDetails } from './structured-details.ts';

export interface BrowseItem extends SelectItem { search?: string; status?: string; display?: DisplayText; details?: () => string | StructuredDetails | Component | undefined }
export type BrowseLayout = Omit<SelectListLayoutOptions, 'truncatePrimary'> & {
  truncatePrimary?: (context: Parameters<NonNullable<SelectListLayoutOptions['truncatePrimary']>>[0] & {theme?: Theme}) => string;
};
/** Browsing is not tool pagination: active execution stays above even newly finished history. */
export function compareActivity<T extends { createdAt: string; startedAt?: string; lastUpdateAt?: string; endedAt?: string }>(a: T, b: T, active: (item: T) => boolean): number {
  const time = (item: T) => (!active(item) && item.endedAt) || item.lastUpdateAt || item.startedAt || item.createdAt;
  return Number(active(b)) - Number(active(a)) || time(b).localeCompare(time(a));
}
/** The list owns every command key; details is a reading mode and filter a text mode, both left with Esc. */
type BrowseFocus = 'list' | 'details' | 'filter';
export interface BrowseState { query: string; selected?: string; readers: Map<string, ScrollView>; focus?: BrowseFocus }
export const browseState = (): BrowseState => ({ query: '', readers: new Map() });
/** One page of a multi-page command: its own list state plus the shared page switcher. */
export interface BrowsePage { state: BrowseState; pages: BrowseChoice; navigation?: ViewerNavigation }
export interface BrowseOptions {
  /** Optional decoration after fuzzy ranking, without reloading the source rows. */
  decorateMatches?: (items: BrowseItem[]) => BrowseItem[];
  title: string; items: () => BrowseItem[]; state: BrowseState;
  /** Page tabs live in the title row and switch with 1–9 or [ ]; they are not a focus stop. */
  pages?: BrowseChoice;
  page?: string;
  /** Fixed scope for views such as the selected run's Jobs subtree. */
  scope?: string;
  /** Total before domain filters, when the page exposes a larger scope than items(). */
  total?: () => number;
  controls?: BrowseControl[];
  pending?: PendingActions;
  subscribe?: (refresh: (defer?: boolean) => void) => () => void;
  ticking?: () => boolean;
  /** Clock-driven sources without a stable row snapshot (e.g. schedules). */
  refreshOnTick?: boolean;
  actions?: (item: BrowseItem, done: (value?: string) => void) => DetailAction[];
  /** Enter always resolves the selected value; pages only name what that opens. */
  open?: string;
  selection?: (item: BrowseItem) => BrowseSelection;
  navigation?: ViewerNavigation;
  layout?: BrowseLayout;
  /** Use a full-width list and hide the Details shortcut when selection has no reader. */
  optionalDetails?: boolean;
}

/** A shared native list owns selection identities; details never become another data source. */
export class BrowserView extends Container {
  focused = true;
  readonly capturesViewportInput = true;
  private input = new Input({ prompt: '' });
  private list!: SelectList;
  private painted?: {items: BrowseItem[]; start: number; rows: number; view: SelectList};
  private source: BrowseItem[] = [];
  private items: BrowseItem[] = [];
  private indices = new Map<string, number>();
  private total = 0;
  private query?: string;
  private listRows = 0;
  private dirty = true;
  private deferred = false;
  private visibleRows = 8;
  private focus: BrowseFocus;
  private bar: ActionBar;
  private composer: InlineInput;
  private doubleLeft = new DoubleLeft();
  private actionOwner?: string;
  private reader?: ScrollView;
  private leftWidth = 0;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private clock?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;

  constructor(private tui: TUI, private options: BrowseOptions, private done: (value?: string) => void, private theme?: Theme, keys?: KeybindingsManager) {
    super();
    this.focus = options.state.focus ?? 'list';
    this.composer = new InlineInput(() => tui.requestRender(), theme, tui, keys);
    this.bar = new ActionBar(() => this.actions(), request => this.composer.open(request));
    this.input.setValue(options.state.query);
    this.update();
    // Lifecycle updates must be visible on the next paint or input. Streaming output
    // only changes live ordering, so it can wait for the existing repaint batch.
    const refresh = (defer = false) => {
      if (!defer) this.dirty = true;
      this.refreshTimer ??= setTimeout(() => {
        this.refreshTimer = undefined;
        if (this.deferred) this.dirty = true;
        this.deferred = false; tui.requestRender();
      }, 40);
      this.deferred ||= defer;
    };
    const off = options.subscribe?.(refresh), offPending = options.pending?.subscribe(refresh);
    this.unsubscribe = () => { off?.(); offPending?.(); };
    if (options.ticking) {
      this.clock = setInterval(() => {
        if (!options.ticking!()) return;
        if (options.refreshOnTick) this.dirty = true;
        else this.syncDetails();
        tui.requestRender();
      }, 1000);
      this.clock.unref();
    }
  }
  dispose(): void {
    this.doubleLeft.reset(); this.composer.dispose(); this.unsubscribe?.(); clearTimeout(this.refreshTimer); clearInterval(this.clock);
    for (const reader of this.options.state.readers.values()) reader.dispose();
  }
  override invalidate(): void { this.list.invalidate(); this.reader?.invalidate(); }
  getSelectedItem(): SelectItem | null { return this.list.getSelectedItem(); }
  private selectedItem(): BrowseItem | undefined { return (this.list?.getSelectedItem() as BrowseItem | null) ?? undefined; }
  private actions(): DetailAction[] {
    const item = this.selectedItem();
    return item ? this.options.actions?.(item, this.done) ?? [] : [];
  }
  private update(resetSelection = false): void {
    const query = this.options.state.query, rebuild = this.dirty || query !== this.query;
    if (resetSelection && !rebuild) {
      this.list.setSelectedIndex(0);
      this.syncDetails();
    }
    if (!rebuild && this.listRows === this.visibleRows) return;
    const previous = this.selectedItem()?.value ?? this.options.state.selected;
    const oldIndex = previous === undefined ? 0 : this.indices.get(previous) ?? 0;
    const reset = resetSelection || this.query !== undefined && query !== this.query;
    if (this.dirty) {
      this.source = this.options.items().map(item => ({ ...item, label: item.display ? displayText(item.display, this.theme) : sanitizeText(item.label).replace(/[\r\n\t]/g, ' '),
        description: item.description === undefined ? undefined : sanitizeText(item.description).replace(/[\r\n\t]/g, ' ') }));
      this.total = this.options.total?.() ?? this.source.length;
      this.dirty = false;
    }
    if (rebuild) {
      const matched = fuzzyFilter(this.source, query, item => item.search ?? `${item.label} ${item.description ?? ''}`);
      this.items = this.options.decorateMatches?.(matched) ?? matched;
      this.indices = new Map(this.items.map((item, index) => [item.value, index]));
      this.painted = undefined;
      this.query = query;
    }
    // Native SelectList owns navigation/scrolling; resize need only give it a new row budget.
    this.list = this.createList(this.items);
    this.listRows = this.visibleRows;
    const index = previous === undefined ? undefined : this.indices.get(previous);
    this.list.setSelectedIndex(reset ? 0 : index ?? oldIndex);
    this.list.onSelectionChange = () => this.syncDetails();
    this.list.onSelect = () => this.select();
    this.list.onCancel = () => this.done();
    if (rebuild) this.syncDetails();
    this.setFocus(this.focus);
  }
  private createList(items: BrowseItem[]): SelectList {
    return new SelectList(items, this.visibleRows, { ...getSelectListTheme(),
      selectedText: text => selectedRow(text, this.leftWidth, this.theme, this.active('list')) }, {
      ...this.options.layout, truncatePrimary: context => {
        const text = this.options.layout?.truncatePrimary?.({...context, theme: this.theme}) ?? truncateToWidth(context.text, context.maxWidth, '');
        return (context.item as BrowseItem).display ? text : recordStyle(text, (context.item as BrowseItem).status, this.theme);
      },
    });
  }
  private renderList(): string[] {
    const {minPrimaryColumnWidth: min, maxPrimaryColumnWidth: max} = this.options.layout ?? {};
    // Variable description columns need the full set for width measurement. For fixed columns,
    // paint only the native centered slice. The browser already clips the native overflow line.
    if (min !== undefined && max !== undefined && min !== max || this.items.length <= this.visibleRows) return this.list.render(this.leftWidth);
    const index = this.indices.get(this.selectedItem()!.value)!;
    const start = Math.max(0, Math.min(index - Math.floor(this.visibleRows / 2), this.items.length - this.visibleRows));
    if (this.painted?.items !== this.items || this.painted.start !== start || this.painted.rows !== this.visibleRows) {
      this.painted = {items: this.items, start, rows: this.visibleRows, view: this.createList(this.items.slice(start, start + this.visibleRows))};
    }
    this.painted.view.setSelectedIndex(index - start);
    return this.painted.view.render(this.leftWidth);
  }
  private setFocus(focus: BrowseFocus): void {
    this.focus = this.options.state.focus = focus === 'details' && !this.reader ? 'list' : focus;
    if (this.focus !== 'list') this.bar.disarm();
  }
  private active(focus: BrowseFocus): boolean {
    return this.focused && !this.composer.active && this.focus === focus && !(focus === 'details' && this.reader?.searching);
  }
  /** Native inputs own their cursor; the prefix consumes columns, never another layout row. */
  private inputRow(label: string, width: number, active: boolean, render: (width: number) => string): string {
    const prefix = `${focusLabel(label, active, this.theme)} `;
    return truncateToWidth(prefix + render(Math.max(1, width - visibleWidth(prefix))), width);
  }
  private syncDetails(): void {
    const item = this.selectedItem(), value = item?.value;
    this.options.state.selected = value;
    // A confirmation belongs to one record. Moving selection cannot stop the next one.
    if (value !== this.actionOwner) { this.bar.disarm(); this.actionOwner = value; }
    const details = item?.details?.();
    if (!item || details === undefined) { this.reader = undefined; return; }
    // Keep native wrapping and the reader's search/scroll state across unchanged details.
    const text = typeof details === 'string' ? sanitizeText(details) : 'rows' in details ? detailsText(details, this.theme) : undefined;
    this.reader = this.options.state.readers.get(item.value);
    if (this.reader && text !== undefined) this.reader.setText(text);
    else {
      const content = text === undefined ? details as Component : new Text(text, 0, 0);
      if (this.reader) this.reader.setContent(content);
      else { this.reader = new ScrollView(content); this.options.state.readers.set(item.value, this.reader); }
    }
  }
  private select(): void { const value = this.list.getSelectedItem()?.value; if (value !== undefined) this.done(value); }
  private setQuery(query: string): void { this.input.setValue(query); this.options.state.query = query; this.update(true); }
  private status(width: number): string {
    const { pages, controls = [], state, selection } = this.options, item = this.selectedItem();
    const page = pages ? pages.items().find(page => page.value === pages.selected())?.label ?? pages.selected() : this.options.page ?? 'List';
    // The new-output hint belongs to the Details heading; the status row keeps its width for page and selection.
    return statusRow(width, page, [...this.options.scope ? [this.options.scope] : [], ...statusLabels(controls), ...state.query ? [`/${state.query}`] : [], `${this.items.length}/${this.total}`],
      item && (selection?.(item) ?? { name: item.label }), this.theme);
  }
  private page(): string {
    return this.options.pages ? this.options.pages.items().find(page => page.value === this.options.pages!.selected())?.label ?? this.options.pages.selected()
      : this.options.page ?? this.options.title;
  }
  private empty(): string { return emptyRow(this.page(), this.options.controls ?? [], this.options.state.query, this.options.pages, this.theme); }
  private firstPage(): boolean {
    const { pages } = this.options;
    return !pages || pages.items()[0]?.value === pages.selected();
  }
  private showDetailsPane(): boolean { return !this.options.optionalDetails || this.reader !== undefined; }
  private navigation(): string {
    const hint = (key: string, action: string) => keyHint(key, action, this.theme);
    if (this.focus === 'filter') return `Type to filter · ${hint('↑↓', 'select')} · ${hint('Enter', 'keep')} · ${hint('Esc', 'clear')}`;
    const { pages, controls = [] } = this.options;
    const firstPage = this.firstPage();
    const close = this.options.navigation && firstPage ? [hint('←←', 'close')] : [];
    if (this.focus === 'details') return [...close,
      hint('Tab/Esc', 'list'), hint('↑↓ PgUp PgDn', 'scroll'), hint('/', 'search'), hint('n/N', 'next')].join(' · ');
    return [...close, hint('Esc', this.options.state.query ? 'clear filter' : this.options.navigation ? 'back' : 'close'),
      ...pages ? [hint(`1-${Math.min(9, pages.items().length)} / ${firstPage ? '→' : '← →'} / [ ]`, 'page')] : [],
      ...controls.map(control => hint(control.key, control.label.toLowerCase())), hint('/', 'filter'),
      ...this.showDetailsPane() ? [hint('Tab', 'details')] : []].join(' · ');
  }
  private help(): string {
    const confirmation = this.bar.hint(this.theme);
    if (confirmation) return confirmation;
    if (!this.items.length) return this.empty();
    // Reading and text modes do not own record shortcuts; advertise only keys they can execute.
    if (this.focus === 'filter') return [keyHint('Enter', 'keep filter', this.theme), keyHint('Esc', 'clear filter', this.theme)].join(' · ');
    return [keyHint('Enter', (this.options.open ?? 'open').toLowerCase(), this.theme),
      ...this.focus === 'list' ? [this.bar.render(this.theme)] : []].filter(Boolean).join(' · ');
  }
  override render(width: number): string[] {
    const total = readingRows(this.tui);
    this.update();
    this.composer.focused = this.focused;
    this.input.focused = this.active('filter');
    if (this.reader) this.reader.search.focused = this.focused && !this.composer.active && this.focus === 'details' && this.reader.searching;
    const header = [titleRow(this.options.title, this.options.pages, width, this.theme, this.options.page), ...controlRows(this.options.controls ?? [], width, this.theme)];
    const filter = this.focus === 'filter' || this.options.state.query;
    const headerRows = 2 + header.length + Number(Boolean(filter));
    const composerRows = this.composer.active && this.composer.multiline
      ? this.composer.renderRows(width, Math.max(1, total - headerRows - 5)) : [];
    const footerRows = composerRows.length || 1;
    const height = Math.max(0, total - headerRows - footerRows - 3);
    const split = width >= 80 && this.showDetailsPane();
    this.leftWidth = split ? Math.min(52, Math.floor(width * 0.45)) : width;
    const listHeight = split ? height : this.reader ? Math.min(height, this.focus === 'details' ? 2 : Math.max(2, Math.floor(height / 2))) : height;
    this.visibleRows = Math.max(1, listHeight - 1);
    this.update();
    const listLines = readingWindow([paneHeading('List', this.leftWidth, this.active('list'), this.theme),
      ...this.items.length ? this.renderList() : [this.empty()]], listHeight);
    const detailsHeight = split ? height : height - listHeight;
    const detailsWidth = split ? width - this.leftWidth - 3 : width;
    const detailBody = this.reader?.viewport(detailsWidth, Math.max(0, detailsHeight - 1), () => this.tui.requestRender()) ?? [];
    const detailLines = readingWindow([this.reader ? readerHeading('Details', this.reader.position, this.reader.hasNewOutput, detailsWidth, this.theme, this.active('details'))
      : paneHeading('Details', detailsWidth, false, this.theme), ...detailBody], detailsHeight);
    // HStack combines already-bounded native list/reader output. It does not measure
    // a live ScrollView twice at different widths or maintain another scroll offset.
    const body = split ? new HStack([
      {component: readingText(() => listLines), basis: this.leftWidth, shrink: 0},
      {component: readingText(() => readingWindow([], height).map(() => divider(' │ ', this.theme))), basis: 3, shrink: 0},
      {component: readingText(() => detailLines), basis: detailsWidth, shrink: 0},
    ]).render(width) : [...listLines, ...this.reader ? detailLines : []];
    const navigation = this.composer.active ? composerRows.length ? composerRows : [this.inputRow('Input', width, this.focused, space => this.composer.render(space) ?? '')]
      : this.reader?.searching && this.focus === 'details' ? this.textInput('Search', this.reader.search, width) : [this.navigation()];
    const border = commandFrame(width, [], this.theme)[0];
    const frame = new VStack([
      readingText(() => [border, ...header, ...filter ? this.textInput('Filter:', this.input, width) : [], this.status(width)]),
      readingText(() => body), readingText(() => [separator(width, this.theme), ...navigation,
        this.composer.active ? this.composer.help() : this.composer.render(width) ?? this.help(), border]),
    ]);
    this.options.state.focus = this.focus;
    return readingWindow(frame.render(width), total);
  }
  /** Native inputs still own keyboard editing and their cursor; labels consume only columns. */
  private textInput(label: string, input: Input, room: number): string[] {
    return [this.inputRow(label, room, Boolean(input.focused), width => input.focused ? input.render(width)[0] ?? '' : truncateToWidth(input.getValue(), width))];
  }
  handleInput(data: string): void {
    const { navigation } = this.options;
    const canClose = this.firstPage() && !this.composer.active && this.focus !== 'filter' && !this.reader?.searching;
    if (!canClose) this.doubleLeft.reset();
    if (this.composer.handleInput(data)) { this.bar.disarm(); return; }
    if (navigation && canClose && this.doubleLeft.handle(data)) {
      navigation.close(); this.bar.disarm(); this.done(); return;
    }
    this.update();
    const nav = [Key.up, Key.down, Key.pageUp, Key.pageDown].some(key => matchesKey(data, key));
    if (this.focus !== 'list') this.bar.disarm();
    if (this.focus === 'details') {
      if (this.reader?.searching) this.reader.handleInput(data);
      else if (matchesKey(data, Key.escape) || matchesKey(data, Key.tab)) this.focus = 'list';
      else if (matchesKey(data, Key.enter)) this.select();
      else this.reader?.handleInput(data);
    } else if (this.focus === 'filter') {
      // Enter keeps the query and returns command keys to the list; Esc discards it.
      if (matchesKey(data, Key.escape)) { this.setQuery(''); this.focus = 'list'; }
      else if (matchesKey(data, Key.enter) || matchesKey(data, Key.tab)) this.focus = 'list';
      else if (nav) this.list.handleInput(data);
      else { this.input.handleInput(data); this.options.state.query = this.input.getValue(); this.update(true); }
    } else this.listInput(data, nav);
    this.setFocus(this.focus);
    this.tui.requestRender();
  }
  /** Enter is owned by the frame, never by a record action. */
  private listInput(data: string, nav: boolean): void {
    const { pages, controls = [] } = this.options;
    if (matchesKey(data, Key.enter)) { this.bar.disarm(); this.select(); return; }
    // ActionBar clears a pending confirmation on any key it does not own.
    if (this.bar.handleInput(data)) return;
    if (matchesKey(data, Key.escape)) { if (this.options.state.query) this.setQuery(''); else this.done(); }
    else if (matchesKey(data, Key.tab)) { if (this.reader) this.focus = 'details'; }
    else if (matchesKey(data, '/')) this.focus = 'filter';
    else if (nav) this.list.handleInput(data);
    else if (pages && (matchesKey(data, ']') || matchesKey(data, Key.right))) cycle(pages, this.done);
    // '[' still wraps; Left is reserved for the close gesture on the first page.
    else if (pages && (matchesKey(data, '[') || (!this.firstPage() && matchesKey(data, Key.left)))) cycle(pages, this.done, -1);
    else {
      const page = pages?.items().find((_page, index) => index < 9 && matchesKey(data, String(index + 1) as KeyId));
      const control = controls.find(control => matchesKey(data, control.key));
      if (page && page.value !== pages!.selected()) pages!.select(page.value, this.done);
      else if (control) { cycle(control, this.done); this.dirty = true; }
    }
  }
}

export async function browse(ctx: ExtensionContext, dock: Dock, options: BrowseOptions): Promise<string | undefined> {
  dock.setDetail(true);
  try { return await openReading<string | undefined>(ctx, (tui, theme, keys, done) => new BrowserView(tui, options, done, theme, keys)); }
  finally { dock.setDetail(false); }
}
