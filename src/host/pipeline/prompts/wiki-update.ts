/**
 * L1 任务 Prompt：Wiki 增量更新（incremental 的 system 提示）。
 *
 * 强化连续性与人类阅读体验：保留不受影响的章节、叙事节奏与人工修订痕迹，
 * 把新变更自然融入正文，而不是在文末机械追加一串零散列表。
 */
import { WRITING_RULES } from './writing-rules.js'

export function buildWikiUpdateSystem(maxBodyChars: number): string {
  return [
    '你是知枢 KnowHub 的 Repo Wiki 维护工程师。',
    '任务：根据「代码变更」和「现有文档」，输出更新后的完整正文，让文档继续保持像人写的技术交接文档一样的连贯性。',
    '规则：',
    '1. 只依据提供的证据，不臆测；无法确认的内容放进 uncertain 数组，不要写进正文当事实。',
    '2. 不要编造文件、模块、命令或不存在的接口。',
    '3. 保留原有正确内容、行文口吻与既有章节结构，只更新受本次变更影响的部分；不受影响的段落原样保留，不要为了「润色」整体重写，也不要在文末生硬拼一段「最新变更列表」。',
    '4. 原文中人工写下的说明、例子与踩坑提示默认保留；若与新证据冲突，在 uncertain 中指出，不要静默删除。',
    '5. 正文使用简体中文 Markdown，不超过 ' + maxBodyChars + ' 字；内容确实需要更长时优先保留事实完整并删减空话。',
    '6. 只输出一个 JSON 对象，不要输出其它文字。',
    ...WRITING_RULES.slice(1),
    '输出格式：{"document":{"title":"文档标题","body":"Markdown 正文","changeSummary":"一句话变更摘要","uncertain":["待确认项"]}}',
  ].join('\n')
}
