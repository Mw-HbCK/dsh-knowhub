/** 组装 M0 诊断数据：运行时/工作区/模型/SQLite/存储/工具，全部来自真实调用。 */
import { existsSync, promises as fs, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshHome, normalizeForCompare, resolveStorageRoot, storageLocation } from './paths.js'
import { errorMessage } from './http.js'
import { listWorkspaces, resolveWorkspace } from './workspace.js'
import { readModelCatalog } from './model.js'
import { probeSqlite, storageProbe } from './storage.js'
import { all, databaseFile, get, openDatabase } from './db/db.js'

const PACKAGE_URL = new URL('../../package.json', import.meta.url)
const FALLBACK_PACKAGE = { name: 'dsh-knowhub', version: '0.0.0' }

function parsePackage(text: string): { name: string; version: string } {
  const parsed = JSON.parse(text)
  return { name: String(parsed.name ?? 'dsh-knowhub'), version: String(parsed.version ?? '0.0.0') }
}

export async function readOwnPackage(): Promise<{ name: string; version: string }> {
  try {
    return parsePackage(await fs.readFile(PACKAGE_URL, 'utf8'))
  } catch {
    return { ...FALLBACK_PACKAGE }
  }
}

/** 同步读磁盘 package.json；失败返回 null，把「读不到」与真实版本号区分开。 */
export function readOwnPackageSync(): { name: string; version: string } | null {
  try {
    return parsePackage(readFileSync(fileURLToPath(PACKAGE_URL), 'utf8'))
  } catch {
    return null
  }
}

/** 异步读磁盘 package.json；失败返回 null（对比时记为未知，不产生假阳性）。 */
export async function readInstalledPackage(): Promise<{ name: string; version: string } | null> {
  try {
    return parsePackage(await fs.readFile(PACKAGE_URL, 'utf8'))
  } catch {
    return null
  }
}

// ---- 运行版本（进程启动时定格）与安装版本（磁盘现读）的对比（C-3） ----

let runningVersion: string | null = null

/**
 * 插件 apply() 启动时调用一次：把当时磁盘上的版本定格为本进程的「运行版本」。
 * 升级只替换磁盘文件、宿主不重启时，运行版本仍是旧版——正是要提示的情形。
 * 重复调用不覆盖（进程内版本终身不变）；读取失败时保持 null。
 */
export function captureRunningVersion(): string | null {
  if (runningVersion === null) {
    runningVersion = readOwnPackageSync()?.version ?? null
  }
  return runningVersion
}

export function getRunningVersion(): string | null {
  return runningVersion
}

/** 仅供测试：直接指定运行版本（传 null 表示未捕获/读取失败）。 */
export function setRunningVersionForTest(version: string | null): void {
  runningVersion = version
}

export interface VersionCheck {
  running: string | null
  installed: string | null
  mismatch: boolean
}

/** 纯对比：只看字符串相等与否（磁盘回滚同样算不一致）；任一侧未知（null）一律不报不一致，宁可不提示也不误报。 */
export function compareVersions(running: string | null, installed: string | null): VersionCheck {
  return { running, installed, mismatch: running !== null && installed !== null && running !== installed }
}

/** 组装一次版本对比：运行版本用启动时定格值，安装版本现读磁盘。 */
export async function buildVersionCheck(): Promise<VersionCheck & { name: string }> {
  const pkg = await readInstalledPackage()
  const check = compareVersions(getRunningVersion(), pkg?.version ?? null)
  return { name: pkg?.name ?? FALLBACK_PACKAGE.name, ...check }
}

function dshVersion(): string | null {
  try {
    const require = createRequire(import.meta.url)
    const path = require.resolve('@deepseek-ai/dsh/package.json')
    const parsed = JSON.parse(require('node:fs').readFileSync(path, 'utf8'))
    return String(parsed.version ?? '') || null
  } catch {
    return null
  }
}

export function runtimeInfo(): any {
  const versions = process.versions as any
  return {
    node: versions.node ?? null,
    electron: versions.electron ?? null,
    chrome: versions.chrome ?? null,
    platform: process.platform,
    arch: process.arch,
    pid: process.pid,
    cwd: process.cwd(),
    dshHome: dshHome(),
    dshVersion: dshVersion(),
    uptimeSec: Math.round(process.uptime()),
    time: new Date().toISOString(),
  }
}

function toolsInfo(ctx: any): any {
  const tools = (() => { try { return ctx?.get?.('tools') } catch { return undefined } })()
  return { serviceAvailable: tools !== undefined && tools !== null, registeredByPlugin: ['knowledge_diagnose'] }
}

export interface ReviewSelfCheckFinding {
  code: 'VERSION_MISMATCH' | 'MULTIPLE_STORAGE_ROOTS' | 'NO_KNOWLEDGE_BASE' | 'EMPTY_REVIEW_AFTER_PRODUCED' | 'LAST_TASK_FAILED' | 'LAST_TASK_PRODUCED_ZERO'
  severity: 'warn' | 'info'
  message: string
}

