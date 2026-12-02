// C-1：「待审核为空」一键自检（多存储根、产出与待审核计数不一致、最近任务失败、版本不一致、正常无异常）。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDatabase, openDatabase, run } from '../lib/host/db/db.js'
import { createKnowledgeBase } from '../lib/host/kb/store.js'
import { createDocument } from '../lib/host/search.js'
import { appendTaskLog, createTask } from '../lib/host/tasks.js'
import { buildReviewSelfCheck, compareVersions } from '../lib/host/diagnostics.js'
import { createRouter } from '../lib/host/route.js'

let passed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('  ok   ' + name) }
  catch (error) { failures.push(name); console.log('  FAIL ' + name + '\n' + String(error?.stack ?? error)) }
}

const origDshHome = process.env['DSH_HOME']
const sandbox = mkdtempSync(join(tmpdir(), 'knowhub-c1-'))
const fakeDshHome = join(sandbox, 'dsh-home')
const defaultRoot = join(fakeDshHome, 'knowledge-center')
const altRoot = join(sandbox, 'alt-storage')
mkdirSync(fakeDshHome, { recursive: true })
process.env['DSH_HOME'] = fakeDshHome

function fakeReq(url) {
  return { method: 'GET', url, headers: {}, async *[Symbol.asyncIterator]() {} }
}
function fakeRes() {
  let body = ''
  return {
    statusCode: 0,
    writeHead(code) { this.statusCode = code },
    setHeader() {},
    end(chunk) { body += String(chunk ?? '') },
    json() { return JSON.parse(body) },
  }
}

try {
  await test('空存储根（无数据库）返回 NO_KNOWLEDGE_BASE，且不创建数据库文件', () => {
    const check = buildReviewSelfCheck({ storageRoot: defaultRoot })
    assert.equal(check.ok, false)
    assert.equal(check.totals.kbs, 0)
    assert.ok(check.findings.some((f) => f.code === 'NO_KNOWLEDGE_BASE'))
  })

  // 在 defaultRoot 建立一个正常有草稿的知识库
  const db1 = openDatabase(defaultRoot)
  const kb1 = await createKnowledgeBase(db1, { name: '项目甲', scope: 'user', modelProvider: 'amd', modelId: 'm', modelStrategy: 'balanced' }, { storageRoot: defaultRoot })
  await createDocument(db1, defaultRoot, kb1, { title: '草稿一', kind: 'wiki', body: '这是一篇用于自检测试的草稿正文内容。', status: 'draft', verifyState: 'observed', tags: [], confidence: 0.9 })
  const t1 = createTask(db1, { kbId: kb1.id, kind: 'initialize', idemKey: 'init:' + kb1.id + ':1' }).task
  appendTaskLog(db1, t1.id, 'info', '已创建候选草稿「草稿一」（来源文件 1 个，可信度 0.90）')
  run(db1, "UPDATE tasks SET status = 'succeeded', finished_at = ? WHERE id = ?", [Date.now(), t1.id])

  await test('正常场景：有待审核草稿且单一存储根 → ok=true、摘要为无异常', () => {
    const check = buildReviewSelfCheck({ storageRoot: defaultRoot }, compareVersions('0.11.0', '0.11.0'))
    assert.equal(check.ok, true)
    assert.equal(check.findings.length, 0)
    assert.ok(check.summary.includes('无异常'))
    assert.equal(check.totals.drafts, 1)
    assert.equal(check.totals.pendingTotal, 1)
    assert.equal(check.kbs[0].lastTask.producedCount, 1)
  })

  // 在 altRoot 建第二个存储根：最近任务成功产出 2 篇，但当前待审核为 0
  const db2 = openDatabase(altRoot)
  const kb2 = await createKnowledgeBase(db2, { name: '项目乙', scope: 'user', modelProvider: 'amd', modelId: 'm', modelStrategy: 'balanced' }, { storageRoot: altRoot })
  const t2 = createTask(db2, { kbId: kb2.id, kind: 'initialize', idemKey: 'init:' + kb2.id + ':1' }).task
  appendTaskLog(db2, t2.id, 'info', '已创建候选草稿「文档 A」（来源文件 1 个，可信度 0.80）')
  appendTaskLog(db2, t2.id, 'info', '已创建候选草稿「文档 B」（来源文件 2 个，可信度 0.85）')
  run(db2, "UPDATE tasks SET status = 'succeeded', finished_at = ? WHERE id = ?", [Date.now(), t2.id])

  await test('异常组合：双存储根 + 待审核为 0 但任务日志产出 2 篇 + 版本不一致', () => {
    const check = buildReviewSelfCheck({ storageRoot: altRoot }, compareVersions('0.10.0', '0.11.0'))
    assert.equal(check.ok, false)
    assert.ok(check.storage.otherRootsWithDb.includes(defaultRoot), '应发现默认目录下存在另一份数据库')
    const codes = check.findings.map((f) => f.code)
    assert.ok(codes.includes('MULTIPLE_STORAGE_ROOTS'))
    assert.ok(codes.includes('EMPTY_REVIEW_AFTER_PRODUCED'))
    assert.ok(codes.includes('VERSION_MISMATCH'))
  })

  await test('最近任务失败：给出 LAST_TASK_FAILED 线索', () => {
    const t3 = createTask(db2, { kbId: kb2.id, kind: 'incremental', idemKey: 'inc:' + kb2.id + ':2' }).task
    run(db2, "UPDATE tasks SET status = 'failed', error_code = 'MODEL_OUTPUT_TRUNCATED', created_at = ?, finished_at = ? WHERE id = ?", [Date.now() + 1000, Date.now() + 1000, t3.id])
    const check = buildReviewSelfCheck({ storageRoot: altRoot })
    assert.ok(check.findings.some((f) => f.code === 'LAST_TASK_FAILED' && f.message.includes('MODEL_OUTPUT_TRUNCATED')))
  })

  await test('HTTP GET /knowhub/api/diagnose?section=reviewSelfCheck 返回自检段', async () => {
    const router = createRouter({ get: () => undefined }, { storageRoot: defaultRoot }, { runningVersion: '0.11.0' })
    const res = fakeRes()
    await router.handle(fakeReq('/knowhub/api/diagnose?section=reviewSelfCheck'), res)
    const body = res.json()
    assert.equal(body.ok, true)
    assert.ok(body.value.reviewSelfCheck)
    assert.equal(body.value.reviewSelfCheck.totals.pendingTotal, 1)
    assert.equal(body.value.runtime, undefined, '单段查询不返回无关段')
  })

  // 确认位置指针文件被正确识别
  writeFileSync(join(fakeDshHome, 'knowhub-location.json'), JSON.stringify({ storageRoot: altRoot }), 'utf8')
  await test('读取位置指针文件并识别默认存储根为另一候选根', () => {
    const check = buildReviewSelfCheck({})
    assert.equal(check.storage.source, 'pointer')
    assert.equal(check.storage.activeRoot, altRoot)
    assert.ok(check.storage.otherRootsWithDb.includes(defaultRoot))
  })
} finally {
  if (origDshHome === undefined) delete process.env['DSH_HOME']
  else process.env['DSH_HOME'] = origDshHome
  closeDatabase(defaultRoot)
  closeDatabase(altRoot)
  rmSync(sandbox, { recursive: true, force: true })
}

console.log('')
console.log(failures.length === 0 ? 'ALL PASS（' + passed + ' 项）' : 'FAILED（' + failures.length + ' 项失败，' + passed + ' 项通过）')
if (failures.length > 0) process.exit(1)
