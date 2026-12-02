// C-4：注入摘要预览（作用域隔离、与真实注入完全一致、标题上限与字符预算截断清单、HTTP 只读 dry-run）。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { closeDatabase, openDatabase } from '../lib/host/db/db.js'
import { createKnowledgeBase } from '../lib/host/kb/store.js'
import { createDocument } from '../lib/host/search.js'
import { buildKnowledgeDigest, previewKnowledgeDigest } from '../lib/host/inject.js'
import { scopeKeysFor } from '../lib/host/scope.js'
import { readSettings } from '../lib/host/settings.js'
import { createRouter } from '../lib/host/route.js'

let passed = 0
const failures = []
async function test(name, fn) {
  try { await fn(); passed += 1; console.log('  ok   ' + name) }
  catch (error) { failures.push(name); console.log('  FAIL ' + name + '\n' + String(error?.stack ?? error)) }
}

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

const sandbox = mkdtempSync(join(tmpdir(), 'knowhub-c4-'))
const storageRoot = join(sandbox, 'storage')
const wsADir = join(sandbox, 'ws-a')
const wsBDir = join(sandbox, 'ws-b')
mkdirSync(wsADir, { recursive: true })
mkdirSync(wsBDir, { recursive: true })

try {
  const db = openDatabase(storageRoot)
  const kbUser = await createKnowledgeBase(db, { name: '全局知识库', scope: 'user', modelProvider: 'amd', modelId: 'm', modelStrategy: 'balanced' }, { storageRoot })
  const kbA = await createKnowledgeBase(db, { name: '工作区甲库', scope: 'workspace', workspaceId: 'ws-a', modelProvider: 'amd', modelId: 'm', modelStrategy: 'balanced' }, { storageRoot, workspacePath: wsADir, workspaceTitle: '项目甲' })
  const kbB = await createKnowledgeBase(db, { name: '工作区乙库', scope: 'workspace', workspaceId: 'ws-b', modelProvider: 'amd', modelId: 'm', modelStrategy: 'balanced' }, { storageRoot, workspacePath: wsBDir, workspaceTitle: '项目乙' })

  const mk = (kb, title, kind, body) => createDocument(db, storageRoot, kb, { title, kind, body, status: 'approved', verifyState: 'observed', tags: [], confidence: 0.9 })
  await mk(kbUser, '全局规范偏好', 'preference', '所有代码注释统一使用简体中文。\n\n适用范围：全局\n调用条件：写代码时')
  await mk(kbA, '项目甲架构概览', 'wiki', '项目甲采用三层架构设计，包含接入层、领域层与存储层。')
  await mk(kbA, '项目甲构建流程', 'wiki', '项目甲使用内置构建脚本完成双端编译。')
  await mk(kbA, '项目甲测试策略', 'wiki', '项目甲通过单元与契约测试保证回归稳定。')
  await mk(kbB, '项目乙机密文档', 'wiki', '这是工作区乙的私有知识，绝不能出现在工作区甲的注入预览里。')

  const scopeA = { workspaceId: 'ws-a', workspaceTitle: '项目甲', workspacePath: wsADir, scopeKeys: scopeKeysFor('ws-a'), cwd: wsADir }

  await test('作用域隔离：工作区甲预览只含全局与甲库，绝不含工作区乙文档，且与真实注入完全一致', () => {
    const preview = previewKnowledgeDigest({ storageRoot }, scopeA)
    const live = buildKnowledgeDigest({ storageRoot }, scopeA)
    assert.equal(preview.text, live)
    assert.ok(preview.text.includes('全局规范偏好'))
    assert.ok(preview.text.includes('项目甲架构概览'))
    assert.ok(!preview.text.includes('项目乙机密文档'), '不得越权泄漏其他工作区知识')
    assert.equal(preview.included.some((item) => item.title === '项目乙机密文档'), false)
    assert.equal(preview.dropped.some((item) => item.title === '项目乙机密文档'), false)
    assert.equal(preview.counts.coreIncluded, 1)
    assert.equal(preview.counts.titlesIncluded, 3)
  })

  await test('调低标题上限后，超出部分进入 dropped（reason=title_limit）', () => {
    const preview = previewKnowledgeDigest({ storageRoot }, scopeA, { injectMaxTitles: 1 })
    assert.equal(preview.counts.titlesIncluded, 1)
    assert.equal(preview.counts.maxTitles, 1)
    const titleDropped = preview.dropped.filter((item) => item.reason === 'title_limit')
    assert.equal(titleDropped.length, 2)
  })

  await test('调低字符预算后触发 charTruncated 并同步标记被截断项', async () => {
    for (let i = 1; i <= 10; i += 1) {
      await mk(kbA, '项目甲超长标题编号' + String(i).padStart(2, '0') + '用于验证字符预算截断清单的同步变化说明文档', 'wiki', '用于验证字符预算截断。')
    }
    const preview = previewKnowledgeDigest({ storageRoot }, scopeA, { injectMaxChars: 300, injectMaxTitles: 15 })
    assert.equal(preview.charTruncated, true)
    assert.ok(preview.charCount <= 301)
    assert.ok(preview.dropped.some((item) => item.reason === 'char_limit'), '字符截断后应列出被截掉的标题')
  })

  await test('关闭注入或关闭项目记忆开关时预览同步响应且不修改持久化设置', () => {
    const off = previewKnowledgeDigest({ storageRoot }, scopeA, { injectEnabled: false })
    assert.equal(off.enabled, false)
    assert.equal(off.text, '')

    const userOnly = previewKnowledgeDigest({ storageRoot }, scopeA, { injectIncludeWorkspace: false })
    assert.ok(userOnly.text.includes('全局规范偏好'))
    assert.ok(!userOnly.text.includes('项目甲架构概览'))

    const saved = readSettings(db)
    assert.equal(saved.injectEnabled, true)
    assert.equal(saved.injectIncludeWorkspace, true)
  })

  await test('HTTP GET /knowhub/api/injection/preview 按服务端 cwd 隔离作用域且支持参数预览', async () => {
    const origCwd = process.cwd()
    const registry = {
      list: () => [
        { id: 'ws-a', title: '项目甲', path: wsADir, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', sessionIds: [] },
        { id: 'ws-b', title: '项目乙', path: wsBDir, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z', sessionIds: [] },
      ],
      get: (id) => registry.list().find((w) => w.id === id),
      resolveByPath: async () => registry.list()[0],
    }
    const router = createRouter({ get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }, { storageRoot })
    const res = fakeRes()
    // 即使客户端企图传 workspaceId=ws-b，服务端也忽略，只按 resolveScope(ctx, process.cwd())
    await router.handle(fakeReq('/knowhub/api/injection/preview?workspaceId=ws-b&injectMaxTitles=2'), res)
    const body = res.json()
    assert.equal(body.ok, true, JSON.stringify(body))
    assert.equal(body.value.scope.workspaceId, 'ws-a')
    assert.equal(body.value.counts.titlesIncluded, 2)
    assert.ok(!body.value.text.includes('项目乙机密文档'))
    assert.equal(process.cwd(), origCwd)
  })
} finally {
  closeDatabase(storageRoot)
  rmSync(sandbox, { recursive: true, force: true })
}

console.log('')
console.log(failures.length === 0 ? 'ALL PASS（' + passed + ' 项）' : 'FAILED（' + failures.length + ' 项失败，' + passed + ' 项通过）')
if (failures.length > 0) process.exit(1)