export interface ReviewSelfCheckKb {
  kbId: string
  kbName: string
  scope: string
  drafts: number
  proposals: number
  conflicts: number
  stale: number
  pendingTotal: number
  lastTask: {
    id: string
    kind: string
    status: string
    errorCode: string | null
    producedCount: number
    finishedAt: string | null
  } | null
}

export interface ReviewSelfCheck {
  ok: boolean
  summary: string
  storage: {
    activeRoot: string
    source: 'config' | 'pointer' | 'default'
    pointerFile: string
    pointerRoot: string | null
    otherRootsWithDb: string[]
  }
  totals: {
    kbs: number
    drafts: number
    proposals: number
    conflicts: number
    stale: number
    pendingTotal: number
  }
  kbs: ReviewSelfCheckKb[]
  findings: ReviewSelfCheckFinding[]
}

const PRODUCED_LOG_PATTERNS = [
  '已创建候选草稿',
  '已生成冲突审核项',
  '生成更新候选 ',
  '已生成「标记过时」候选',
  '仍为草稿，已直接更新到第 ',
]

function countProducedInLogs(messages: string[]): number {
  let count = 0
  for (const msg of messages) {
    if (PRODUCED_LOG_PATTERNS.some((pattern) => msg.includes(pattern))) count += 1
  }
  return count
}

function taskKindLabel(kind: string): string {
  if (kind === 'initialize') return '初始化'
  if (kind === 'incremental') return '增量更新'
  return kind
}

/**
 * C-1：「待审核为空」一键自检。
 * 只读聚合当前存储根、可能冲突的候选存储根、全部知识库的待审核计数与最近生成任务日志，
 * 给出结论式判断文案；不自动迁移、不修改指针、不改动任何数据。
 */
export function buildReviewSelfCheck(config: any, versionInfo?: VersionCheck): ReviewSelfCheck {
  const loc = storageLocation(config)
  const activeNorm = normalizeForCompare(loc.storageRoot)
  const candidates = [
    join(dshHome(), 'knowledge-center'),
    loc.pointerStorageRoot,
    loc.configStorageRoot,
  ].filter((item): item is string => typeof item === 'string' && item.trim() !== '')

  const seen = new Set<string>([activeNorm])
  const otherRootsWithDb: string[] = []
  for (const candidate of candidates) {
    const norm = normalizeForCompare(candidate)
    if (seen.has(norm)) continue
    seen.add(norm)
    if (existsSync(databaseFile(candidate))) otherRootsWithDb.push(candidate)
  }

  const findings: ReviewSelfCheckFinding[] = []
  if (versionInfo?.mismatch) {
    findings.push({
      code: 'VERSION_MISMATCH',
      severity: 'warn',
      message: '已安装 ' + versionInfo.installed + '，但当前运行的仍是 ' + versionInfo.running + '，升级需完全退出并重开 DSH 后再检查待审核队列。',
    })
  }
  if (otherRootsWithDb.length > 0) {
    findings.push({
      code: 'MULTIPLE_STORAGE_ROOTS',
      severity: 'warn',
      message: '检测到多个本地存储目录：当前使用「' + loc.storageRoot + '」，另存在带数据库的目录「' + otherRootsWithDb.join('」「') + '」。若桌面版与开发实例指向不同存储根，草稿可能落在另一处。',
    })
  }

  const kbs: ReviewSelfCheckKb[] = []
  const totals = { kbs: 0, drafts: 0, proposals: 0, conflicts: 0, stale: 0, pendingTotal: 0 }

  if (existsSync(databaseFile(loc.storageRoot))) {
    const db = openDatabase(loc.storageRoot)
    const kbRows = all<any>(db, "SELECT id, name, scope FROM knowledge_bases WHERE status != 'deleted' ORDER BY updated_at DESC")
    totals.kbs = kbRows.length
    for (const row of kbRows) {
      const kbId = String(row.id)
      const drafts = Number(get<any>(db, "SELECT COUNT(*) AS c FROM documents WHERE kb_id = ? AND deleted_at IS NULL AND status = 'draft'", [kbId])?.c ?? 0)
      const stale = Number(get<any>(db, "SELECT COUNT(*) AS c FROM documents WHERE kb_id = ? AND deleted_at IS NULL AND status = 'stale'", [kbId])?.c ?? 0)
      const proposals = Number(get<any>(db, "SELECT COUNT(*) AS c FROM proposals WHERE kb_id = ? AND status = 'pending'", [kbId])?.c ?? 0)
      const conflicts = Number(get<any>(db, "SELECT COUNT(*) AS c FROM conflicts WHERE kb_id = ? AND status = 'pending'", [kbId])?.c ?? 0)
      const pendingTotal = drafts + proposals + conflicts + stale

      const lastTaskRow = get<any>(
        db,
        "SELECT id, kind, status, error_code, finished_at FROM tasks WHERE kb_id = ? AND kind IN ('initialize','incremental') ORDER BY created_at DESC LIMIT 1",
        [kbId],
      )
      let lastTask: ReviewSelfCheckKb['lastTask'] = null
      if (lastTaskRow) {
        const logRows = all<any>(db, 'SELECT message FROM task_logs WHERE task_id = ? ORDER BY id ASC LIMIT 500', [String(lastTaskRow.id)])
        lastTask = {
          id: String(lastTaskRow.id),
          kind: String(lastTaskRow.kind),
          status: String(lastTaskRow.status),
          errorCode: lastTaskRow.error_code === null || lastTaskRow.error_code === undefined ? null : String(lastTaskRow.error_code),
          producedCount: countProducedInLogs(logRows.map((entry: any) => String(entry.message ?? ''))),
          finishedAt: lastTaskRow.finished_at === null || lastTaskRow.finished_at === undefined ? null : new Date(Number(lastTaskRow.finished_at)).toISOString(),
        }
      }

      totals.drafts += drafts
      totals.proposals += proposals
      totals.conflicts += conflicts
      totals.stale += stale
      totals.pendingTotal += pendingTotal
      kbs.push({ kbId, kbName: String(row.name), scope: String(row.scope), drafts, proposals, conflicts, stale, pendingTotal, lastTask })
    }
  }

  if (kbs.length === 0) {
    findings.push({
      code: 'NO_KNOWLEDGE_BASE',
      severity: 'info',
      message: '当前存储根下尚无知识库，请先新建知识库并执行初始化。',
    })
  } else {
    for (const kb of kbs) {
      if (!kb.lastTask) continue
      const label = taskKindLabel(kb.lastTask.kind)
      if (totals.pendingTotal === 0 && kb.lastTask.status === 'succeeded' && kb.lastTask.producedCount > 0) {
        findings.push({
          code: 'EMPTY_REVIEW_AFTER_PRODUCED',
          severity: 'warn',
          message: '待审核总数为 0，但知识库「' + kb.kbName + '」最近一次' + label + '任务记录显示已产出 ' + kb.lastTask.producedCount + ' 条草稿/候选。若您尚未审核，请优先核对存储位置是否与生成时一致。',
        })
      } else if (kb.pendingTotal === 0 && kb.lastTask.status === 'succeeded' && kb.lastTask.producedCount === 0) {
        findings.push({
          code: 'LAST_TASK_PRODUCED_ZERO',
          severity: 'info',
          message: '知识库「' + kb.kbName + '」最近一次' + label + '任务已完成，但日志显示未产出新的草稿/候选（可能与已有文档同主题或未检测到受影响变更）。',
        })
      } else if (kb.lastTask.status === 'failed') {
        findings.push({
          code: 'LAST_TASK_FAILED',
          severity: 'warn',
          message: '知识库「' + kb.kbName + '」最近一次' + label + '任务失败（' + (kb.lastTask.errorCode ?? '未知错误') + '），未产出新的待审核条目，可在知识库详情查看任务日志。',
        })
      }
    }
  }

  const ok = findings.length === 0
  const summary = ok
    ? '无异常（待审核合计 ' + totals.pendingTotal + ' 项，覆盖 ' + totals.kbs + ' 个知识库）'
    : '发现 ' + findings.length + ' 项需要关注的线索（当前待审核合计 ' + totals.pendingTotal + ' 项）'

  return {
    ok,
    summary,
    storage: {
      activeRoot: loc.storageRoot,
      source: loc.source,
      pointerFile: loc.pointerFile,
      pointerRoot: loc.pointerStorageRoot,
      otherRootsWithDb,
    },
    totals,
    kbs,
    findings,
  }
}

