/**
 * L1 任务 Prompt：知识质量检查（模型质检，默认关闭，设置开启后才调用）。
 *
 * 只输出问题清单，不改写正文、不创造新事实、不打分设门槛。
 * 规则质检（零调用）见 pipeline/quality.ts，两者结果合并后附在候选的审核信息里。
 */

export function buildQualityCheckPrompt(input: { title: string; kind: string; body: string }): string {
  const wikiChecks = [
    '开篇是否直击核心思路/心智模型，读者能否顺着脉络理解机制与设计意图，而不是看一份按文件罗列的流水账',
    '是否存在明显的「代码翻译腔」（反复出现「该模块负责……」「通过调用 X 实现 Y」而缺少设计原因与边界）',
    '是否存在大量重复、空泛套话、无意义的总结段，或把自然段强行拆成满屏「- **术语**：说明」列表',
    '是否与正文自述的来源一致、是否存在编造内容或把未证实推断写成既定事实',
    '父子关系与交叉引用是否合理（引用了不存在的文档也算问题）',
  ]
  const memoryChecks = [
    '是否值得长期保留、能否被未来人或 Agent 直接拿来辅助判断',
    '是否出现死板填表腔（例如出现多处「未记录 / 暂无」空字段）或与常识明显重复',
    '是否有明确作用域与有效来源、是否已经过时',
    '是否包含不必要的铺垫，或把推测当成明确事实/用户偏好来陈述',
  ]
  const checks = input.kind === 'wiki' ? wikiChecks : input.kind === 'memory' || input.kind === 'preference' ? memoryChecks : [...wikiChecks.slice(0, 3), ...memoryChecks.slice(1)]
  return [
    '你是知枢 KnowHub 的知识质量检查员。请站在资深工程师阅读文档的视角，只依据下面这篇知识正文做质量检查，不要改写它，也不要补充任何新事实。',
    '逐项检查：',
    ...checks.map((item, index) => (index + 1) + '. ' + item),
    '只输出一个 JSON 对象：{"issues":["问题一","问题二"]}。每条问题一句话、指出具体位置或段落主题；没有问题时输出 {"issues":[]}。不要给分数，不要输出 JSON 之外的文字。',
    '',
    '知识类型：' + input.kind,
    '标题：' + input.title,
    '正文：',
    input.body.slice(0, 6000),
  ].join('\n')
}
