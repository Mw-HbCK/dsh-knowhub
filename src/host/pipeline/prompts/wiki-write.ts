/**
 * L1 任务 Prompt：Repo Wiki 按篇写作（两段式生成的第二段）。
 *
 * 面向人类读者（资深同事交接视角）：先建立心智模型和主流程，再落到关键代码锚点、
 * 设计意图与边界约束；禁止代码翻译腔与固定模板。
 */
import { writingRulesBlock } from './writing-rules.js'
import type { WikiPlanEntry } from './wiki-plan.js'

const ANGLE_GUIDES: Record<string, string> = {
  overview: '开篇 2-3 句讲清项目解决什么实际痛点、核心思路是什么；接着交代核心能力边界、典型使用或启动方式，让第一次接手的人几分钟内建立全局直觉。',
  architecture: '先说清整体分层与核心抽象（为什么这样划分边界），再顺着一条最典型的主链路讲清控制流与数据流如何穿过各层，点出外部依赖与故障/隔离边界；不要把目录树逐行翻译成清单。',
  module: '先说明这个模块为什么单独存在、啃下了什么核心问题，再讲内部最关键的机制、与上下游的协作关系以及维护时容易踩的约束；只提真正关键的文件路径与符号，不要逐个函数报流水账。',
  workflow: '顺着一次真实执行从入口走到最终结果，讲清每一步改变了什么状态、分支或异常时如何兜底（重试、降级、幂等、回滚），让读者能跟着脑补完整过程。',
  interface: '讲清接口面向谁、解决什么交互问题、核心输入输出契约与错误边界、调用方最容易误解的隐含约定；有字段或状态映射时可用简明表格。',
  data: '讲清数据怎么组织、为何这样建模（例如哪些落文件、哪些进数据库、如何保证一致性），以及数据的读写主路径与生命周期（创建、更新、软删、迁移）。',
  decision: '像工程复盘一样讲清当时面临什么约束、最终选了什么做法、背后的理由与带来的代价；材料没提的背景或备选方案直接略过，绝不编造，也不要填「未记录」。',
  issue: '讲清问题在什么条件下触发、影响面、已确认的根因与解决/绕过方式；尚未证实的猜测只写进 uncertain，不写成定论。',
  general: '围绕本篇目的用清晰连贯的叙事把核心机制与边界讲透，结构完全服从内容本身。',
}

export function buildWikiWritePrompt(input: {
  entries: WikiPlanEntry[]
  outline: WikiPlanEntry[]
  evidenceText: string
  baseFacts: string
}): string {
  const groupLines = input.entries.map((entry) => {
    const guide = ANGLE_GUIDES[entry.angle] ?? ANGLE_GUIDES.general
    return '- 《' + entry.title + '》（类型倾向：' + entry.angle + '）读者目标：' + (entry.purpose || '（未说明）') + '\n  写作重心：' + guide
  })
  const outlineLines = input.outline.map((entry) => '- ' + entry.title + (entry.parentTitle ? '（上级：' + entry.parentTitle + '）' : '')).join('\n')
  return [
    '你是知枢 KnowHub 的资深技术文档作者。请只依据下面提供的材料，为大纲中的指定篇目撰写给人类工程师阅读的 Repo Wiki 文档。',
    ...writingRulesBlock(),
    '',
    '本轮要写的篇目（每篇都要写，标题与大纲一致）：',
    ...groupLines,
    '',
    '全库大纲（交叉引用时只能提及这里真实存在的篇目，用「见《标题》」的形式；不要引用大纲之外的文档）：',
    outlineLines,
    '',
    '写作要求：',
    '1. 先给核心结论/心智模型：每篇第一段用 1-3 句直截了当讲清核心思路，再展开具体机制、一次典型流程或关键边界；不要先写空泛导语，也不要在结尾强加「总结」段。',
    '2. 以证据文件里的真实代码、配置与注释为底座，重点提炼「为什么这么设计」「有哪些隐含约束或容易踩的坑」，而不是把代码逐行翻译成中文。证据不足处宁可少写并记入 uncertain。',
    '3. 篇幅服从复杂度：简单主题两三段即可，复杂主题再分小标题；禁止为了凑长度扩写。',
    '4. 父篇讲整体脉络、子篇讲具体机制：大纲里其他篇目已经专门展开的内容用「见《标题》」带过，不要重复写两遍。',
    '输出 JSON 结构：',
    '{"documents":[{"title":"与大纲一致的标题","kind":"wiki","tags":["标签"],"confidence":0.6,"sources":["相对路径"],"body":"Markdown 正文","uncertain":["待确认事项"]}]}',
    'kind 只能是 wiki：本轮只生成 Repo Wiki 文档。',
    '',
    '项目基本事实：',
    input.baseFacts,
    '',
    '证据文件内容：',
    input.evidenceText,
  ].join('\n')
}