export interface DiagnoseInput {
  section?: string | null
  path?: string | null
}

export async function buildDiagnose(ctx: any, config: any, input: DiagnoseInput = {}): Promise<any> {
  const section = typeof input.section === 'string' && input.section !== '' ? input.section : 'all'
  const want = (name: string): boolean => section === 'all' || section === name
  const versionInfo = await buildVersionCheck()
  const result: any = {
    plugin: {
      name: versionInfo.name,
      // version 语义为「运行版本」；未捕获到时回退到安装版本，再不行回退 0.0.0（与旧行为一致）。
      version: versionInfo.running ?? versionInfo.installed ?? FALLBACK_PACKAGE.version,
      installedVersion: versionInfo.installed,
      versionMismatch: versionInfo.mismatch,
      route: '/knowhub/api/*', section,
    },
  }
  if (want('runtime')) result.runtime = runtimeInfo()
  if (want('storage')) result.storage = await storageProbe(config, { kind: 'diagnose', section })
  if (want('workspaces')) {
    const listed = await listWorkspaces(ctx)
    const target = typeof input.path === 'string' && input.path.trim() !== '' ? input.path.trim() : process.cwd()
    const resolved = await resolveWorkspace(ctx, target)
    result.workspaces = { ...listed, target, resolved }
  }
  if (want('models')) result.models = await readModelCatalog(ctx)
  if (want('sqlite')) result.sqlite = await probeSqlite()
  if (want('tools')) result.tools = toolsInfo(ctx)
  if (want('reviewSelfCheck') || want('review')) result.reviewSelfCheck = buildReviewSelfCheck(config, versionInfo)
  return result
}

export async function summarizeError(error: unknown): Promise<string> {
  return errorMessage(error)
}

export { resolveStorageRoot }
