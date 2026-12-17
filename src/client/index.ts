// Browser-side UI plugin for DeepSeek Harness (compiled to a single CJS factory
// wrapped in window.__ModuleLoader__.load). Runtime imports are strictly limited
// to "react" from DSH's preloaded PLATFORM_MODULES table.
declare function require(id: string): unknown
const React = require('react') as {
  createElement: (type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]) => unknown
  Fragment: unknown
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void]
  useEffect: (effect: () => void | (() => void), deps?: readonly unknown[]) => void
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: readonly unknown[]) => T
  useMemo: <T>(factory: () => T, deps: readonly unknown[]) => T
  useRef: <T>(initial: T) => { current: T }
}

const h = React.createElement
const NS = 'codex-memory'
const PANEL_ID = 'codex-memory'
const STYLE_ATTR = 'data-codex-memory-ui'
const API_PREFIX = '/dsh-codex-memory'
const POLL_MS = 15_000

interface ClientContextLike {
  slots: {
    inject(slotName: string, callback: () => void | (() => void)): void
    register(options: Record<string, unknown>, component: (props: Record<string, unknown>) => unknown): () => void
  }
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind(namespace: string): (key: string, params?: Record<string, unknown>) => string
  }
  effect(callback: () => void | (() => void), label?: string): void
  get(name: string): unknown
}

interface LayoutServiceLike {
  selectPanel?: (id: string) => void
}

interface FileEntry {
  path: string
  name: string
  lines: number
  bytes: number
  tokens: number
}

interface SkillEntry extends FileEntry {
  skillName: string
}

interface ScopeRow {
  id: string
  kind: 'global' | 'workspace'
  label: string
  cwd?: string
  pendingRawCount: number
  lastConsolidatedAt: number
  inProgress: boolean
  paused: boolean
  failCount: number
  lastError?: string
  batchLimit?: number
  route?: { provider: string; model: string }
  summaryTokens: number
  summaryMaxTokens: number
  files: {
    summary: FileEntry | null
    memory: FileEntry | null
    raw: FileEntry | null
    rollouts: FileEntry[]
    skills: SkillEntry[]
  }
}

interface SessionRow {
  id: string
  key: string
  cwd?: string
  workspaceScope?: string
  currentSeq: number
  lastProcessedSeq: number
  lastExtractedAt: number
  rolloutFile: string
  failCount: number
  lastError?: string
  active: boolean
}

interface ModelSummary {
  provider?: string
  model?: string
  reasoningEffort?: string
  hasCustomEndpoint: boolean
}

interface OverviewPayload {
  version: string
  mode: {
    scope: 'global' | 'workspace' | 'both'
    memoryDir: string
    summaryMaxTokens: number
    dynamicRecallMaxTokens?: number
    dynamicRecallLimit?: number
    pinSessionSummary?: boolean
    idleDelayMs: number
    minTurnsToExtract: number
    consolidateThreshold: number
    cooldownMs: number
    maxConsolidateIntervalMs: number
    enableGitBackup: boolean
    redactSecrets: boolean
    extractModel: ModelSummary | null
    consolidateModel: ModelSummary | null
  }
  totals: {
    scopes: number
    manuals: number
    summaries: number
    rollouts: number
    skills: number
    pendingRaw: number
    running: number
    errors: number
    paused: number
  }
  sessions: SessionRow[]
  scopes: ScopeRow[]
  updatedAt: number
}

interface SearchHit {
  path: string
  heading: string
  startLine: number
  endLine: number
  excerpt: string
  score: number
}

interface FileContentPayload {
  path: string
  scope: string
  content: string
  lines: number
  bytes: number
  tokens: number
}

const zh: Record<string, string> = {
  nav: '记忆',
  title: '记忆中心',
  subtitle: '实时查看跨会话记忆模式、后台管线状态与本地 Markdown 记忆库',
  refresh: '刷新',
  extractNow: '立即萃取',
  consolidateNow: '立即整合',
  addMemory: '记住一条',
  loading: '正在读取记忆状态…',
  loadError: '读取记忆状态失败',
  retry: '重试',
  modeCard: '记忆模式',
  modeBoth: '全局 + 工作区',
  modeGlobal: '仅全局',
  modeWorkspace: '仅工作区',
  budgetCard: '热层摘要预算',
  scheduleCard: '后台管线策略',
  healthCard: '知识库总览',
  gitOn: 'Git 快照已开',
  gitOff: 'Git 快照已关',
  redactOn: '密钥脱敏已开',
  redactOff: '密钥脱敏已关',
  manuals: '份手册',
  rollouts: '份复盘',
  skills: '份技能',
  pending: '条待整合',
  running: '整合运行中',
  paused: '已暂停',
  healthy: '正常待命',
  errorCount: '项异常',
  sessionsTitle: '会话萃取游标',
  sessionsEmpty: '暂无会话萃取记录',
  activeSession: '活跃',
  historicalSession: '历史',
  cursor: '游标',
  lastExtracted: '上次萃取',
  lastConsolidated: '上次整合',
  never: '尚未运行',
  searchPlaceholder: '检索 MEMORY.md、历史复盘与技能草稿（支持中英文）…',
  searchBtn: '搜索',
  clearSearch: '清空',
  kindAll: '全部',
  kindMemory: '手册',
  kindRollouts: '复盘',
  kindSkills: '技能',
  scopeAll: '全部作用域',
  searchEmpty: '未找到匹配的记忆条目',
  searchHits: '条命中',
  scopesTitle: '记忆作用域',
  globalLabel: '全局记忆',
  workspacePrefix: '工作区',
  coreFiles: '核心文档',
  summaryDoc: '热层摘要',
  memoryDoc: '长期手册',
  rawDoc: '待整合队列',
  rolloutDocs: '历史复盘',
  skillDocs: '技能草稿',
  gitSection: '版本快照',
  gitLog: '提交日志',
  gitDiff: '最近 Diff',
  emptyFile: '该文档尚未生成',
  selectFileHint: '从左侧选择一个记忆文件，或使用上方搜索框检索内容',
  copy: '复制全文',
  copied: '已复制',
  lineNumbers: '行号',
  rememberTitle: '写入一条高优先级长期记忆',
  rememberPlaceholder: '输入希望长期记住的偏好、项目约定或避坑规则…',
  rememberScope: '目标作用域',
  rememberSubmit: '保存并排队整合',
  cancel: '取消',
  queuedExtract: '已为当前会话排队后台萃取',
  queuedConsolidate: '已触发后台整合扫描',
  savedRemember: '已写入待整合队列并安排整合',
  noActiveSessions: '当前没有可萃取的活跃会话',
  footerTitle: '记忆状态',
  footerRunning: '整合中',
  footerError: '需检查',
  footerReady: '运行正常',
  tokensUnit: 'tok',
  linesUnit: '行',
  bytesUnit: 'B',
  idleLabel: '空闲',
  turnsLabel: '轮萃取',
  thresholdLabel: '条整合',
  cooldownLabel: '冷却',
  routeFollow: '跟随会话路由',
  dynamicRecallLabel: '动态召回',
  cachePinOn: '缓存锁定',
  addEntry: '+ 新增条目',
  addEntryTitle: '直接新增一条记忆到当前文档',
  addEntryPlaceholder: '输入一条希望立即生效的记忆内容…',
  addEntrySection: '归属章节',
  addEntryNewSection: '或输入新章节名（可选）',
  addEntrySubmit: '写入当前文件',
  deleteEntry: '删除',
  entryAdded: '已新增该记忆条目并立即生效',
  entryDeleted: '已删除该记忆条目',
  editableHint: '悬停任意记忆条可点击删除',
}

