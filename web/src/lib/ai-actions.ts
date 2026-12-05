/** 写信台与快速回复共用的 AI 改写动作，后端 /ai/rewrite 按 id 取提示词。 */
export interface AiAction {
  id: string;
  label: string;
}

export const AI_ACTIONS: AiAction[] = [
  { id: 'polish', label: '润色' },
  { id: 'expand', label: '扩写' },
  { id: 'fix', label: '纠错' },
  { id: 'shorten', label: '精简' },
  { id: 'formal', label: '更正式' },
  { id: 'friendly', label: '更友好' },
  { id: 'translate_en', label: '翻译为英文' },
  { id: 'translate_zh', label: '翻译为中文' },
];

/** 工具栏上的一键动作：翻译按钮不限制源语言，后端提示词自带语言识别 */
export const AI_QUICK_ACTIONS: { id: string; label: string; title: string }[] = [
  { id: 'polish', label: '润色', title: '润色正文' },
  { id: 'expand', label: '扩写', title: '扩写正文' },
  { id: 'formal', label: '正式', title: '改写得更正式' },
  { id: 'translate_zh', label: '→中文', title: '一键翻译成中文（自动识别源语言）' },
  { id: 'translate_en', label: '→英文', title: '一键翻译成英文（自动识别源语言）' },
];

const QUICK_IDS = new Set(AI_QUICK_ACTIONS.map((action) => action.id));

/** 其余动作收进 AI 主菜单，避免下拉菜单过长 */
export const AI_MORE_ACTIONS: AiAction[] = AI_ACTIONS.filter((action) => !QUICK_IDS.has(action.id));
