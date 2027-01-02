// Release notes shown once after an upgrade. Add an entry for each version;
// the changelog window reads the entry matching the running manifest version.
export const CHANGELOG = {
  '0.0.33': {
    en: [
      'For messages over 24,000 characters, choose Translate to see the request count. Translate the full text in parts or just the first 24,000 characters.',
      'Each part goes to your chosen model and may use credits. Cancel stops future requests. Continue skips completed parts, and you can retry failed parts separately.',
      'Select Review part to jump to a possible issue with list numbers, links, tables or time zones. Check important details against the original.'
    ],
    'zh-CN': [
      '正文超过 24,000 个字符时，点「全文翻译」可先查看请求次数，再选择分段翻译全文或只译前 24,000 个字符。',
      '每段会发给你选择的模型，可能消耗额度。取消后停止发送后续分段。继续时跳过已译内容，也可只重试失败的分段。',
      '发现列表编号、链接、表格或时区可能有出入时，点「核对第 … 段」可跳到对应译文。请对照原文核实重要信息。'
    ]
  },
  '0.0.32': {
    en: [
      'Translate now asks the model to keep time zones. If a time zone the assistant recognizes is missing from the translation, a reminder asks you to check the original.',
      'AI Summary waits up to two minutes for a model on this computer to load and respond. If it times out, check the service and try again. Other hosts still have one minute.'
    ],
    'zh-CN': [
      '「全文翻译」会要求模型保留时区。如果译文中缺少助手识别到的时区，窗口会提醒你对照原文核实时间。',
      '使用本机模型时，单封邮件的「AI 摘要」最长等待两分钟，给模型留出加载时间。超时后可检查服务再重试。其他主机仍为一分钟。'
    ]
  },
  '0.0.31': {
    en: [
      'Open AI Mail Assistant in a message and choose Smart reply. Pick a tone and language, add instructions if needed, then select Generate draft.',
      'Edit and copy the draft, or choose Open reply to grant compose access. Review the recipient and text in Thunderbird before sending. Nothing is sent automatically.',
      'Translate is now at the top. You can translate the original body even while the summary loads or if it fails. Longer messages show Translate excerpt for the first 24,000 characters.'
    ],
    'zh-CN': [
      '在单封邮件的「AI 邮件助手」中选择「智能回复」，选好语气和语言，按需补充要求，再点「生成草稿」。',
      '草稿可编辑、复制。点「打开回复窗口」时才申请撰写权限。请在 Thunderbird 中核对收件人和正文后自行发送，助手不会自动发信。',
      '「全文翻译」已移到窗口顶部。摘要还在生成或失败时也能翻译原文。长邮件会显示「翻译节选」，处理正文前 24,000 个字符。'
    ]
  },
  '0.0.30': {
    en: [
      'All-sites access is removed. In Providers, check the URL and save again to allow that host.',
      'Auto-tagging is off by default. Enabling an account in New mail sends incoming mail to your model without moving it.',
      'If an IMAP move is uncertain, check both folders before retrying. Tag repairs check for manual edits.'
    ],
    'zh-CN': [
      '升级后会移除全站访问权限。请在「提供商」核对地址并重新保存，授权访问该主机。',
      '自动打标默认关闭。在「新邮件」启用账号后，助手会将来信内容发给所选模型，不会移动邮件。',
      'IMAP 移动结果不明时，请先核对两个文件夹再决定是否重试。补标前后会复查手工修改的标签。'
    ]
  },
  '0.0.29': {
    en: [
      'Check the destination before retrying an IMAP move with an uncertain result.',
      'Recover tag synchronization on restart and preserve unrelated labels when keys collide.'
    ],
    'zh-CN': [
      'IMAP 移动结果不明确时先复查目标文件夹，减少重复移动和补标。',
      '重启后恢复标签同步，遇到同键标签时保留原有标签。'
    ]
  },
  '0.0.28': {
    en: [
      'Fixed multi-page selection truncation when more than one page of messages is selected.',
      'Fixed post-move tag re-application (uses folderId and skips Move-only mode and non-tagging accounts like QQ/Gmail).',
      'Translation now uses a dedicated system prompt instead of the summary prompt; batch analysis now surfaces real provider error messages.',
      'Fixed missing SVG icon shapes (eye/error/lock), duplicate tag-chip clicks, multi-part MIME body merging, and GitHub Release zip update channel.'
    ],
    'zh-CN': [
      '修复选中超过一页邮件时被静默截断的问题。',
      '修复移动后补打标签（改用 folderId，且「仅移动」模式及 QQ/Gmail 跳过打标账户不再误补标签）。',
      '邮件翻译改用独立 system prompt（不再与摘要提示词冲突）；批量分析现在透传真实错误原因。',
      '修复部分 SVG 图标图形缺失（眼睛/错误/锁）、摘要建议标签重复点击、多段 MIME 正文覆盖与 GitHub Release zip 更新源配置。'
    ]
  },
  '0.0.27': {
    en: [
      'Corrected the minimum supported Thunderbird version to 121 — releases 0.0.24-0.0.26 wrongly declared 102.',
      'Summary and translation failures now show the real error; the cancelled view also counts analysis failures.'
    ],
    'zh-CN': [
      '最低 Thunderbird 版本修正为 121——0.0.24 至 0.0.26 曾错误声明支持 102。',
      '摘要与翻译失败现在显示具体原因；取消页统计同样包含分析失败数。'
    ]
  },
  '0.0.26': {
    en: [
      'After every future update, a release-notes window will appear once automatically — including this update.',
      'Includes all fixes from v0.0.24: reliable batch processing and cancellation, a working Gemini provider, an unclipped tag-selection menu and accurate result counts.'
    ],
    'zh-CN': [
      '从本次更新起，每次更新完成后会自动弹出一次更新说明窗口。',
      '包含 v0.0.24 的全部修复：批量处理与取消更可靠、Gemini 可用、标签菜单不再被裁切、结果统计更准确。'
    ]
  },
  '0.0.25': {
    en: [
      'Release notes now appear once after each update — including this one.',
      'Brings all fixes from v0.0.24: more reliable batch processing and cancellation, a working Gemini provider, a tag menu that is never clipped, and accurate result counts.'
    ],
    'zh-CN': [
      '更新完成后会显示一次发行说明（即本窗口）。',
      '包含 v0.0.24 的全部修复：批量处理与取消更可靠、Gemini 提供商可用、标签选择菜单不再被页面裁切、结果统计更准确。'
    ]
  }
};

export function notesFor(version, lang) {
  const entry = CHANGELOG[version];
  if (!entry) return null;
  return entry[lang] || entry.en || null;
}