const en: Record<string, string> = {
  nav: 'Memory',
  title: 'Memory Center',
  subtitle: 'Inspect cross-session memory mode, pipeline state, and local Markdown memory files',
  refresh: 'Refresh',
  extractNow: 'Extract Now',
  consolidateNow: 'Consolidate',
  addMemory: 'Remember',
  loading: 'Loading memory state…',
  loadError: 'Failed to load memory state',
  retry: 'Retry',
  modeCard: 'Memory Mode',
  modeBoth: 'Global + Workspace',
  modeGlobal: 'Global Only',
  modeWorkspace: 'Workspace Only',
  budgetCard: 'Hot Summary Budget',
  scheduleCard: 'Background Pipeline',
  healthCard: 'Knowledge Inventory',
  gitOn: 'Git Backup On',
  gitOff: 'Git Backup Off',
  redactOn: 'Secret Redaction On',
  redactOff: 'Secret Redaction Off',
  manuals: 'manuals',
  rollouts: 'rollouts',
  skills: 'skills',
  pending: 'pending',
  running: 'Consolidating',
  paused: 'Paused',
  healthy: 'Healthy',
  errorCount: 'errors',
  sessionsTitle: 'Session Extraction Cursors',
  sessionsEmpty: 'No session extraction records yet',
  activeSession: 'Active',
  historicalSession: 'History',
  cursor: 'Cursor',
  lastExtracted: 'Last extract',
  lastConsolidated: 'Last consolidate',
  never: 'Never',
  searchPlaceholder: 'Search MEMORY.md, rollout summaries, and skills…',
  searchBtn: 'Search',
  clearSearch: 'Clear',
  kindAll: 'All',
  kindMemory: 'Manual',
  kindRollouts: 'Rollouts',
  kindSkills: 'Skills',
  scopeAll: 'All Scopes',
  searchEmpty: 'No matching memory entries found',
  searchHits: 'matches',
  scopesTitle: 'Memory Scopes',
  globalLabel: 'Global Memory',
  workspacePrefix: 'Workspace',
  coreFiles: 'Core Files',
  summaryDoc: 'Hot Summary',
  memoryDoc: 'Long-Term Manual',
  rawDoc: 'Pending Queue',
  rolloutDocs: 'Rollout Summaries',
  skillDocs: 'Skill Drafts',
  gitSection: 'Git Snapshots',
  gitLog: 'Commit Log',
  gitDiff: 'Recent Diff',
  emptyFile: 'This file has not been generated yet',
  selectFileHint: 'Select a memory file on the left or search above',
  copy: 'Copy',
  copied: 'Copied',
  lineNumbers: 'Lines',
  rememberTitle: 'Save a high-priority durable memory',
  rememberPlaceholder: 'Enter a lasting preference, project rule, or pitfall to remember…',
  rememberScope: 'Target scope',
  rememberSubmit: 'Save & Queue Consolidation',
  cancel: 'Cancel',
  queuedExtract: 'Queued background extraction for active sessions',
  queuedConsolidate: 'Queued background consolidation',
  savedRemember: 'Saved to pending queue and queued consolidation',
  noActiveSessions: 'No active sessions available to extract',
  footerTitle: 'Memory',
  footerRunning: 'Consolidating',
  footerError: 'Attention',
  footerReady: 'Active',
  tokensUnit: 'tok',
  linesUnit: 'lines',
  bytesUnit: 'B',
  idleLabel: 'idle',
  turnsLabel: 'turns',
  thresholdLabel: 'batch',
  cooldownLabel: 'cooldown',
  routeFollow: 'Follows session route',
  dynamicRecallLabel: 'Dynamic recall',
  cachePinOn: 'Cache pinned',
  addEntry: '+ Add Entry',
  addEntryTitle: 'Add a memory entry directly to this document',
  addEntryPlaceholder: 'Enter a memory rule or fact to add immediately…',
  addEntrySection: 'Section',
  addEntryNewSection: 'Or type a new section name (optional)',
  addEntrySubmit: 'Add to File',
  deleteEntry: 'Delete',
  entryAdded: 'Added memory entry',
  entryDeleted: 'Deleted memory entry',
  editableHint: 'Hover any bullet line to delete it',
}

