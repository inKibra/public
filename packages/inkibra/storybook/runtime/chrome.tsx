/**
 * @inkibra/storybook - Chrome Runtime
 *
 * Parent window with 3-pane layout:
 * - Left: Story list organized by category with search, filters, collapsible groups
 * - Center: Iframe viewport for story rendering
 * - Right: Output panel showing story events
 */

import { manifest, storybookConfig } from 'virtual:storybook';
import {
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  StrictMode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';
import type { StorybookGlobals } from '../config';
import { STORYBOOK_MOUNT_META } from './html';
import type { StoryKind, StoryRecord, StoryRuntimeMode } from '../types';
import {
  type SbSetStoryMessage,
  isIframeMessage,
  SB_CONTROLS_HOST_ID,
} from './messages';

// ============================================================================
// Types
// ============================================================================

type OutputEntry = {
  id: number;
  storyId: string;
  data: unknown;
  timestamp: number;
};

type KindFilter = 'all' | StoryKind;

type StoryGroup = {
  category: string;
  stories: StoryRecord[];
};

type KindSubGroup = {
  kind: StoryKind;
  stories: StoryRecord[];
};

// ============================================================================
// URL / localStorage helpers
// ============================================================================

const LS_COLLAPSED_KEY = 'sb-collapsed-categories';
const LS_STORY_LIST_OPEN_KEY = 'sb-story-list-open';
const LS_STORY_LIST_WIDTH_KEY = 'sb-story-list-width';
const LS_OUTPUT_OPEN_KEY = 'sb-output-panel-open';
const LS_OUTPUT_WIDTH_KEY = 'sb-output-panel-width';
const STORY_LIST_DEFAULT_WIDTH = 280;
const STORY_LIST_MIN_WIDTH = 200;
const STORY_LIST_MAX_WIDTH = 560;
const STORY_LIST_COLLAPSED_WIDTH = 28;
const OUTPUT_PANEL_DEFAULT_WIDTH = 320;
const OUTPUT_PANEL_MIN_WIDTH = 240;
const OUTPUT_PANEL_MAX_WIDTH = 720;
const OUTPUT_PANEL_COLLAPSED_WIDTH = 28;

const workspaceMode = manifest.some((story) => story.environment !== undefined);
const embeddedMode =
  new URLSearchParams(window.location.search).get('sb_embedded') === '1';
/**
 * The path this Storybook is served under. A workspace worker is reached
 * through the catalog's own host, never its private port, so its routes
 * carry the catalog's mount.
 */
const mount =
  document
    .querySelector(`meta[name="${STORYBOOK_MOUNT_META}"]`)
    ?.getAttribute('content') ?? '';
function getUrlParam(key: string): string | null {
  return new URLSearchParams(window.location.search).get(key);
}

function setUrlParams(updates: Record<string, string | null>): void {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || value === '' || value === 'all') {
      url.searchParams.delete(key);
    } else {
      url.searchParams.set(key, value);
    }
  }
  window.history.replaceState({}, '', url.toString());
}

function getCollapsedCategories(): Set<string> {
  try {
    const raw = localStorage.getItem(LS_COLLAPSED_KEY);
    if (raw) return new Set(JSON.parse(raw) as string[]);
  } catch {
    /* ignore */
  }
  return new Set();
}

function saveCollapsedCategories(set: Set<string>): void {
  try {
    localStorage.setItem(LS_COLLAPSED_KEY, JSON.stringify([...set]));
  } catch {
    /* ignore */
  }
}

function clampOutputPanelWidth(width: number): number {
  return Math.min(
    OUTPUT_PANEL_MAX_WIDTH,
    Math.max(OUTPUT_PANEL_MIN_WIDTH, Math.round(width)),
  );
}

function clampStoryListWidth(width: number): number {
  return Math.min(
    STORY_LIST_MAX_WIDTH,
    Math.max(STORY_LIST_MIN_WIDTH, Math.round(width)),
  );
}

