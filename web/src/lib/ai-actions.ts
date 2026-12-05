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