const CSS = `
.dsh-cm-page {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-primary, #1f2329);
  background: var(--dsw-alias-bg-base, transparent);
  font-size: 13px;
  line-height: 1.55;
}
.dsh-cm-scroll {
  flex: 1;
  min-height: 0;
  overflow: auto;
  scrollbar-gutter: stable;
}
.dsh-cm-inner {
  max-width: 1080px;
  margin: 0 auto;
  padding: 24px clamp(18px, 3vw, 36px) 40px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
[data-platform='darwin'] .dsh-cm-inner {
  padding-top: calc(24px + var(--dsh-frame-top-clearance, 0px));
}
.dsh-cm-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.dsh-cm-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.dsh-cm-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}
.dsh-cm-title {
  margin: 0;
  font-size: 20px;
  line-height: 28px;
  font-weight: 600;
}
.dsh-cm-ver {
  font-size: 11px;
  line-height: 18px;
  padding: 0 7px;
  border-radius: 999px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12));
  color: var(--dsw-alias-label-secondary, #646a73);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.dsh-cm-sub {
  margin: 0;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #646a73);
}
.dsh-cm-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.dsh-cm-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 30px;
  padding: 0 11px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.24));
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease;
}
.dsh-cm-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12));
}
.dsh-cm-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.dsh-cm-btn-primary {
  border-color: rgba(77, 107, 254, 0.55);
  background: rgba(77, 107, 254, 0.12);
  color: var(--dsw-alias-brand-primary, #4d6bfe);
}
.dsh-cm-btn-primary:hover:not(:disabled) {
  background: rgba(77, 107, 254, 0.2);
}
.dsh-cm-toast {
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 12px;
  border: 1px solid rgba(77, 107, 254, 0.35);
  background: rgba(77, 107, 254, 0.08);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh-cm-toast-err {
  border-color: rgba(229, 72, 77, 0.45);
  background: rgba(229, 72, 77, 0.09);
  color: #d93025;
}
.dsh-cm-cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
}
.dsh-cm-card {
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.2));
  border-radius: 12px;
  padding: 12px 14px;
  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.04));
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.dsh-cm-card-label {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #8f959e);
  font-weight: 500;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dsh-cm-card-val {
  font-size: 15px;
  font-weight: 600;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
}
.dsh-cm-card-meta {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #646a73);
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.dsh-cm-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  line-height: 18px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12));
  color: var(--dsw-alias-label-secondary, #646a73);
}
.dsh-cm-pill-ok {
  background: rgba(16, 185, 129, 0.14);
  color: #10b981;
}
.dsh-cm-pill-run {
  background: rgba(77, 107, 254, 0.16);
  color: #4d6bfe;
}
.dsh-cm-pill-warn {
  background: rgba(245, 158, 11, 0.16);
  color: #d97706;
}
.dsh-cm-pill-err {
  background: rgba(239, 68, 68, 0.14);
  color: #ef4444;
}
.dsh-cm-bar {
  height: 5px;
  border-radius: 999px;
  background: rgba(127,127,127,0.16);
  overflow: hidden;
}
.dsh-cm-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: #4d6bfe;
  transition: width 200ms ease;
}
.dsh-cm-remember-box {
  border: 1px solid rgba(77, 107, 254, 0.35);
  border-radius: 12px;
  padding: 12px 14px;
  background: rgba(77, 107, 254, 0.04);
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.dsh-cm-textarea {
  width: 100%;
  min-height: 68px;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.28));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font: inherit;
  font-size: 13px;
  padding: 8px 10px;
  resize: vertical;
}
.dsh-cm-search-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
}
.dsh-cm-input {
  flex: 1;
  min-width: 220px;
  height: 34px;
  box-sizing: border-box;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font: inherit;
  font-size: 13px;
  padding: 0 11px;
  outline: none;
}
.dsh-cm-input:focus, .dsh-cm-textarea:focus, .dsh-cm-select:focus {
  border-color: #4d6bfe;
}
.dsh-cm-select {
  height: 34px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.26));
  background: var(--dsw-alias-bg-base, transparent);
  color: inherit;
  font: inherit;
  font-size: 12px;
  padding: 0 8px;
}
.dsh-cm-hits {
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.2));
  border-radius: 12px;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.03));
}
.dsh-cm-hit {
  text-align: left;
  width: 100%;
  border: 1px solid transparent;
  border-radius: 8px;
  padding: 8px 10px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.dsh-cm-hit:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1));
  border-color: var(--dsw-alias-border-l1, rgba(127,127,127,0.18));
}
.dsh-cm-hit-head {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
  font-size: 12px;
  font-weight: 600;
}
.dsh-cm-hit-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11px;
  color: #4d6bfe;
  font-weight: 500;
}
.dsh-cm-hit-excerpt {
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, #646a73);
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}
.dsh-cm-explorer {
  display: grid;
  grid-template-columns: 270px minmax(0, 1fr);
  gap: 12px;
  min-height: 420px;
}
@media (max-width: 820px) {
  .dsh-cm-explorer {
    grid-template-columns: 1fr;
  }
}
.dsh-cm-pane {
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.2));
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.03));
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
}
.dsh-cm-nav-scroll {
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  overflow: auto;
  max-height: 620px;
}
.dsh-cm-scope-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.dsh-cm-scope-tab {
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.24));
  border-radius: 8px;
  padding: 4px 9px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #646a73);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-cm-scope-tab-active {
  background: rgba(77, 107, 254, 0.14);
  border-color: rgba(77, 107, 254, 0.5);
  color: var(--dsw-alias-label-primary, inherit);
  font-weight: 600;
}
.dsh-cm-group-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--dsw-alias-label-tertiary, #8f959e);
  text-transform: uppercase;
  letter-spacing: 0.03em;
  margin: 4px 4px 2px;
}
.dsh-cm-file-item {
  width: 100%;
  text-align: left;
  border: 0;
  border-radius: 8px;
  padding: 6px 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 12px;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.dsh-cm-file-item:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.1));
}
.dsh-cm-file-item-active {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.14));
  font-weight: 600;
}
.dsh-cm-file-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
}
.dsh-cm-file-meta {
  flex: none;
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #8f959e);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.dsh-cm-viewer-head {
  padding: 10px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.18));
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.dsh-cm-viewer-path {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.dsh-cm-viewer-body {
  flex: 1;
  overflow: auto;
  padding: 12px 0;
  max-height: 560px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 12px;
  line-height: 1.65;
}
.dsh-cm-code-line {
  display: flex;
  align-items: flex-start;
  padding: 1px 14px;
  white-space: pre-wrap;
  word-break: break-word;
  gap: 6px;
}
.dsh-cm-code-line:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.06));
}
.dsh-cm-code-line-hl {
  background: rgba(77, 107, 254, 0.14);
}
.dsh-cm-code-text {
  flex: 1;
  min-width: 0;
}
.dsh-cm-del-btn {
  flex: none;
  opacity: 0.25;
  border: 1px solid transparent;
  border-radius: 6px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #646a73);
  font: inherit;
  font-size: 11px;
  line-height: 18px;
  padding: 0 6px;
  cursor: pointer;
  transition: opacity 120ms ease, color 120ms ease, background 120ms ease, border-color 120ms ease;
}
.dsh-cm-code-line:hover .dsh-cm-del-btn,
.dsh-cm-del-btn:focus {
  opacity: 1;
}
.dsh-cm-del-btn:hover:not(:disabled) {
  color: #ef4444;
  background: rgba(239, 68, 68, 0.1);
  border-color: rgba(239, 68, 68, 0.35);
}
.dsh-cm-del-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}
.dsh-cm-inline-add {
  padding: 10px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.18));
  background: rgba(77, 107, 254, 0.04);
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-cm-ln {
  flex: none;
  width: 38px;
  padding-right: 10px;
  text-align: right;
  user-select: none;
  color: var(--dsw-alias-label-tertiary, #8f959e);
}
.dsh-cm-empty {
  padding: 36px 20px;
  text-align: center;
  color: var(--dsw-alias-label-tertiary, #8f959e);
  font-size: 13px;
}
.dsh-cm-sessions {
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.2));
  border-radius: 12px;
  padding: 10px 14px;
  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.03));
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dsh-cm-session-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 0;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.12));
  font-size: 12px;
}
.dsh-cm-session-row:first-of-type {
  border-top: 0;
}
[data-slot='sidebar.footer.action']:has(> .dsh-cm-footer-card) {
  width: 100%;
  min-width: 0;
  flex: 1;
}
.dsh-cm-footer-card {
  width: 100%;
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.2));
  border-radius: 10px;
  padding: 7px 10px;
  margin-bottom: 4px;
  background: var(--dsw-alias-bg-layer-1, rgba(127,127,127,0.05));
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  text-align: left;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
  transition: background 120ms ease, border-color 120ms ease;
}
.dsh-cm-footer-card:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.12));
}
.dsh-cm-footer-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
  font-weight: 500;
}
.dsh-cm-footer-sub {
  font-size: 11px;
  color: var(--dsw-alias-label-secondary, #646a73);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-cm-dot {
  display: inline-block;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: none;
}
`

function ensureStyles(): void {
  const doc = (globalThis as { document?: Document }).document
  if (!doc || doc.querySelector('style[' + STYLE_ATTR + ']') !== null) return
  const style = doc.createElement('style')
  style.setAttribute(STYLE_ATTR, '')
  style.textContent = CSS
  doc.head.appendChild(style)
}

function apiUrl(path: string): string {
  const relative = (API_PREFIX + path).replace(/^\/+/, '')
  const doc = (globalThis as { document?: Document }).document
  if (!doc || !doc.baseURI) return '/' + relative
  try {
    return new URL(relative, doc.baseURI).pathname + new URL(relative, doc.baseURI).search
  } catch {
    return '/' + relative
  }
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(apiUrl(path), { cache: 'no-store', ...init })
  const data = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : 'HTTP ' + res.status)
  }
  return data as T
}