function getOutputPanelOpen(): boolean {
  try {
    const raw = localStorage.getItem(LS_OUTPUT_OPEN_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    /* ignore */
  }
  return true;
}

function saveOutputPanelOpen(open: boolean): void {
  try {
    localStorage.setItem(LS_OUTPUT_OPEN_KEY, open ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function getOutputPanelWidth(): number {
  try {
    const raw = localStorage.getItem(LS_OUTPUT_WIDTH_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return clampOutputPanelWidth(parsed);
    }
  } catch {
    /* ignore */
  }
  return OUTPUT_PANEL_DEFAULT_WIDTH;
}

function saveOutputPanelWidth(width: number): void {
  try {
    localStorage.setItem(
      LS_OUTPUT_WIDTH_KEY,
      String(clampOutputPanelWidth(width)),
    );
  } catch {
    /* ignore */
  }
}

function getStoryListOpen(): boolean {
  try {
    const raw = localStorage.getItem(LS_STORY_LIST_OPEN_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    /* ignore */
  }
  return true;
}

function saveStoryListOpen(open: boolean): void {
  try {
    localStorage.setItem(LS_STORY_LIST_OPEN_KEY, open ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function getStoryListWidth(): number {
  try {
    const raw = localStorage.getItem(LS_STORY_LIST_WIDTH_KEY);
    if (raw) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed)) return clampStoryListWidth(parsed);
    }
  } catch {
    /* ignore */
  }
  return STORY_LIST_DEFAULT_WIDTH;
}

function saveStoryListWidth(width: number): void {
  try {
    localStorage.setItem(
      LS_STORY_LIST_WIDTH_KEY,
      String(clampStoryListWidth(width)),
    );
  } catch {
    /* ignore */
  }
}

// ============================================================================
// Utilities
// ============================================================================

function getStoryIdFromUrl(): string | null {
  return getUrlParam('story');
}

function setStoryIdInUrl(storyId: string): void {
  const url = new URL(window.location.href);
  url.searchParams.set('story', storyId);
  window.history.pushState({}, '', url.toString());
}

function buildIframeSrc(
  storyId: string,
  sessionId: string,
  globals: StorybookGlobals,
): string {
  const iframeUrl = new URL(
    `${mount}/__sb/iframe.html`,
    window.location.origin,
  );
  iframeUrl.searchParams.set('story', storyId);
  iframeUrl.searchParams.set('sb_session', sessionId);
  iframeUrl.searchParams.set('sb_globals', JSON.stringify(globals));

  const params = new URLSearchParams(window.location.search);
  const forwardedParams = ['sb_mode', 'sb_controls'];

  for (const key of forwardedParams) {
    const value = params.get(key);
    if (value !== null) {
      iframeUrl.searchParams.set(key, value);
    }
  }

  return `${iframeUrl.pathname}?${iframeUrl.searchParams.toString()}`;
}

function getRuntimeModeFromUrl(): StoryRuntimeMode {
  const params = new URLSearchParams(window.location.search);
  const mode = params.get('sb_mode');
  if (mode === 'test' || mode === 'vrt') {
    return mode;
  }
  return 'dev';
}

function areControlsEnabled(runtimeMode: StoryRuntimeMode): boolean {
  const params = new URLSearchParams(window.location.search);
  if (params.get('sb_controls') === '0') return false;
  if (runtimeMode !== 'dev') return false;
  return true;
}

function getCurrentGlobalsFromUrl(): StorybookGlobals {
  const defaults = storybookConfig?.defaultGlobals ?? {};
  const controls = storybookConfig?.globalControls;
  const encoded =
    getUrlParam('sb_globals') ??
    (embeddedMode ? window.sessionStorage.getItem('sb-package-globals') : null);
  let requested: StorybookGlobals | undefined;

  if (encoded) {
    try {
      const parsed = JSON.parse(encoded);
      if (
        typeof parsed === 'object' &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        requested = parsed;
      }
    } catch {
      // Retain package defaults when a URL value cannot be read.
    }
  }

  if (!controls) {
    return requested ?? defaults;
  }

  const globals: StorybookGlobals = {};
  for (const [key, control] of Object.entries(controls)) {
    const selected = requested?.[key];
    const value =
      control.options.find(
        (option) => JSON.stringify(option) === JSON.stringify(selected),
      ) ??
      defaults[key] ??
      control.options[0];
    if (value !== undefined) {
      globals[key] = value;
    }
  }
  return globals;
}

/**
 * Group stories by category, then sub-group by kind within each category.
 */
function groupByCategory(stories: readonly StoryRecord[]): StoryGroup[] {
  const groups = new Map<string, StoryRecord[]>();

  for (const story of stories) {
    const category = story.meta.category || 'Uncategorized';
    const list = groups.get(category) || [];
    list.push(story);
    groups.set(category, list);
  }

  const sortedCategories = Array.from(groups.keys()).sort();

  return sortedCategories.map((category) => ({
    category,
    stories: groups.get(category)!.sort((a, b) => a.id.localeCompare(b.id)),
  }));
}

function getKindSubGroups(stories: StoryRecord[]): KindSubGroup[] {
  const byKind = new Map<StoryKind, StoryRecord[]>();
  for (const s of stories) {
    const list = byKind.get(s.kind) || [];
    list.push(s);
    byKind.set(s.kind, list);
  }
  // Order: page > component > scenario
  const order: StoryKind[] = ['page', 'component', 'scenario'];
  const result: KindSubGroup[] = [];
  for (const kind of order) {
    const list = byKind.get(kind);
    if (list && list.length > 0) {
      result.push({ kind, stories: list });
    }
  }
  return result;
}

function getUniqueCategories(stories: readonly StoryRecord[]): string[] {
  const set = new Set<string>();
  for (const s of stories) set.add(s.meta.category || 'Uncategorized');
  return Array.from(set).sort();
}

const kindLabels: Record<StoryKind, string> = {
  page: 'Pages',
  component: 'Components',
  scenario: 'Scenarios',
};

// ============================================================================
// Styles (inline)
// ============================================================================

const styles = {
  container: {
    display: 'grid',
    height: '100vh',
    background: '#f9fafb',
  } as const,

  leftPane: {
    position: 'relative',
    background: '#ffffff',
    borderRight: '1px solid #e5e7eb',
    overflow: 'auto',
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
  } as const,

  leftPaneCollapsed: {
    background: '#f9fafb',
    borderRight: '1px solid #e5e7eb',
    display: 'flex',
    alignItems: 'stretch',
    justifyContent: 'center',
  } as const,

  centerPane: {
    display: 'flex',
    flexDirection: 'column',
    background: '#ffffff',
    overflow: 'hidden',
    minWidth: 0,
  } as const,

  rightPane: {
    position: 'relative',
    background: '#ffffff',
    borderLeft: '1px solid #e5e7eb',
    overflow: 'auto',
    padding: 16,
    display: 'flex',
    flexDirection: 'column',
    gap: 16,
    minWidth: 0,
  } as const,

  rightPaneCollapsed: {
    background: '#f9fafb',
    borderLeft: '1px solid #e5e7eb',
    display: 'flex',
    alignItems: 'stretch',
    justifyContent: 'center',
  } as const,

  paneHeaderRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  } as const,

  paneHeaderButton: {
    height: 24,
    minWidth: 24,
    padding: '0 6px',
    borderRadius: 6,
    border: '1px solid #e5e7eb',
    background: '#ffffff',
    color: '#6b7280',
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    lineHeight: 1,
    flexShrink: 0,
  } as const,

  resizeHandle: {
    position: 'absolute',
    top: 0,
    width: 6,
    height: '100%',
    cursor: 'col-resize',
    touchAction: 'none',
    zIndex: 2,
  } as const,

  resizeHandleLeft: {
    right: 0,
  } as const,

  resizeHandleRight: {
    left: 0,
  } as const,

  resizeHandleActive: {
    background: 'rgba(37, 99, 235, 0.18)',
  } as const,

  collapsedToggle: {
    width: '100%',
    border: 'none',
    background: 'transparent',
    color: '#6b7280',
    cursor: 'pointer',
    padding: '12px 0',
    writingMode: 'vertical-rl' as const,
    textOrientation: 'mixed' as const,
    transform: 'rotate(180deg)',
    fontSize: 11,
    fontWeight: 600,
    letterSpacing: '0.08em',
    textTransform: 'uppercase' as const,
  } as const,

  sectionTitle: {
    fontSize: 11,
    fontWeight: 600,
    textTransform: 'uppercase' as const,
    letterSpacing: '0.05em',
    color: '#6b7280',
  } as const,

  controlsHost: {
    border: '1px solid #e5e7eb',
    borderRadius: 8,
    minHeight: 84,
    flexShrink: 0,
    padding: 12,
    background: '#fcfcfd',
  } as const,

  controlsEmpty: {
    color: '#9ca3af',
    fontSize: 12,
  } as const,

  header: {
    padding: '12px 16px',
    borderBottom: '1px solid #e5e7eb',
    fontSize: 12,
    fontWeight: 600,
    color: '#374151',
    background: '#f9fafb',
  } as const,

  // Sidebar search
  searchWrap: {
    padding: '10px 12px',
    borderBottom: '1px solid #e5e7eb',
  } as const,

  searchInput: {
    width: '100%',
    height: 32,
    padding: '0 10px',
    border: '1px solid #e5e7eb',
    borderRadius: 6,
    fontSize: 12,
    outline: 'none',
    background: '#f9fafb',
    color: '#111827',
  } as const,

  // Filter pills row
  filterRow: {
    display: 'flex',
    gap: 4,
    padding: '8px 12px',
    borderBottom: '1px solid #e5e7eb',
    flexWrap: 'wrap' as const,
  } as const,

  filterPill: {
    height: 24,
    padding: '0 10px',
    borderRadius: 12,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: '#e5e7eb',
    background: '#ffffff',
    color: '#6b7280',
    fontSize: 11,
    fontWeight: 500,
    cursor: 'pointer',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    whiteSpace: 'nowrap' as const,
    transition: 'all 120ms ease',
  } as const,

  filterPillActive: {
    background: '#eff6ff',
    borderColor: '#93c5fd',
    color: '#1d4ed8',
    fontWeight: 600,
  } as const,

  // Category section
  categoryRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: '8px 12px 8px 12px',
    cursor: 'pointer',
    userSelect: 'none' as const,
    borderBottom: '1px solid #f3f4f6',
    background: '#fafafa',
  } as const,

  categoryLabel: {
    fontSize: 11,
    fontWeight: 600,
    color: '#6b7280',
    textTransform: 'uppercase' as const,
    letterSpacing: '0.05em',
  } as const,

  categoryChevron: {
    fontSize: 10,
    color: '#9ca3af',
    transition: 'transform 150ms ease',
  } as const,

  categoryCount: {
    fontSize: 10,
    color: '#9ca3af',
    fontWeight: 400,
    marginLeft: 6,
  } as const,

  // Kind sub-group
  kindHeader: {
    padding: '6px 12px 4px 20px',
    fontSize: 10,
    fontWeight: 600,
    color: '#9ca3af',
    textTransform: 'uppercase' as const,
    letterSpacing: '0.06em',
  } as const,

  // Story item
  storyItem: {
    padding: '6px 12px 6px 32px',
    fontSize: 12,
    color: '#374151',
    cursor: 'pointer',
    border: 'none',
    background: 'transparent',
    width: '100%',
    textAlign: 'left' as const,
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    lineHeight: '1.4',
  } as const,

  storyItemSelected: {
    background: '#eff6ff',
    color: '#1d4ed8',
    fontWeight: 500,
  } as const,

  kindBadge: {
    fontSize: 9,
    fontWeight: 600,
    padding: '1px 5px',
    borderRadius: 3,
    textTransform: 'uppercase' as const,
    letterSpacing: '0.04em',
    flexShrink: 0,
  } as const,

  kindBadgePage: {
    background: '#dbeafe',
    color: '#1e40af',
  } as const,

  kindBadgeComponent: {
    background: '#fef3c7',
    color: '#92400e',
  } as const,

  kindBadgeScenario: {
    background: '#ede9fe',
    color: '#5b21b6',
  } as const,

  // Misc
  noResults: {
    padding: '24px 16px',
    textAlign: 'center' as const,
    color: '#9ca3af',
    fontSize: 12,
  } as const,

  storyList: {
    flex: 1,
    overflow: 'auto',
  } as const,

  iframe: {
    border: 0,
    width: '100%',
    height: '100%',
    flex: 1,
  } as const,

  outputEntry: {
    background: '#f9fafb',
    borderRadius: 4,
    padding: 12,
    fontSize: 12,
    fontFamily: 'monospace',
  } as const,

  outputTime: {
    color: '#6b7280',
    fontSize: 10,
    marginBottom: 4,
  } as const,

  outputData: {
    whiteSpace: 'pre-wrap' as const,
    wordBreak: 'break-all' as const,
    color: '#111827',
  } as const,

  errorBanner: {
    background: '#fef2f2',
    border: '1px solid #fecaca',
    borderRadius: 4,
    padding: 12,
    color: '#dc2626',
    fontSize: 12,
  } as const,

  metaSummary: {
    background: '#f0fdf4',
    border: '1px solid #bbf7d0',
    borderRadius: 4,
    padding: 12,
    fontSize: 12,
    color: '#166534',
  } as const,

  emptyState: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    height: '100%',
    color: '#9ca3af',
    fontSize: 14,
  } as const,
};

function getKindBadgeStyle(kind: StoryKind): CSSProperties {
  if (kind === 'page') return { ...styles.kindBadge, ...styles.kindBadgePage };
  if (kind === 'scenario')
    return { ...styles.kindBadge, ...styles.kindBadgeScenario };
  return { ...styles.kindBadge, ...styles.kindBadgeComponent };
}

// ============================================================================
// StoryList Component (search + filters + collapsible groups + kind sub-groups)
// ============================================================================

type StoryListProps = {
  open: boolean;
  width: number;
  resizing: boolean;
  groups: StoryGroup[];
  allStories: readonly StoryRecord[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  // Filter state (managed by parent)
  search: string;
  onSearchChange: (v: string) => void;
  kindFilter: KindFilter;
  onKindFilterChange: (v: KindFilter) => void;
  categoryFilter: string | null;
  onCategoryFilterChange: (v: string | null) => void;
  onClose: () => void;
  onOpen: () => void;
  onResizeStart: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onResizeBy: (delta: number) => void;
};

function StoryList({
  open,
  width,
  resizing,
  groups,
  allStories,
  selectedId,
  onSelect,
  search,
  onSearchChange,
  kindFilter,
  onKindFilterChange,
  categoryFilter,
  onCategoryFilterChange,
  onClose,
  onOpen,
  onResizeStart,
  onResizeBy,
}: StoryListProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(
    getCollapsedCategories,
  );
  const categories = useMemo(
    () => getUniqueCategories(allStories),
    [allStories],
  );

  const toggleCategory = useCallback((cat: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(cat)) next.delete(cat);
      else next.add(cat);
      saveCollapsedCategories(next);
      return next;
    });
  }, []);

  // Filter stories
  const filteredGroups = useMemo(() => {
    const searchLower = search.toLowerCase().trim();

    return groups
      .filter((g) => !categoryFilter || g.category === categoryFilter)
      .map((g) => {
        let stories = g.stories;
        if (kindFilter !== 'all') {
          stories = stories.filter((s) => s.kind === kindFilter);
        }
        if (searchLower) {
          stories = stories.filter(
            (s) =>
              (s.meta.label || s.id).toLowerCase().includes(searchLower) ||
              s.id.toLowerCase().includes(searchLower) ||
              (s.meta.components ?? []).some((c) =>
                c.toLowerCase().includes(searchLower),
              ),
          );
        }
        return { ...g, stories };
      })
      .filter((g) => g.stories.length > 0);
  }, [groups, kindFilter, categoryFilter, search]);

  const totalFiltered = filteredGroups.reduce(
    (n, g) => n + g.stories.length,
    0,
  );

  if (!open) {
    return (
      <div style={styles.leftPaneCollapsed} title="Show stories panel">
        <button
          type="button"
          aria-label="Show stories panel"
          style={styles.collapsedToggle}
          onClick={onOpen}
        >
          Stories
        </button>
      </div>
    );
  }

  return (
    <div style={styles.leftPane}>
      <div
        role="slider"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label="Resize stories panel"
        aria-valuemin={STORY_LIST_MIN_WIDTH}
        aria-valuemax={STORY_LIST_MAX_WIDTH}
        aria-valuenow={width}
        style={{
          ...styles.resizeHandle,
          ...styles.resizeHandleLeft,
          ...(resizing ? styles.resizeHandleActive : {}),
        }}
        onPointerDown={onResizeStart}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 32 : 16;
          if (event.key === 'ArrowRight') {
            event.preventDefault();
            onResizeBy(step);
          } else if (event.key === 'ArrowLeft') {
            event.preventDefault();
            onResizeBy(-step);
          } else if (event.key === 'Home') {
            event.preventDefault();
            onResizeBy(-STORY_LIST_MAX_WIDTH);
          } else if (event.key === 'End') {
            event.preventDefault();
            onResizeBy(STORY_LIST_MAX_WIDTH);
          }
        }}
      />
      {/* Header */}
      <div style={{ ...styles.header, ...styles.paneHeaderRow }}>
        <span>
          Stories
          <span style={{ fontWeight: 400, color: '#9ca3af', marginLeft: 8 }}>
            {totalFiltered}
          </span>
        </span>
        <button
          type="button"
          aria-label="Hide stories panel"
          title="Hide stories panel"
          style={styles.paneHeaderButton}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      {/* Search */}
      <div style={styles.searchWrap}>
        <input
          type="text"
          placeholder="Search stories..."
          value={search}
          onChange={(e) => onSearchChange(e.currentTarget.value)}
          style={styles.searchInput}
        />
      </div>

      {/* Kind filter pills */}
      <div style={styles.filterRow}>
        {(['all', 'page', 'component', 'scenario'] as KindFilter[]).map((k) => {
          const isActive = kindFilter === k;
          const label =
            k === 'all'
              ? 'All'
              : k === 'page'
                ? 'Pages'
                : k === 'component'
                  ? 'Components'
                  : 'Scenarios';
          // Count how many stories match this kind (after category + search)
          const count =
            k === 'all'
              ? totalFiltered
              : filteredGroups.reduce(
                  (n, g) => n + g.stories.filter((s) => s.kind === k).length,
                  0,
                );
          if (k !== 'all' && count === 0 && !isActive) return null;
          return (
            <button
              key={k}
              type="button"
              style={{
                ...styles.filterPill,
                ...(isActive ? styles.filterPillActive : {}),
              }}
              onClick={() =>
                onKindFilterChange(isActive && k !== 'all' ? 'all' : k)
              }
            >
              {label}
              <span style={{ opacity: 0.6 }}>{count}</span>
            </button>
          );
        })}
      </div>

      {/* Category filter pills */}
      <div style={{ ...styles.filterRow, paddingTop: 4, paddingBottom: 8 }}>
        <button
          type="button"
          style={{
            ...styles.filterPill,
            ...(!categoryFilter ? styles.filterPillActive : {}),
          }}
          onClick={() => onCategoryFilterChange(null)}
        >
          All categories
        </button>
        {categories.map((cat) => {
          const isActive = categoryFilter === cat;
          return (
            <button
              key={cat}
              type="button"
              style={{
                ...styles.filterPill,
                ...(isActive ? styles.filterPillActive : {}),
              }}
              onClick={() => onCategoryFilterChange(isActive ? null : cat)}
            >
              {cat}
            </button>
          );
        })}
      </div>

      {/* Story list */}
      <div style={styles.storyList}>
        {filteredGroups.length === 0 && (
          <div style={styles.noResults}>No stories match your filters.</div>
        )}

        {filteredGroups.map((group) => {
          const isCollapsed = collapsed.has(group.category);
          const subGroups = getKindSubGroups(group.stories);
          const hasMultipleKinds = subGroups.length > 1;

          return (
            <div key={group.category}>
              {/* Category header (click to collapse) */}
              <div
                style={styles.categoryRow}
                onClick={() => toggleCategory(group.category)}
              >
                <span>
                  <span style={styles.categoryLabel}>{group.category}</span>
                  <span style={styles.categoryCount}>
                    {group.stories.length}
                  </span>
                </span>
                <span
                  style={{
                    ...styles.categoryChevron,
                    transform: isCollapsed ? 'rotate(-90deg)' : 'rotate(0deg)',
                  }}
                >
                  ▾
                </span>
              </div>

              {/* Stories grouped by kind */}
              {!isCollapsed && (
                <>
                  {subGroups.map((sg) => (
                    <div key={sg.kind}>
                      {/* Kind sub-header (only if multiple kinds in this category) */}
                      {hasMultipleKinds && (
                        <div style={styles.kindHeader}>
                          {kindLabels[sg.kind]}
                        </div>
                      )}

                      {sg.stories.map((story) => (
                        <button
                          key={story.id}
                          type="button"
                          onClick={() => onSelect(story.id)}
                          style={{
                            ...styles.storyItem,
                            ...(hasMultipleKinds ? { paddingLeft: 40 } : {}),
                            ...(selectedId === story.id
                              ? styles.storyItemSelected
                              : {}),
                          }}
                        >
                          <span
                            style={{
                              flex: 1,
                              minWidth: 0,
                              whiteSpace: 'normal',
                              overflowWrap: 'anywhere',
                            }}
                          >
                            {story.meta.label || story.id}
                          </span>
                          <span style={getKindBadgeStyle(story.kind)}>
                            {story.kind}
                          </span>
                        </button>
                      ))}
                    </div>
                  ))}
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ============================================================================
// Package-global Controls
// ============================================================================

type GlobalControlsPanelProps = {
  globals: StorybookGlobals;
  onChange: (key: string, serializedValue: string) => void;
};

function GlobalControlsPanel({ globals, onChange }: GlobalControlsPanelProps) {
  const controls = storybookConfig?.globalControls;
  if (!controls) return null;

  return (
    <>
      <div style={styles.sectionTitle}>Environment</div>
      <div style={styles.controlsHost}>
        {Object.entries(controls).map(([key, control]) => (
          <label
            key={key}
            style={{
              display: 'block',
              color: '#374151',
              fontSize: 12,
              fontWeight: 600,
              marginBottom: 8,
            }}
          >
            {control.label}
            <select
              aria-label={control.label}
              onChange={(event) => onChange(key, event.currentTarget.value)}
              style={{
                display: 'block',
                marginTop: 4,
                width: '100%',
              }}
              value={JSON.stringify(globals[key])}
            >
              {control.options.map((option) => {
                const serializedOption = JSON.stringify(option);
                return (
                  <option key={serializedOption} value={serializedOption}>
                    {typeof option === 'object'
                      ? serializedOption
                      : String(option)}
                  </option>
                );
              })}
            </select>
          </label>
        ))}
      </div>
    </>
  );
}
// ============================================================================
// IframeViewport
// ============================================================================

type IframeViewportProps = {
  storyId: string | null;
  story: StoryRecord | null;
  previewStory: StoryRecord | null;
  onStoryChange: (storyId: string) => void;
  sessionId: string;
  globals: StorybookGlobals;
  iframeRef: RefObject<HTMLIFrameElement | null>;
  pointerEventsDisabled?: boolean;
  onSelect: (storyId: StoryRecord['id']) => void;
};

function IframeViewport({
  storyId,
  story,
  previewStory,
  onStoryChange,
  sessionId,
  globals,
  iframeRef,
  onSelect,
  pointerEventsDisabled = false,
}: IframeViewportProps) {
  const [view, setView] = useState<
    'preview' | 'usage' | 'api' | 'implementation'
  >('preview');
  const iframePointerEvents = pointerEventsDisabled ? 'none' : undefined;
  if (previewStory?.environment) {
    return (
      <WorkspaceViewport
        key={`${previewStory.id}:${sessionId}`}
        story={previewStory}
        onSelect={onSelect}
        onStoryChange={onStoryChange}
        pointerEventsDisabled={pointerEventsDisabled}
      />
    );
  }
  if (!storyId) {
    return (
      <div style={{ ...styles.centerPane, ...styles.emptyState }}>
        Select a story from the list
      </div>
    );
  }

  return (
    <div style={styles.centerPane}>
      <div style={styles.header}>{story?.meta.label ?? storyId}</div>
      <div style={styles.filterRow} aria-label="Story inspection">
        {(
          [
            { value: 'preview', label: 'Preview' },
            { value: 'usage', label: 'Usage' },
            { value: 'api', label: 'Props / API' },
            { value: 'implementation', label: 'Implementation' },
          ] as const
        ).map((item) => (
          <button
            key={item.value}
            type="button"
            aria-pressed={view === item.value}
            onClick={() => setView(item.value)}
            style={{
              ...styles.filterPill,
              ...(view === item.value ? styles.filterPillActive : {}),
            }}
          >
            {item.label}
          </button>
        ))}
        {view !== 'preview' && (
          <a
            href={
              `${mount}/__sb/source?` +
              new URLSearchParams({ story: storyId, view })
            }
            target="_blank"
            rel="noreferrer"
          >
            Open full page
          </a>
        )}
      </div>
      <iframe
        key={buildIframeSrc(previewStory?.id ?? storyId, sessionId, globals)}
        ref={iframeRef}
        src={buildIframeSrc(previewStory?.id ?? storyId, sessionId, globals)}
        allow="clipboard-write"
        onLoad={(event) => {
          if (!embeddedMode) return;
          const workspaceOrigin = getUrlParam('sb_workspace_origin');
          if (!workspaceOrigin) return;
          const previewDocument = event.currentTarget.contentDocument;
          if (!previewDocument) return;
          previewDocument.addEventListener('click', (click) => {
            if (
              click.defaultPrevented ||
              click.button !== 0 ||
              click.metaKey ||
              click.ctrlKey ||
              click.shiftKey ||
              click.altKey
            )
              return;
            const path = click.composedPath();
            const link = Array.from(previewDocument.links).find((candidate) =>
              path.includes(candidate),
            );
            if (!link) return;
            const destination = new URL(link.href);
            const currentLocation = new URL(previewDocument.URL);
            if (
              destination.hash &&
              destination.origin === currentLocation.origin &&
              destination.pathname === currentLocation.pathname &&
              destination.search === currentLocation.search
            )
              return;
            const id = destination.searchParams.get('story');
            if (
              destination.origin !== window.location.origin ||
              !manifest.some((record) => record.id === id)
            )
              return;
            click.preventDefault();
            if (id === null) return;
            const message: SbSetStoryMessage = {
              type: 'SB_SET_STORY',
              storyId: id,
            };
            window.parent.postMessage(message, workspaceOrigin);
          });
        }}
        style={{
          ...styles.iframe,
          display: view === 'preview' ? 'block' : 'none',
          pointerEvents: iframePointerEvents,
        }}
        title={`Story: ${storyId}`}
      />
      {view !== 'preview' && (
        <iframe
          src={
            `${mount}/__sb/source?` +
            new URLSearchParams({ story: storyId, view })
          }
          style={{ ...styles.iframe, pointerEvents: iframePointerEvents }}
          title={`Source: ${story?.meta.label ?? storyId}`}
          sandbox=""
        />
      )}
    </div>
  );
}

function WorkspaceViewport({
  story,
  pointerEventsDisabled,
  onSelect,
  onStoryChange,
}: Pick<
  IframeViewportProps,
  'pointerEventsDisabled' | 'onSelect' | 'onStoryChange'
> & { story: StoryRecord }) {
  const [preview, setPreview] = useState<
    | { state: 'starting' }
    | { state: 'loaded'; src: string }
    | { state: 'failed'; message: string }
  >({ state: 'starting' });
  const [attempt, setAttempt] = useState(0);
  const environmentFrame = useRef<HTMLIFrameElement>(null);
  useEffect(() => {
    if (preview.state !== 'loaded') return;
    const origin = new URL(preview.src).origin;
    const receive = (event: MessageEvent<unknown>) => {
      if (
        event.source !== environmentFrame.current?.contentWindow ||
        event.origin !== origin
      )
        return;
      const message = event.data;
      if (
        typeof message !== 'object' ||
        message === null ||
        !('type' in message) ||
        (message.type !== 'SB_SET_STORY' &&
          message.type !== 'SB_STORY_CHANGED') ||
        !('storyId' in message) ||
        typeof message.storyId !== 'string'
      )
        return;
      const destination = manifest.find(
        (record) =>
          record.environment?.packageId === story.environment?.packageId &&
          record.environment?.storyId === message.storyId,
      );
      if (destination) {
        if (message.type === 'SB_STORY_CHANGED') onStoryChange(destination.id);
        else onSelect(destination.id);
      }
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [preview, story, onSelect, onStoryChange]);
  useEffect(() => {
    const environment = story.environment;
    if (!environment) return;
    const controller = new AbortController();
    setPreview({ state: 'starting' });
    void (async () => {
      try {
        const response = await fetch(
          `/__sb/environment?${new URLSearchParams({ package: environment.packageId })}`,
          { signal: controller.signal },
        );
        const body = await response.text();
        if (!response.ok) {
          if (!controller.signal.aborted)
            setPreview({ state: 'failed', message: body });
          return;
        }
        // The catalog answers with a path on its own host, so the frame
        // loads wherever the catalog itself was reached.
        const url = new URL(body, window.location.href);
        url.searchParams.set('story', environment.storyId);
        url.searchParams.set('sb_embedded', '1');
        url.searchParams.set('sb_workspace_origin', window.location.origin);
        for (const key of ['sb_mode', 'sb_controls']) {
          const value = getUrlParam(key);
          if (value !== null) url.searchParams.set(key, value);
        }
        if (!controller.signal.aborted)
          setPreview({ state: 'loaded', src: url.href });
      } catch (cause) {
        if (!controller.signal.aborted)
          setPreview({
            state: 'failed',
            message: cause instanceof Error ? cause.message : String(cause),
          });
      }
    })();
    return () => controller.abort();
  }, [story, attempt]);
  return (
    <div style={styles.centerPane}>
      {preview.state === 'starting' && (
        <div role="status" style={styles.emptyState}>
          Preparing {story.environment?.packageId}…
        </div>
      )}
      {preview.state === 'failed' && (
        <div role="alert" style={styles.emptyState}>
          <h2>Package preview failed</h2>
          <pre>{preview.message}</pre>
          <button
            type="button"
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry environment
          </button>
        </div>
      )}
      {preview.state === 'loaded' && (
        <iframe
          ref={environmentFrame}
          src={preview.src}
          allow="clipboard-write"
          title={`Environment: ${story.environment?.packageId}`}
          style={{
            ...styles.iframe,
            pointerEvents: pointerEventsDisabled ? 'none' : undefined,
          }}
        />
      )}
    </div>
  );
}

// ============================================================================
// OutputPanel
// ============================================================================

type OutputPanelProps = {
  open: boolean;
  width: number;
  resizing: boolean;
  outputs: OutputEntry[];
  error: { message: string; stack?: string } | null;
  currentStory: StoryRecord | null;
  controlsEnabled: boolean;
  hasInputPanel: boolean;
  controlsKey: string;
  globals: StorybookGlobals;
  onGlobalChange: (key: string, serializedValue: string) => void;
  onClose: () => void;
  onOpen: () => void;
  onResizeStart: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onResizeBy: (delta: number) => void;
};

function OutputPanel({
  open,
  width,
  resizing,
  outputs,
  error,
  currentStory,
  controlsEnabled,
  hasInputPanel,
  controlsKey,
  globals,
  onGlobalChange,
  onClose,
  onOpen,
  onResizeStart,
  onResizeBy,
}: OutputPanelProps) {
  if (!open) {
    return (
      <div style={styles.rightPaneCollapsed} title="Show output panel">
        <button
          type="button"
          aria-label="Show output panel"
          style={styles.collapsedToggle}
          onClick={onOpen}
        >
          Output
        </button>
      </div>
    );
  }

  return (
    <div style={styles.rightPane}>
      <div
        role="slider"
        tabIndex={0}
        aria-orientation="horizontal"
        aria-label="Resize output panel"
        aria-valuemin={OUTPUT_PANEL_MIN_WIDTH}
        aria-valuemax={OUTPUT_PANEL_MAX_WIDTH}
        aria-valuenow={width}
        style={{
          ...styles.resizeHandle,
          ...styles.resizeHandleRight,
          ...(resizing ? styles.resizeHandleActive : {}),
        }}
        onPointerDown={onResizeStart}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 32 : 16;
          if (event.key === 'ArrowRight') {
            event.preventDefault();
            onResizeBy(step);
          } else if (event.key === 'ArrowLeft') {
            event.preventDefault();
            onResizeBy(-step);
          } else if (event.key === 'Home') {
            event.preventDefault();
            onResizeBy(-OUTPUT_PANEL_MAX_WIDTH);
          } else if (event.key === 'End') {
            event.preventDefault();
            onResizeBy(OUTPUT_PANEL_MAX_WIDTH);
          }
        }}
      />
      <div
        style={{
          ...styles.header,
          ...styles.paneHeaderRow,
          margin: '-16px -16px 0 -16px',
        }}
      >
        <span>Output</span>
        <button
          type="button"
          aria-label="Hide output panel"
          title="Hide output panel"
          style={styles.paneHeaderButton}
          onClick={onClose}
        >
          ×
        </button>
      </div>

      <GlobalControlsPanel globals={globals} onChange={onGlobalChange} />

      <div style={styles.sectionTitle}>Controls</div>
      <div
        key={controlsKey}
        id={SB_CONTROLS_HOST_ID}
        style={styles.controlsHost}
      >
        {!controlsEnabled && (
          <div style={styles.controlsEmpty}>
            Controls disabled outside dev mode.
          </div>
        )}
        {controlsEnabled && !hasInputPanel && (
          <div style={styles.controlsEmpty}>
            This story did not register an input panel.
          </div>
        )}
      </div>

      {currentStory && (
        <div style={styles.metaSummary}>
          <strong>{currentStory.meta.label}</strong>
          <div style={{ marginTop: 4, fontSize: 11, color: '#15803d' }}>
            Kind: {currentStory.kind} | Category:{' '}
            {currentStory.meta.category || 'none'}
          </div>
          {currentStory.meta.tags && currentStory.meta.tags.length > 0 && (
            <div style={{ marginTop: 4, fontSize: 11 }}>
              Tags: {currentStory.meta.tags.join(', ')}
            </div>
          )}
        </div>
      )}

      {error && (
        <div style={styles.errorBanner}>
          <strong>Error:</strong> {error.message}
          {error.stack && (
            <pre style={{ marginTop: 8, fontSize: 10, overflow: 'auto' }}>
              {error.stack}
            </pre>
          )}
        </div>
      )}

      {outputs.length === 0 && !error && (
        <div style={{ color: '#9ca3af', fontSize: 12 }}>
          No outputs yet. Interact with the story to see events here.
        </div>
      )}

      {outputs.map((entry) => (
        <div key={entry.id} style={styles.outputEntry}>
          <div style={styles.outputTime}>
            {new Date(entry.timestamp).toLocaleTimeString()}
          </div>
          <div style={styles.outputData}>
            {JSON.stringify(entry.data, null, 2)}
          </div>
        </div>
      ))}
    </div>
  );
}

// ============================================================================
// Main App
// ============================================================================

function ChromeApp() {
  const [selectedId, setSelectedId] = useState<string | null>(
    getStoryIdFromUrl,
  );
  const [previewId, setPreviewId] = useState(getStoryIdFromUrl);
  const [iframeSession, setIframeSession] = useState(1);
  const [outputs, setOutputs] = useState<OutputEntry[]>([]);
  const [error, setError] = useState<{
    message: string;
    stack?: string;
  } | null>(null);
  const [hasInputPanel, setHasInputPanel] = useState(false);
  const [globals, setGlobals] = useState<StorybookGlobals>(
    getCurrentGlobalsFromUrl,
  );
  const [outputPanelOpen, setOutputPanelOpen] = useState(getOutputPanelOpen);
  const [outputPanelWidth, setOutputPanelWidth] = useState(getOutputPanelWidth);
  const [outputPanelResizing, setOutputPanelResizing] = useState(false);
  const [storyListOpen, setStoryListOpen] = useState(getStoryListOpen);
  const [storyListWidth, setStoryListWidth] = useState(getStoryListWidth);
  const [storyListResizing, setStoryListResizing] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const outputIdRef = useRef(0);
  const sessionIdRef = useRef(`s${iframeSession}`);
  const outputPanelWidthRef = useRef(outputPanelWidth);
  const storyListWidthRef = useRef(storyListWidth);

  // Filter state — initialized from URL params
  const [search, setSearch] = useState(() => getUrlParam('sb_search') ?? '');
  const [kindFilter, setKindFilter] = useState<KindFilter>(() => {
    const v = getUrlParam('sb_kind');
    if (v === 'page' || v === 'component' || v === 'scenario') return v;
    return 'all';
  });
  const [categoryFilter, setCategoryFilter] = useState<string | null>(() =>
    getUrlParam('sb_cat'),
  );

  const groups = useMemo(() => groupByCategory(manifest), []);
  const runtimeMode = getRuntimeModeFromUrl();
  const controlsEnabled = areControlsEnabled(runtimeMode);
  const sessionId = `s${iframeSession}`;

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  useEffect(() => {
    outputPanelWidthRef.current = outputPanelWidth;
  }, [outputPanelWidth]);

  useEffect(() => {
    storyListWidthRef.current = storyListWidth;
  }, [storyListWidth]);

  const currentStory = useMemo(
    () => manifest.find((s: StoryRecord) => s.id === selectedId) || null,
    [selectedId],
  );
  const previewStory = useMemo(
    () => manifest.find((story) => story.id === previewId) ?? null,
    [previewId],
  );
  const handleStoryChange = useCallback((id: string) => {
    if (!manifest.some((story) => story.id === id)) return;
    setSelectedId(id);
    const url = new URL(window.location.href);
    url.searchParams.set('story', id);
    window.history.replaceState(null, '', url);
    if (embeddedMode) {
      const origin = getUrlParam('sb_workspace_origin');
      if (origin)
        window.parent.postMessage(
          { type: 'SB_STORY_CHANGED', storyId: id },
          origin,
        );
    }
  }, []);

  // Sync filter state to URL
  const handleSearchChange = useCallback((v: string) => {
    setSearch(v);
    setUrlParams({ sb_search: v || null });
  }, []);

  const handleKindFilterChange = useCallback((v: KindFilter) => {
    setKindFilter(v);
    setUrlParams({ sb_kind: v === 'all' ? null : v });
  }, []);

  const handleCategoryFilterChange = useCallback((v: string | null) => {
    setCategoryFilter(v);
    setUrlParams({ sb_cat: v });
  }, []);

  const handleGlobalChange = useCallback(
    (key: string, serializedValue: string) => {
      const value = JSON.parse(serializedValue);
      setGlobals((previous) => {
        const next = { ...previous, [key]: value };
        setUrlParams({ sb_globals: JSON.stringify(next) });
        window.sessionStorage.setItem(
          'sb-package-globals',
          JSON.stringify(next),
        );
        return next;
      });
    },
    [],
  );

  const handleSelectStory = useCallback((id: string) => {
    setSelectedId(id);
    setPreviewId(id);
    setStoryIdInUrl(id);
    setOutputs([]);
    setError(null);
    setHasInputPanel(false);
    setIframeSession((prev) => prev + 1);
  }, []);

  const handleOpenOutputPanel = useCallback(() => {
    setOutputPanelOpen(true);
    saveOutputPanelOpen(true);
  }, []);

  const handleCloseOutputPanel = useCallback(() => {
    setOutputPanelOpen(false);
    saveOutputPanelOpen(false);
  }, []);

  const handleOpenStoryList = useCallback(() => {
    setStoryListOpen(true);
    saveStoryListOpen(true);
  }, []);

  const handleCloseStoryList = useCallback(() => {
    setStoryListOpen(false);
    saveStoryListOpen(false);
  }, []);

  const handleOutputPanelResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const handle = event.currentTarget;
      const startX = event.clientX;
      const startWidth = outputPanelWidthRef.current;
      handle.setPointerCapture(event.pointerId);
      setOutputPanelResizing(true);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onPointerMove = (moveEvent: PointerEvent) => {
        const nextWidth = clampOutputPanelWidth(
          startWidth + (startX - moveEvent.clientX),
        );
        outputPanelWidthRef.current = nextWidth;
        setOutputPanelWidth(nextWidth);
      };

      const onPointerUp = (upEvent: PointerEvent) => {
        handle.releasePointerCapture(upEvent.pointerId);
        handle.removeEventListener('pointermove', onPointerMove);
        handle.removeEventListener('pointerup', onPointerUp);
        handle.removeEventListener('pointercancel', onPointerUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        setOutputPanelResizing(false);
        saveOutputPanelWidth(outputPanelWidthRef.current);
      };

      handle.addEventListener('pointermove', onPointerMove);
      handle.addEventListener('pointerup', onPointerUp);
      handle.addEventListener('pointercancel', onPointerUp);
    },
    [],
  );

  const handleOutputPanelResizeBy = useCallback((delta: number) => {
    const nextWidth = clampOutputPanelWidth(
      outputPanelWidthRef.current + delta,
    );
    outputPanelWidthRef.current = nextWidth;
    setOutputPanelWidth(nextWidth);
    saveOutputPanelWidth(nextWidth);
  }, []);

  const handleStoryListResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const handle = event.currentTarget;
      const startX = event.clientX;
      const startWidth = storyListWidthRef.current;
      handle.setPointerCapture(event.pointerId);
      setStoryListResizing(true);
      document.body.style.cursor = 'col-resize';
      document.body.style.userSelect = 'none';

      const onPointerMove = (moveEvent: PointerEvent) => {
        const nextWidth = clampStoryListWidth(
          startWidth + (moveEvent.clientX - startX),
        );
        storyListWidthRef.current = nextWidth;
        setStoryListWidth(nextWidth);
      };

      const onPointerUp = (upEvent: PointerEvent) => {
        handle.releasePointerCapture(upEvent.pointerId);
        handle.removeEventListener('pointermove', onPointerMove);
        handle.removeEventListener('pointerup', onPointerUp);
        handle.removeEventListener('pointercancel', onPointerUp);
        document.body.style.cursor = '';
        document.body.style.userSelect = '';
        setStoryListResizing(false);
        saveStoryListWidth(storyListWidthRef.current);
      };

      handle.addEventListener('pointermove', onPointerMove);
      handle.addEventListener('pointerup', onPointerUp);
      handle.addEventListener('pointercancel', onPointerUp);
    },
    [],
  );

  const handleStoryListResizeBy = useCallback((delta: number) => {
    const nextWidth = clampStoryListWidth(storyListWidthRef.current + delta);
    storyListWidthRef.current = nextWidth;
    setStoryListWidth(nextWidth);
    saveStoryListWidth(nextWidth);
  }, []);

  // Listen for messages from iframe
  useEffect(() => {
    function handleMessage(event: MessageEvent) {
      if (
        event.source !== iframeRef.current?.contentWindow ||
        event.origin !== window.location.origin
      )
        return;
      if (!isIframeMessage(event.data)) return;

      const msg = event.data;

      if (msg.sessionId && msg.sessionId !== sessionIdRef.current) {
        return;
      }

      switch (msg.type) {
        case 'SB_STORY_CHANGED':
          handleStoryChange(msg.storyId);
          break;
        case 'SB_READY':
          setError(null);
          break;

        case 'SB_OUTPUT': {
          const outputMsg = msg;
          setOutputs((prev) => [
            {
              id: ++outputIdRef.current,
              storyId: outputMsg.storyId,
              data: outputMsg.data,
              timestamp: outputMsg.timestamp,
            },
            ...prev.slice(0, 49),
          ]);
          break;
        }

        case 'SB_ERROR':
          setError({ message: msg.message, stack: msg.stack });
          break;

        case 'SB_REGISTER_INPUT':
          setHasInputPanel(msg.hasPanel);
          break;
      }
    }

    window.addEventListener('message', handleMessage);
    return () => window.removeEventListener('message', handleMessage);
  }, [handleStoryChange]);

  // Handle browser back/forward
  useEffect(() => {
    function handlePopState() {
      const id = getStoryIdFromUrl();
      if (id !== selectedId) {
        setSelectedId(id);
        setPreviewId(id);
        setOutputs([]);
        setError(null);
        setHasInputPanel(false);
        setIframeSession((prev) => prev + 1);
      }
      // Also restore filter state from URL on popstate
      setSearch(getUrlParam('sb_search') ?? '');
      const k = getUrlParam('sb_kind');
      setKindFilter(
        k === 'page' || k === 'component' || k === 'scenario' ? k : 'all',
      );
      setCategoryFilter(getUrlParam('sb_cat'));
      setGlobals(getCurrentGlobalsFromUrl());
    }

    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, [selectedId]);

  const leftColumnWidth = storyListOpen
    ? storyListWidth
    : STORY_LIST_COLLAPSED_WIDTH;
  const rightColumnWidth = outputPanelOpen
    ? outputPanelWidth
    : OUTPUT_PANEL_COLLAPSED_WIDTH;

  return (
    <div
      style={{
        ...styles.container,
        gridTemplateColumns: embeddedMode
          ? `1fr ${rightColumnWidth}px`
          : workspaceMode
            ? `${leftColumnWidth}px 1fr`
            : `${leftColumnWidth}px 1fr ${rightColumnWidth}px`,
      }}
    >
      {!embeddedMode && (
        <StoryList
          open={storyListOpen}
          width={storyListWidth}
          resizing={storyListResizing}
          groups={groups}
          allStories={manifest}
          selectedId={selectedId}
          onSelect={handleSelectStory}
          search={search}
          onSearchChange={handleSearchChange}
          kindFilter={kindFilter}
          onKindFilterChange={handleKindFilterChange}
          categoryFilter={categoryFilter}
          onCategoryFilterChange={handleCategoryFilterChange}
          onClose={handleCloseStoryList}
          onOpen={handleOpenStoryList}
          onResizeStart={handleStoryListResizeStart}
          onResizeBy={handleStoryListResizeBy}
        />
      )}
      <IframeViewport
        storyId={selectedId}
        story={currentStory}
        previewStory={previewStory}
        onStoryChange={handleStoryChange}
        sessionId={sessionId}
        globals={globals}
        iframeRef={iframeRef}
        onSelect={handleSelectStory}
        pointerEventsDisabled={outputPanelResizing || storyListResizing}
      />
      {!workspaceMode && (
        <OutputPanel
          open={outputPanelOpen}
          width={outputPanelWidth}
          resizing={outputPanelResizing}
          outputs={outputs}
          error={error}
          currentStory={currentStory}
          controlsEnabled={controlsEnabled}
          hasInputPanel={hasInputPanel}
          controlsKey={`${sessionId}:${JSON.stringify(globals)}`}
          globals={globals}
          onGlobalChange={handleGlobalChange}
          onClose={handleCloseOutputPanel}
          onOpen={handleOpenOutputPanel}
          onResizeStart={handleOutputPanelResizeStart}
          onResizeBy={handleOutputPanelResizeBy}
        />
      )}
    </div>
  );
}

// ============================================================================
// Mount
// ============================================================================

const container = document.getElementById('root');
if (container) {
  const root = createRoot(container);
  root.render(
    <StrictMode>
      <ChromeApp />
    </StrictMode>,
  );
}
