/**
 * L1 任务 Prompt：长期记忆提炼（memory / preference，初始化记忆线）。
 *
 * Memory 面向未来 Agent 与团队成员直接复用：正文先用自然语言把稳定事实与背后约束讲透，
 * 再保留「适用范围」「调用条件」两行结构约定（供核心记忆层与规则质检使用）。
 * Preference 只记材料中明确表达的偏好，禁止推测。保留「长期记忆」候选的任务表述。
 */
import { writingRulesBlock } from './writing-rules.js'

export function buildMemoryPrompt(topics: string[], context: string): string {
  return [
    '你是知枢 KnowHub 的长期记忆整理师。请只依据下面提供的仓库事实，提炼值得长期保存、跨会话复用的「长期记忆」候选。',
    ...writingRulesBlock(),
    '',
    '需要提炼的主题：' + topics.join('、'),
    'kind 只能是 memory / preference 之一，两类分别遵循以下写法：',
    '',
    '- memory（稳定事实与约束）：只记长期有效、未来开发或排错时会被反复想起的关键事实（项目目标与核心定位、稳定架构前提、硬性环境/安全边界、容易踩坑的隐含约束），不记一次性细节或流水账。正文用 2-4 句自然中文先讲清事实本身与背后的原因/出处，然后另起一行写「适用范围：用户级 / 项目级 / 具体工作区（选其一并简述）」，再另起一行写「调用条件：在什么具体任务或场景下应当想起这条记忆」。',
    '- preference（明确偏好与习惯）：只记录材料中明确写明或反复一致体现的偏好（例如文档明文规定的语言风格、配置约定、发版习惯、工具偏好），并在正文中交代出处。仅仅是猜测、或只偶然出现一次且语境不明的做法，不要写成 preference；拿不准宁可不产。',
    '',
    '每个主题提炼 1-2 条；没有足够长期价值的主题直接跳过。',
    '输出 JSON 结构：',
    '{"documents":[{"title":"清晰具体的记忆标题","kind":"memory","tags":["标签"],"confidence":0.6,"sources":["相对路径"],"body":"Markdown 正文","uncertain":["待确认事项"]}]}',
    '',
    '仓库事实：',
    context,
  ].join('\n')
}