function formatTime(epoch: number, neverText: string): string {
  if (!epoch) return neverText
  try {
    return new Date(epoch).toLocaleString(undefined, {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
  } catch {
    return new Date(epoch).toISOString()
  }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return ms + 'ms'
  if (ms < 60_000) return Math.round(ms / 1000) + 's'
  return Math.round(ms / 60_000) + 'm'
}

function modeText(mode: OverviewPayload['mode']['scope'], t: (k: string) => string): string {
  if (mode === 'global') return t('modeGlobal')
  if (mode === 'workspace') return t('modeWorkspace')
  return t('modeBoth')
}

function MemoryIcon(props: Record<string, unknown>) {
  const size = typeof props.size === 'number' ? props.size : 16
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  },
    h('path', { d: 'M12 5a3 3 0 1 0-5.997.125 4 4 0 0 0-2.526 5.77 4 4 0 0 0 .556 6.588A4 4 0 1 0 12 18Z' }),
    h('path', { d: 'M12 5a3 3 0 1 1 5.997.125 4 4 0 0 1 2.526 5.77 4 4 0 0 1-.556 6.588A4 4 0 1 1 12 18Z' }),
    h('path', { d: 'M12 5v13' }),
    h('path', { d: 'M8.5 10.5c1 .4 2 .4 3.5 0' }),
    h('path', { d: 'M12 13.5c1.5.4 2.5.4 3.5 0' }),
  )
}

function createFooterStatusWidget(ctx: ClientContextLike, t: (k: string) => string) {
  return function MemoryFooterStatus(props: Record<string, unknown>) {
    const wide = props.wide !== false
    const [overview, setOverview] = React.useState<OverviewPayload | null>(null)
    const [failed, setFailed] = React.useState(false)

    React.useEffect(() => {
      ensureStyles()
      let alive = true
      const load = () => {
        const doc = (globalThis as { document?: Document }).document
        if (doc && doc.visibilityState === 'hidden') return
        void fetchJson<OverviewPayload>('/overview')
          .then(data => { if (alive) { setOverview(data); setFailed(false) } })
          .catch(() => { if (alive) setFailed(true) })
      }
      load()
      const timer = setInterval(load, POLL_MS)
      return () => { alive = false; clearInterval(timer) }
    }, [])

    if (!wide) return null

    const totals = overview?.totals
    const dotColor = failed || (totals && (totals.errors > 0 || totals.paused > 0))
      ? '#ef4444'
      : totals && totals.running > 0
        ? '#4d6bfe'
        : '#10b981'
    const statusLabel = failed || (totals && (totals.errors > 0 || totals.paused > 0))
      ? t('footerError')
      : totals && totals.running > 0
        ? t('footerRunning')
        : t('footerReady')

    const subtitle = overview
      ? [
          modeText(overview.mode.scope, t),
          overview.totals.manuals + ' ' + t('manuals'),
          overview.totals.pendingRaw + ' ' + t('pending'),
        ].join(' · ')
      : t('loading')

    return h('button', {
      type: 'button',
      className: 'dsh-cm-footer-card',
      onClick: () => {
        const layout = ctx.get('layout') as LayoutServiceLike | undefined
        layout?.selectPanel?.(PANEL_ID)
      },
      title: subtitle,
    },
      h('div', { className: 'dsh-cm-footer-top' },
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
          h(MemoryIcon, { size: 14 }),
          h('span', null, t('footerTitle')),
        ),
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, opacity: 0.85 } },
          h('span', { className: 'dsh-cm-dot', style: { background: dotColor } }),
          h('span', null, statusLabel),
        ),
      ),
      h('div', { className: 'dsh-cm-footer-sub' }, subtitle),
    )
  }
}

