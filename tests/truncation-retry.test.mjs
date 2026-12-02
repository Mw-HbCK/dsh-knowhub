// C-2：模型截断的失败归因与升档重试（归因分类、升一档不改原配置、最高档拒绝、llm-calls 归因字段）。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDatabase, openDatabase, run } from '../lib/host/db/db.js'
import { createKnowledgeBase, getKnowledgeBase } from '../lib/host/kb/store.js'
import { createTask, getTask } from '../lib/host/tasks.js'
import { classifyFailure, nextStrategy } from '../lib/host/pipeline/model-output.js'
import { createRouter } from '../lib/host/route.js'

let passed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('  ok   ' + name) }
  catch (error) { failures.push(name); console.log('  FAIL ' + name + '\n' + String(error?.stack ?? error)) }
}

function fakeReq(method, url, body) {
  const payload = body === undefined ? '' : JSON.stringify(body)
  return {
    method,
    url,
    headers: { 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      if (payload !== '') yield Buffer.from(payload, 'utf8')
    },
  }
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

await test('classifyFailure：区分 truncated / unreachable / other', () => {
  assert.equal(classifyFailure({ errorCode: 'MODEL_OUTPUT_TRUNCATED' }), 'truncated')
  assert.equal(classifyFailure({ finishKind: 'max-tokens' }), 'truncated')
  assert.equal(classifyFailure({ errorCode: 'MODEL_CALL_FAILED' }), 'unreachable')
  assert.equal(classifyFailure({ failureCode: 'UNAUTHORIZED' }), 'unreachable')
  assert.equal(classifyFailure({ errorDetail: 'fetch failed: ECONNREFUSED 127.0.0.1' }), 'unreachable')
  assert.equal(classifyFailure({ errorCode: 'MODEL_OUTPUT_INVALID' }), 'other')
  assert.equal(classifyFailure({ errorCode: 'NO_DOCUMENT_CREATED' }), 'other')
})

await test('nextStrategy：economy → balanced → quality → null', () => {
  assert.equal(nextStrategy('economy'), 'balanced')
  assert.equal(nextStrategy('balanced'), 'quality')
  assert.equal(nextStrategy('quality'), null)
  assert.equal(nextStrategy('unknown'), null)
})

const sandbox = mkdtempSync(join(tmpdir(), 'knowhub-c2-'))
const storageRoot = join(sandbox, 'storage')
const workspaceDir = join(sandbox, 'repo')
mkdirSync(workspaceDir, { recursive: true })
writeFileSync(join(workspaceDir, 'README.md'), '# Demo\n\n测试仓库说明。\n', 'utf8')

const capturedMaxTokens = []
const fakeLlm = {
  listProviders: () => [{ id: 'amd', name: 'AMD' }],
  listModels: async () => [{ provider: 'amd', id: 'm1', name: 'M1' }],
  stream(req) {
    capturedMaxTokens.push(req.maxTokens)
    return (async function* () {
      yield { type: 'text-delta', index: 0, text: '{"documents":[]}' }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  },
}
const fakeRegistry = {
  list: () => [{ id: 'ws-c2', title: 'C2项目', path: workspaceDir, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', sessionIds: [] }],
  get: (id) => (id === 'ws-c2' ? fakeRegistry.list()[0] : undefined),
  resolveByPath: async () => fakeRegistry.list()[0],
}
const fakeCtx = {
  get: (name) => (name === 'llm' ? fakeLlm : name === 'workspaceRegistry' ? fakeRegistry : undefined),
  on: () => () => undefined,
}

try {
  const db = openDatabase(storageRoot)
  const kb = await createKnowledgeBase(
    db,
    { name: 'C2测试库', scope: 'workspace', workspaceId: 'ws-c2', modelProvider: 'amd', modelId: 'm1', modelStrategy: 'economy' },
    { storageRoot, workspacePath: workspaceDir, workspaceTitle: 'C2项目' },
  )

  const t1 = createTask(db, { kbId: kb.id, kind: 'initialize', idemKey: 'initialize:' + kb.id, input: { workspaceId: 'ws-c2', strategy: 'economy' } }).task
  run(db, "UPDATE tasks SET status = 'failed', error_code = 'MODEL_OUTPUT_TRUNCATED', error_detail = '模型输出被截断', finished_at = ? WHERE id = ?", [Date.now(), t1.id])

  await test('getTask 为失败任务返回结构化 failureCategory=truncated', () => {
    const loaded = getTask(db, t1.id)
    assert.equal(loaded.failureCategory, 'truncated')
  })

  const router = createRouter(fakeCtx, { storageRoot })

  await test('POST /tasks/:id/retry {upgradeStrategy:true} 临时升档为 balanced 且不修改 KB 配置', async () => {
    const res = fakeRes()
    await router.handle(fakeReq('POST', '/knowhub/api/tasks/' + t1.id + '/retry', { upgradeStrategy: true }), res)
    const body = res.json()
    assert.equal(body.ok, true, JSON.stringify(body))
    assert.equal(body.value.strategyUsed, 'balanced')
    assert.equal(body.value.task.input.strategyOverride, 'balanced')
    // 确认知识库本身的配置未被改写
    const kbAfter = getKnowledgeBase(db, kb.id)
    assert.equal(kbAfter.modelStrategy, 'economy', '升档重试不得改动知识库保存的策略配置')
    // 等待异步任务跑完（最多 2 秒），避免关闭数据库时任务仍在写库
    for (let i = 0; i < 40; i += 1) {
      const current = getTask(db, body.value.task.id)
      if (current && current.status !== 'queued' && current.status !== 'running') break
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.ok(capturedMaxTokens.some((n) => n === 20000), '升档为 balanced 后应使用 20000 tokens 预算，实际=' + JSON.stringify(capturedMaxTokens))
  })

  await test('已是 quality 档位时升档重试返回 400 STRATEGY_ALREADY_MAX', async () => {
    const tMax = createTask(db, { kbId: kb.id, kind: 'initialize', idemKey: 'initialize:max:' + kb.id, input: { workspaceId: 'ws-c2', strategy: 'quality' } }).task
    run(db, "UPDATE tasks SET status = 'failed', error_code = 'MODEL_OUTPUT_TRUNCATED', finished_at = ? WHERE id = ?", [Date.now(), tMax.id])
    const res = fakeRes()
    await router.handle(fakeReq('POST', '/knowhub/api/tasks/' + tMax.id + '/retry', { upgradeStrategy: true }), res)
    const body = res.json()
    assert.equal(body.ok, false)
    assert.equal(body.error.code, 'STRATEGY_ALREADY_MAX')
  })

  await test('GET /kb/:id/llm-calls 返回结构化 failureCategory', async () => {
    run(
      db,
      'INSERT INTO llm_calls (id, kb_id, task_id, provider, model, purpose, prompt_tokens, completion_tokens, latency_ms, finish_kind, failure_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['call-trunc', kb.id, t1.id, 'amd', 'm1', 'wiki-write', 100, 10000, 500, 'max-tokens', 'MODEL_OUTPUT_TRUNCATED', Date.now() + 100],
    )
    run(
      db,
      'INSERT INTO llm_calls (id, kb_id, task_id, provider, model, purpose, prompt_tokens, completion_tokens, latency_ms, finish_kind, failure_code, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['call-auth', kb.id, t1.id, 'amd', 'm1', 'wiki-plan', 0, 0, 120, 'error', 'UNAUTHORIZED', Date.now() + 200],
    )
    const res = fakeRes()
    await router.handle(fakeReq('GET', '/knowhub/api/kb/' + kb.id + '/llm-calls?limit=10'), res)
    const body = res.json()
    assert.equal(body.ok, true)
    const trunc = body.value.calls.find((c) => c.id === 'call-trunc')
    const auth = body.value.calls.find((c) => c.id === 'call-auth')
    assert.equal(trunc.failureCategory, 'truncated')
    assert.equal(auth.failureCategory, 'unreachable')
  })
} finally {
  closeDatabase(storageRoot)
  rmSync(sandbox, { recursive: true, force: true })
}

console.log('')
console.log(failures.length === 0 ? 'ALL PASS（' + passed + ' 项）' : 'FAILED（' + failures.length + ' 项失败，' + passed + ' 项通过）')
if (failures.length > 0) process.exit(1)