function createMemoryPanel(t: (k: string) => string) {
  return function MemoryPanel() {
    const [overview, setOverview] = React.useState<OverviewPayload | null>(null)
    const [loading, setLoading] = React.useState(true)
    const [error, setError] = React.useState<string | null>(null)
    const [notice, setNotice] = React.useState<{ text: string; err?: boolean } | null>(null)
    const [busy, setBusy] = React.useState(false)

    const [selectedScope, setSelectedScope] = React.useState<string>('')
    const [viewKind, setViewKind] = React.useState<'file' | 'git-log' | 'git-diff'>('file')
    const [selectedPath, setSelectedPath] = React.useState<string>('')
    const [highlightLines, setHighlightLines] = React.useState<[number, number] | null>(null)
    const [fileData, setFileData] = React.useState<FileContentPayload | null>(null)
    const [gitOutput, setGitOutput] = React.useState<string>('')
    const [docLoading, setDocLoading] = React.useState(false)
    const [showLineNumbers, setShowLineNumbers] = React.useState(true)
    const [copied, setCopied] = React.useState(false)
    const [showSessions, setShowSessions] = React.useState(false)

    const [query, setQuery] = React.useState('')
    const [searchKind, setSearchKind] = React.useState('all')
    const [searchScope, setSearchScope] = React.useState('all')
    const [searchHits, setSearchHits] = React.useState<SearchHit[] | null>(null)
    const [searching, setSearching] = React.useState(false)

    const [rememberOpen, setRememberOpen] = React.useState(false)
    const [rememberText, setRememberText] = React.useState('')
    const [rememberTarget, setRememberTarget] = React.useState('')

    const [addEntryOpen, setAddEntryOpen] = React.useState(false)
    const [addEntryText, setAddEntryText] = React.useState('')
    const [addEntrySection, setAddEntrySection] = React.useState('')
    const [addEntryCustomSection, setAddEntryCustomSection] = React.useState('')
    const [deletingLine, setDeletingLine] = React.useState<number | null>(null)

    const loadOverview = React.useCallback(async (silent = false) => {
      if (!silent) setLoading(true)
      try {
        const data = await fetchJson<OverviewPayload>('/overview')
        setOverview(data)
        setError(null)
        setSelectedScope(prev => {
          if (prev && data.scopes.some(s => s.id === prev)) return prev
          const withManual = data.scopes.find(s => s.files.memory || s.files.summary)
          return withManual?.id ?? data.scopes[0]?.id ?? ''
        })
        setRememberTarget(prev => prev || data.scopes[0]?.id || 'global')
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        if (!silent) setLoading(false)
      }
    }, [])

    React.useEffect(() => {
      ensureStyles()
      void loadOverview(false)
      const timer = setInterval(() => {
        const doc = (globalThis as { document?: Document }).document
        if (doc && doc.visibilityState === 'hidden') return
        void loadOverview(true)
      }, POLL_MS)
      return () => clearInterval(timer)
    }, [loadOverview])

    const currentScope = React.useMemo(
      () => overview?.scopes.find(s => s.id === selectedScope) ?? overview?.scopes[0] ?? null,
      [overview, selectedScope],
    )

    // Pick a sensible default document when switching scope
    React.useEffect(() => {
      if (!currentScope || viewKind !== 'file') return
      if (selectedPath && selectedPath.startsWith(currentScope.id + '/')) return
      const preferred = currentScope.files.summary?.path
        ?? currentScope.files.memory?.path
        ?? currentScope.files.raw?.path
        ?? currentScope.files.rollouts[0]?.path
        ?? currentScope.files.skills[0]?.path
        ?? ''
      setSelectedPath(preferred)
      setHighlightLines(null)
    }, [currentScope, selectedPath, viewKind])

    // Load file or git history whenever selection changes
    React.useEffect(() => {
      let alive = true
      if (viewKind === 'file') {
        if (!selectedPath) { setFileData(null); return }
        setDocLoading(true)
        void fetchJson<FileContentPayload>('/file?path=' + encodeURIComponent(selectedPath))
          .then(data => { if (alive) setFileData(data) })
          .catch(() => { if (alive) setFileData(null) })
          .finally(() => { if (alive) setDocLoading(false) })
        return () => { alive = false }
      }
      if (!currentScope) return
      setDocLoading(true)
      const diffFlag = viewKind === 'git-diff' ? '1' : '0'
      void fetchJson<{ output: string }>('/git?scope=' + encodeURIComponent(currentScope.id) + '&diff=' + diffFlag)
        .then(data => { if (alive) setGitOutput(data.output) })
        .catch(err => { if (alive) setGitOutput(err instanceof Error ? err.message : String(err)) })
        .finally(() => { if (alive) setDocLoading(false) })
      return () => { alive = false }
    }, [viewKind, selectedPath, currentScope])

    const triggerExtract = async () => {
      setBusy(true)
      try {
        const res = await fetchJson<{ ok: boolean; queued: number }>('/actions/extract', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        })
        setNotice({ text: res.queued > 0 ? t('queuedExtract') + ' (' + res.queued + ')' : t('noActiveSessions') })
        await loadOverview(true)
      } catch (err) {
        setNotice({ text: err instanceof Error ? err.message : String(err), err: true })
      } finally {
        setBusy(false)
      }
    }

    const triggerConsolidate = async (scopeId?: string) => {
      setBusy(true)
      try {
        await fetchJson('/actions/consolidate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(scopeId ? { scope: scopeId } : {}),
        })
        setNotice({ text: t('queuedConsolidate') })
        await loadOverview(true)
      } catch (err) {
        setNotice({ text: err instanceof Error ? err.message : String(err), err: true })
      } finally {
        setBusy(false)
      }
    }

    const submitRemember = async () => {
      const text = rememberText.trim()
      if (!text) return
      setBusy(true)
      try {
        await fetchJson('/actions/remember', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ scope: rememberTarget || currentScope?.id || 'global', text }),
        })
        setRememberText('')
        setRememberOpen(false)
        setNotice({ text: t('savedRemember') })
        await loadOverview(true)
      } catch (err) {
        setNotice({ text: err instanceof Error ? err.message : String(err), err: true })
      } finally {
        setBusy(false)
      }
    }

    const runSearch = async () => {
      const q = query.trim()
      if (!q) { setSearchHits(null); return }
      setSearching(true)
      try {
        const params = '?q=' + encodeURIComponent(q)
          + '&scope=' + encodeURIComponent(searchScope)
          + '&kind=' + encodeURIComponent(searchKind)
          + '&limit=20'
        const data = await fetchJson<{ hits: SearchHit[] }>('/search' + params)
        setSearchHits(data.hits)
      } catch (err) {
        setNotice({ text: err instanceof Error ? err.message : String(err), err: true })
      } finally {
        setSearching(false)
      }
    }

    const openHit = (hit: SearchHit) => {
      const scopeMatch = hit.path.startsWith('global/')
        ? 'global'
        : (/^(workspaces\/[a-f0-9]{24})\//.exec(hit.path)?.[1] ?? '')
      if (scopeMatch) setSelectedScope(scopeMatch)
      setViewKind('file')
      setSelectedPath(hit.path)
      setHighlightLines([hit.startLine, hit.endLine])
    }

    const copyCurrent = () => {
      const text = viewKind === 'file' ? (fileData?.content ?? '') : gitOutput
      if (!text) return
      const nav = (globalThis as { navigator?: { clipboard?: { writeText(v: string): Promise<void> } } }).navigator
      void nav?.clipboard?.writeText(text).then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1800)
      })
    }

    const scopeDisplayName = (s: ScopeRow) => s.kind === 'global'
      ? t('globalLabel')
      : t('workspacePrefix') + ' · ' + s.label

    const totalSummaryTokens = overview?.scopes.reduce((sum, s) => sum + s.summaryTokens, 0) ?? 0
    const maxTokens = overview?.mode.summaryMaxTokens ?? 2500
    const budgetPct = Math.min(100, Math.round((totalSummaryTokens / Math.max(1, maxTokens)) * 100))

    const isEditableDoc = viewKind === 'file' && /(?:^|\/)(?:MEMORY\.md|memory_summary\.md)$/.test(selectedPath)
    const isSummaryDoc = viewKind === 'file' && /(?:^|\/)memory_summary\.md$/.test(selectedPath)

    const availableSections = React.useMemo(() => {
      if (isSummaryDoc) {
        return ['User Preferences', 'Active Projects & Environment', 'Key Rules & Landmines', 'Memory Index']
      }
      const found: string[] = []
      const text = fileData?.content ?? ''
      for (const line of text.split(/\r?\n/)) {
        const m = /^#{2,3}\s+(.+?)\s*$/.exec(line)
        if (m?.[1] && !found.includes(m[1])) found.push(m[1])
      }
      if (!found.length) found.push('手动补充')
      return found
    }, [isSummaryDoc, fileData])

    React.useEffect(() => {
      if (!availableSections.includes(addEntrySection)) {
        setAddEntrySection(availableSections[0] ?? '')
      }
    }, [availableSections, addEntrySection])

    const deleteBulletLine = async (lineNo: number, lineText: string) => {
      if (!selectedPath || !isEditableDoc) return
      setDeletingLine(lineNo)
      try {
        const updated = await fetchJson<FileContentPayload>('/entries/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: selectedPath, line: lineNo, expected: lineText }),
        })
        setFileData(updated)
        setHighlightLines(null)
        setNotice({ text: t('entryDeleted') })
        void loadOverview(true)
      } catch (err) {
        setNotice({ text: err instanceof Error ? err.message : String(err), err: true })
      } finally {
        setDeletingLine(null)
      }
    }

    const submitInlineAdd = async () => {
      const text = addEntryText.trim()
      if (!text || !selectedPath || !isEditableDoc) return
      const section = (!isSummaryDoc && addEntryCustomSection.trim()) ? addEntryCustomSection.trim() : addEntrySection
      setBusy(true)
      try {
        const updated = await fetchJson<FileContentPayload>('/entries/add', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ path: selectedPath, section, text }),
        })
        setFileData(updated)
        setAddEntryText('')
        setAddEntryCustomSection('')
        setAddEntryOpen(false)
        setNotice({ text: t('entryAdded') })
        void loadOverview(true)
      } catch (err) {
        setNotice({ text: err instanceof Error ? err.message : String(err), err: true })
      } finally {
        setBusy(false)
      }
    }

    const renderFileItem = (file: FileEntry | null, label: string, sublabel?: string, fallbackPath?: string) => {
      const targetPath = file?.path ?? fallbackPath ?? ''
      if (!file && !fallbackPath) {
        return h('div', {
          className: 'dsh-cm-file-item',
          style: { opacity: 0.45, cursor: 'default' },
        },
          h('span', { className: 'dsh-cm-file-name' }, label),
          h('span', { className: 'dsh-cm-file-meta' }, '—'),
        )
      }
      const active = viewKind === 'file' && selectedPath === targetPath
      return h('button', {
        key: targetPath,
        type: 'button',
        className: 'dsh-cm-file-item' + (active ? ' dsh-cm-file-item-active' : ''),
        style: file ? undefined : { opacity: 0.72 },
        onClick: () => { setViewKind('file'); setSelectedPath(targetPath); setHighlightLines(null) },
        title: targetPath,
      },
        h('span', { className: 'dsh-cm-file-name' }, label + (sublabel ? ' · ' + sublabel : '')),
        h('span', { className: 'dsh-cm-file-meta' }, file ? file.lines + 'L' : '+'),
      )
    }

    const renderViewerLines = (text: string, allowDelete = false) => {
      const lines = text.split(/\r?\n/)
      return lines.map((line, index) => {
        const lineNo = index + 1
        const highlighted = highlightLines !== null && lineNo >= highlightLines[0] && lineNo <= highlightLines[1]
        const canDelete = allowDelete && /^\s*[-*]\s+\S/.test(line)
        return h('div', {
          key: lineNo,
          className: 'dsh-cm-code-line' + (highlighted ? ' dsh-cm-code-line-hl' : ''),
        },
          showLineNumbers ? h('span', { className: 'dsh-cm-ln' }, String(lineNo)) : null,
          h('span', { className: 'dsh-cm-code-text' }, line || ' '),
          canDelete ? h('button', {
            type: 'button',
            className: 'dsh-cm-del-btn',
            disabled: deletingLine !== null || busy,
            title: t('deleteEntry'),
            onClick: () => { void deleteBulletLine(lineNo, line) },
          }, deletingLine === lineNo ? '…' : '× ' + t('deleteEntry')) : null,
        )
      })
    }

    return h('div', { className: 'dsh-cm-page' },
      h('div', { className: 'dsh-cm-scroll' },
        h('div', { className: 'dsh-cm-inner' },
          // Header
          h('div', { className: 'dsh-cm-header' },
            h('div', { className: 'dsh-cm-title-wrap' },
              h('div', { className: 'dsh-cm-title-row' },
                h(MemoryIcon, { size: 20 }),
                h('h1', { className: 'dsh-cm-title' }, t('title')),
                overview ? h('span', { className: 'dsh-cm-ver' }, 'v' + overview.version) : null,
              ),
              h('p', { className: 'dsh-cm-sub' }, t('subtitle')),
            ),
            h('div', { className: 'dsh-cm-actions' },
              h('button', { type: 'button', className: 'dsh-cm-btn', disabled: busy, onClick: () => { void loadOverview(false) } }, t('refresh')),
              h('button', { type: 'button', className: 'dsh-cm-btn', disabled: busy, onClick: () => { void triggerExtract() } }, t('extractNow')),
              h('button', { type: 'button', className: 'dsh-cm-btn', disabled: busy, onClick: () => { void triggerConsolidate() } }, t('consolidateNow')),
              h('button', {
                type: 'button',
                className: 'dsh-cm-btn dsh-cm-btn-primary',
                disabled: busy,
                onClick: () => setRememberOpen(prev => !prev),
              }, '+ ' + t('addMemory')),
            ),
          ),

          // Notice / Toast
          notice ? h('div', { className: 'dsh-cm-toast' + (notice.err ? ' dsh-cm-toast-err' : '') },
            h('span', null, notice.text),
            h('button', { type: 'button', className: 'dsh-cm-btn', style: { height: 22, padding: '0 8px' }, onClick: () => setNotice(null) }, '×'),
          ) : null,

          // Quick Remember Box
          rememberOpen ? h('div', { className: 'dsh-cm-remember-box' },
            h('div', { style: { fontWeight: 600, fontSize: 13 } }, t('rememberTitle')),
            h('textarea', {
              className: 'dsh-cm-textarea',
              value: rememberText,
              placeholder: t('rememberPlaceholder'),
              onChange: (e: { target: { value: string } }) => setRememberText(e.target.value),
            }),
            h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', justifyContent: 'space-between' } },
              h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
                h('span', null, t('rememberScope')),
                h('select', {
                  className: 'dsh-cm-select',
                  style: { height: 30 },
                  value: rememberTarget,
                  onChange: (e: { target: { value: string } }) => setRememberTarget(e.target.value),
                },
                  ...(overview?.scopes ?? []).map(s => h('option', { key: s.id, value: s.id }, scopeDisplayName(s))),
                ),
              ),
              h('div', { style: { display: 'flex', gap: 8 } },
                h('button', { type: 'button', className: 'dsh-cm-btn', onClick: () => setRememberOpen(false) }, t('cancel')),
                h('button', {
                  type: 'button',
                  className: 'dsh-cm-btn dsh-cm-btn-primary',
                  disabled: busy || !rememberText.trim(),
                  onClick: () => { void submitRemember() },
                }, t('rememberSubmit')),
              ),
            ),
          ) : null,

          // Error or Loading
          loading && !overview ? h('div', { className: 'dsh-cm-empty' }, t('loading')) : null,
          error && !overview ? h('div', { className: 'dsh-cm-toast dsh-cm-toast-err' },
            h('span', null, t('loadError') + ': ' + error),
            h('button', { type: 'button', className: 'dsh-cm-btn', onClick: () => { void loadOverview(false) } }, t('retry')),
          ) : null,

          // Main Overview Content
          overview ? h(React.Fragment, null,
            // 4 Status Cards
            h('div', { className: 'dsh-cm-cards' },
              // Card 1: Memory Mode
              h('div', { className: 'dsh-cm-card' },
                h('div', { className: 'dsh-cm-card-label' }, t('modeCard')),
                h('div', { className: 'dsh-cm-card-val' }, modeText(overview.mode.scope, t)),
                h('div', { className: 'dsh-cm-card-meta' },
                  h('span', { className: 'dsh-cm-pill' }, overview.mode.enableGitBackup ? t('gitOn') : t('gitOff')),
                  h('span', { className: 'dsh-cm-pill' }, overview.mode.redactSecrets ? t('redactOn') : t('redactOff')),
                ),
              ),
              // Card 2: Hot Summary Budget
              h('div', { className: 'dsh-cm-card' },
                h('div', { className: 'dsh-cm-card-label' },
                  h('span', null, t('budgetCard')),
                  h('span', null, budgetPct + '%'),
                ),
                h('div', { className: 'dsh-cm-card-val' }, totalSummaryTokens + ' / ' + maxTokens + ' ' + t('tokensUnit')),
                h('div', { className: 'dsh-cm-bar' },
                  h('div', {
                    className: 'dsh-cm-bar-fill',
                    style: { width: budgetPct + '%', background: budgetPct > 90 ? '#d97706' : '#4d6bfe' },
                  }),
                ),
                h('div', { className: 'dsh-cm-card-meta' },
                  overview.mode.dynamicRecallMaxTokens
                    ? h('span', { className: 'dsh-cm-pill' }, t('dynamicRecallLabel') + ' +' + overview.mode.dynamicRecallMaxTokens + ' ' + t('tokensUnit'))
                    : null,
                  overview.mode.pinSessionSummary
                    ? h('span', { className: 'dsh-cm-pill dsh-cm-pill-ok' }, t('cachePinOn'))
                    : null,
                ),
              ),
              // Card 3: Pipeline Schedule
              h('div', { className: 'dsh-cm-card' },
                h('div', { className: 'dsh-cm-card-label' }, t('scheduleCard')),
                h('div', { className: 'dsh-cm-card-val', style: { fontSize: 13 } },
                  t('idleLabel') + ' ' + formatDuration(overview.mode.idleDelayMs) + ' · ≥' + overview.mode.minTurnsToExtract + ' ' + t('turnsLabel'),
                ),
                h('div', { className: 'dsh-cm-card-meta' },
                  h('span', null, '≥' + overview.mode.consolidateThreshold + ' ' + t('thresholdLabel') + ' · ' + t('cooldownLabel') + ' ' + formatDuration(overview.mode.cooldownMs)),
                  h('span', null, overview.mode.extractModel?.model ?? t('routeFollow')),
                ),
              ),
              // Card 4: Inventory & Health
              h('div', { className: 'dsh-cm-card' },
                h('div', { className: 'dsh-cm-card-label' },
                  h('span', null, t('healthCard')),
                  overview.totals.running > 0
                    ? h('span', { className: 'dsh-cm-pill dsh-cm-pill-run' }, t('running'))
                    : overview.totals.errors > 0 || overview.totals.paused > 0
                      ? h('span', { className: 'dsh-cm-pill dsh-cm-pill-err' }, (overview.totals.errors + overview.totals.paused) + ' ' + t('errorCount'))
                      : h('span', { className: 'dsh-cm-pill dsh-cm-pill-ok' }, t('healthy')),
                ),
                h('div', { className: 'dsh-cm-card-val' },
                  overview.totals.manuals + ' ' + t('manuals') + ' · ' + overview.totals.pendingRaw + ' ' + t('pending'),
                ),
                h('div', { className: 'dsh-cm-card-meta' },
                  h('span', null, overview.totals.rollouts + ' ' + t('rollouts')),
                  h('span', null, '·'),
                  h('span', null, overview.totals.skills + ' ' + t('skills')),
                  h('button', {
                    type: 'button',
                    className: 'dsh-cm-btn',
                    style: { height: 20, padding: '0 7px', marginLeft: 'auto', fontSize: 11 },
                    onClick: () => setShowSessions(prev => !prev),
                  }, t('sessionsTitle') + ' (' + overview.sessions.length + ')'),
                ),
              ),
            ),

            // Expandable Session Cursors & Pipeline Diagnostics
            showSessions ? h('div', { className: 'dsh-cm-sessions' },
              h('div', { style: { fontWeight: 600, fontSize: 12 } }, t('sessionsTitle') + ' · ' + overview.mode.memoryDir),
              overview.sessions.length === 0
                ? h('div', { style: { fontSize: 12, opacity: 0.7 } }, t('sessionsEmpty'))
                : overview.sessions.map(s => h('div', { key: s.key + s.id, className: 'dsh-cm-session-row' },
                    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
                      h('span', { className: 'dsh-cm-pill ' + (s.active ? 'dsh-cm-pill-ok' : '') }, s.active ? t('activeSession') : t('historicalSession')),
                      h('code', { style: { fontSize: 11 } }, s.key),
                      s.cwd ? h('span', { style: { opacity: 0.75 } }, s.cwd) : null,
                    ),
                    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', fontSize: 11, opacity: 0.85 } },
                      h('span', null, t('cursor') + ': ' + s.lastProcessedSeq + (s.active ? ' / ' + s.currentSeq : '')),
                      h('span', null, t('lastExtracted') + ': ' + formatTime(s.lastExtractedAt, t('never'))),
                      s.lastError ? h('span', { className: 'dsh-cm-pill dsh-cm-pill-err' }, s.lastError) : null,
                    ),
                  )),
            ) : null,

            // Cross-Scope Search Bar
            h('div', { className: 'dsh-cm-search-bar' },
              h('input', {
                type: 'search',
                className: 'dsh-cm-input',
                value: query,
                placeholder: t('searchPlaceholder'),
                onChange: (e: { target: { value: string } }) => setQuery(e.target.value),
                onKeyDown: (e: { key: string }) => { if (e.key === 'Enter') void runSearch() },
              }),
              h('select', {
                className: 'dsh-cm-select',
                value: searchScope,
                onChange: (e: { target: { value: string } }) => setSearchScope(e.target.value),
              },
                h('option', { value: 'all' }, t('scopeAll')),
                ...overview.scopes.map(s => h('option', { key: s.id, value: s.id }, scopeDisplayName(s))),
              ),
              h('select', {
                className: 'dsh-cm-select',
                value: searchKind,
                onChange: (e: { target: { value: string } }) => setSearchKind(e.target.value),
              },
                h('option', { value: 'all' }, t('kindAll')),
                h('option', { value: 'memory' }, t('kindMemory')),
                h('option', { value: 'rollouts' }, t('kindRollouts')),
                h('option', { value: 'skills' }, t('kindSkills')),
              ),
              h('button', { type: 'button', className: 'dsh-cm-btn dsh-cm-btn-primary', disabled: searching, onClick: () => { void runSearch() } }, t('searchBtn')),
              searchHits !== null ? h('button', {
                type: 'button',
                className: 'dsh-cm-btn',
                onClick: () => { setQuery(''); setSearchHits(null); setHighlightLines(null) },
              }, t('clearSearch')) : null,
            ),

            // Search Hits
            searchHits !== null ? h('div', { className: 'dsh-cm-hits' },
              h('div', { style: { fontSize: 12, fontWeight: 600 } },
                searchHits.length > 0 ? searchHits.length + ' ' + t('searchHits') : t('searchEmpty'),
              ),
              ...searchHits.map((hit, idx) => h('button', {
                key: hit.path + ':' + hit.startLine + ':' + idx,
                type: 'button',
                className: 'dsh-cm-hit',
                onClick: () => openHit(hit),
              },
                h('div', { className: 'dsh-cm-hit-head' },
                  h('span', null, hit.heading),
                  h('span', { className: 'dsh-cm-hit-path' }, hit.path + ':' + hit.startLine + '–' + hit.endLine),
                ),
                h('div', { className: 'dsh-cm-hit-excerpt' }, hit.excerpt),
              )),
            ) : null,

            // Two-column Memory Explorer
            h('div', { className: 'dsh-cm-explorer' },
              // Left Pane: Scope Switcher + File Tree
              h('div', { className: 'dsh-cm-pane' },
                h('div', { className: 'dsh-cm-nav-scroll' },
                  h('div', { className: 'dsh-cm-group-title' }, t('scopesTitle')),
                  h('div', { className: 'dsh-cm-scope-tabs' },
                    ...overview.scopes.map(s => h('button', {
                      key: s.id,
                      type: 'button',
                      className: 'dsh-cm-scope-tab' + (currentScope?.id === s.id ? ' dsh-cm-scope-tab-active' : ''),
                      onClick: () => { setSelectedScope(s.id); setViewKind('file'); setSelectedPath(''); setHighlightLines(null) },
                      title: s.cwd ?? s.id,
                    }, scopeDisplayName(s))),
                  ),

                  currentScope ? h(React.Fragment, null,
                    // Current scope status mini-card
                    h('div', {
                      style: {
                        padding: '8px 10px',
                        borderRadius: 8,
                        background: 'var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,0.08))',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                        fontSize: 11,
                      },
                    },
                      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 } },
                        h('span', { style: { fontWeight: 600 } }, currentScope.pendingRawCount + ' ' + t('pending')),
                        h('button', {
                          type: 'button',
                          className: 'dsh-cm-btn',
                          style: { height: 22, padding: '0 7px', fontSize: 11 },
                          disabled: busy,
                          onClick: () => { void triggerConsolidate(currentScope.id) },
                        }, t('consolidateNow')),
                      ),
                      h('div', { style: { opacity: 0.8 } }, t('lastConsolidated') + ': ' + formatTime(currentScope.lastConsolidatedAt, t('never'))),
                      currentScope.cwd ? h('div', { style: { opacity: 0.7, overflowWrap: 'anywhere' } }, currentScope.cwd) : null,
                      currentScope.paused ? h('span', { className: 'dsh-cm-pill dsh-cm-pill-warn' }, t('paused')) : null,
                      currentScope.lastError ? h('div', { style: { color: '#ef4444', overflowWrap: 'anywhere' } }, currentScope.lastError) : null,
                    ),

                    h('div', { className: 'dsh-cm-group-title' }, t('coreFiles')),
                    renderFileItem(currentScope.files.summary, t('summaryDoc'), currentScope.files.summary ? currentScope.files.summary.tokens + 't' : undefined, currentScope.id + '/memory_summary.md'),
                    renderFileItem(currentScope.files.memory, t('memoryDoc'), undefined, currentScope.id + '/MEMORY.md'),
                    renderFileItem(currentScope.files.raw, t('rawDoc')),

                    currentScope.files.rollouts.length > 0 ? h(React.Fragment, null,
                      h('div', { className: 'dsh-cm-group-title' }, t('rolloutDocs') + ' (' + currentScope.files.rollouts.length + ')'),
                      ...currentScope.files.rollouts.map(f => renderFileItem(f, f.name.replace(/\.md$/, ''))),
                    ) : null,

                    currentScope.files.skills.length > 0 ? h(React.Fragment, null,
                      h('div', { className: 'dsh-cm-group-title' }, t('skillDocs') + ' (' + currentScope.files.skills.length + ')'),
                      ...currentScope.files.skills.map(f => renderFileItem(f, f.skillName)),
                    ) : null,

                    overview.mode.enableGitBackup ? h(React.Fragment, null,
                      h('div', { className: 'dsh-cm-group-title' }, t('gitSection')),
                      h('button', {
                        type: 'button',
                        className: 'dsh-cm-file-item' + (viewKind === 'git-log' ? ' dsh-cm-file-item-active' : ''),
                        onClick: () => { setViewKind('git-log'); setHighlightLines(null) },
                      }, h('span', { className: 'dsh-cm-file-name' }, t('gitLog'))),
                      h('button', {
                        type: 'button',
                        className: 'dsh-cm-file-item' + (viewKind === 'git-diff' ? ' dsh-cm-file-item-active' : ''),
                        onClick: () => { setViewKind('git-diff'); setHighlightLines(null) },
                      }, h('span', { className: 'dsh-cm-file-name' }, t('gitDiff'))),
                    ) : null,
                  ) : null,
                ),
              ),

              // Right Pane: Markdown / Git Viewer
              h('div', { className: 'dsh-cm-pane' },
                h('div', { className: 'dsh-cm-viewer-head' },
                  h('span', { className: 'dsh-cm-viewer-path' },
                    viewKind === 'file'
                      ? (selectedPath || t('selectFileHint'))
                      : (currentScope?.id ?? '') + ' · ' + (viewKind === 'git-diff' ? t('gitDiff') : t('gitLog')),
                  ),
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
                    viewKind === 'file' && fileData ? h('span', { className: 'dsh-cm-file-meta' },
                      fileData.lines + ' ' + t('linesUnit') + ' · ' + fileData.tokens + ' ' + t('tokensUnit') + ' · ' + fileData.bytes + ' ' + t('bytesUnit'),
                    ) : null,
                    isEditableDoc ? h('button', {
                      type: 'button',
                      className: 'dsh-cm-btn dsh-cm-btn-primary',
                      style: { height: 24, padding: '0 8px', fontSize: 11 },
                      disabled: busy,
                      onClick: () => setAddEntryOpen(prev => !prev),
                    }, t('addEntry')) : null,
                    h('button', {
                      type: 'button',
                      className: 'dsh-cm-btn',
                      style: { height: 24, padding: '0 8px', fontSize: 11 },
                      onClick: () => setShowLineNumbers(prev => !prev),
                    }, t('lineNumbers')),
                    h('button', {
                      type: 'button',
                      className: 'dsh-cm-btn',
                      style: { height: 24, padding: '0 8px', fontSize: 11 },
                      onClick: copyCurrent,
                    }, copied ? t('copied') : t('copy')),
                  ),
                ),
                isEditableDoc && addEntryOpen ? h('div', { className: 'dsh-cm-inline-add' },
                  h('div', { style: { fontSize: 12, fontWeight: 600 } }, t('addEntryTitle')),
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' } },
                    h('label', { style: { display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 } },
                      h('span', null, t('addEntrySection')),
                      h('select', {
                        className: 'dsh-cm-select',
                        style: { height: 28 },
                        value: addEntrySection,
                        onChange: (e: { target: { value: string } }) => setAddEntrySection(e.target.value),
                      },
                        ...availableSections.map(sec => h('option', { key: sec, value: sec }, sec)),
                      ),
                    ),
                    !isSummaryDoc ? h('input', {
                      type: 'text',
                      className: 'dsh-cm-input',
                      style: { height: 28, minWidth: 160, flex: '0 1 220px', fontSize: 12 },
                      value: addEntryCustomSection,
                      placeholder: t('addEntryNewSection'),
                      onChange: (e: { target: { value: string } }) => setAddEntryCustomSection(e.target.value),
                    }) : null,
                  ),
                  h('div', { style: { display: 'flex', gap: 8, alignItems: 'center' } },
                    h('input', {
                      type: 'text',
                      className: 'dsh-cm-input',
                      style: { height: 30, fontSize: 12 },
                      value: addEntryText,
                      placeholder: t('addEntryPlaceholder'),
                      onChange: (e: { target: { value: string } }) => setAddEntryText(e.target.value),
                      onKeyDown: (e: { key: string }) => { if (e.key === 'Enter' && addEntryText.trim()) void submitInlineAdd() },
                    }),
                    h('button', {
                      type: 'button',
                      className: 'dsh-cm-btn dsh-cm-btn-primary',
                      style: { height: 30 },
                      disabled: busy || !addEntryText.trim(),
                      onClick: () => { void submitInlineAdd() },
                    }, t('addEntrySubmit')),
                    h('button', {
                      type: 'button',
                      className: 'dsh-cm-btn',
                      style: { height: 30 },
                      onClick: () => setAddEntryOpen(false),
                    }, t('cancel')),
                  ),
                ) : null,
                h('div', { className: 'dsh-cm-viewer-body' },
                  docLoading
                    ? h('div', { className: 'dsh-cm-empty' }, t('loading'))
                    : viewKind === 'file'
                      ? (fileData ? renderViewerLines(fileData.content, isEditableDoc) : h('div', { className: 'dsh-cm-empty' }, selectedPath ? t('emptyFile') : t('selectFileHint')))
                      : renderViewerLines(gitOutput || t('emptyFile'), false),
                ),
              ),
            ),
          ) : null,
        ),
      ),
    )
  }
}

export const inject = ['slots', 'locale']

export function apply(ctx: ClientContextLike): void {
  ensureStyles()
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'codex-memory-ui: dictionaries')
  const t = ctx.locale.bind(NS)

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
  }, createMemoryPanel(t)))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 15,
    label: () => t('nav'),
    locale: NS,
  }, MemoryIcon))

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: PANEL_ID + '-status',
    order: 20,
    locale: NS,
  }, createFooterStatusWidget(ctx, t)))
}
