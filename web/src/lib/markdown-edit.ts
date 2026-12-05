/**
 * Markdown 编辑命令：加粗、斜体、下划线、删除线、代码、链接、列表、引用、清除格式。
 * 只做纯文本变换，不依赖框架；工具栏按钮与键盘快捷键共用这一份实现。
 */

export type MarkdownCommand =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strike'
  | 'code'
  | 'link'
  | 'ul'
  | 'ol'
  | 'quote'
  | 'clear';

export interface EditResult {
  text: string;
  /** 执行后应选中的区间，用于把光标放回语义位置 */
  start: number;
  end: number;
}

/** 成对包裹的命令：开标记、闭标记、空选区时插入的占位文字 */
const WRAP: Partial<Record<MarkdownCommand, [string, string, string]>> = {
  bold: ['**', '**', '加粗文字'],
  italic: ['*', '*', '斜体文字'],
  underline: ['<u>', '</u>', '下划线文字'],
  strike: ['~~', '~~', '删除文字'],
  code: ['`', '`', 'code'],
};

/** 行首命令：新增前缀与识别已有前缀的正则 */
const LINES: Partial<Record<MarkdownCommand, { add: (line: string, index: number) => string; strip: RegExp }>> = {
  ul: { add: () => '- ', strip: /^(\s*)(?:[-*+]\s+)/ },
  ol: { add: (_line, index) => `${index + 1}. `, strip: /^(\s*)\d+\.\s+/ },
  quote: { add: () => '> ', strip: /^(\s*)>\s?/ },
};

function lineBounds(value: string, start: number, end: number): [number, number] {
  const from = value.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const next = value.indexOf('\n', end);
  return [from, next === -1 ? value.length : next];
}

function applyWrap(value: string, start: number, end: number, cmd: MarkdownCommand): EditResult {
  const [open, close, placeholder] = WRAP[cmd]!;
  const selected = value.slice(start, end);
  const before = value.slice(0, start);
  const after = value.slice(end);

  // 选区两侧已经是同一对标记：再点一次就拆掉。
  // 斜体要避开加粗的 **，否则会把粗体降级成斜体。
  const insideBold = cmd === 'italic' && (before.endsWith('**') || after.startsWith('**'));
  if (selected && !insideBold && before.endsWith(open) && after.startsWith(close)) {
    return {
      text: before.slice(0, -open.length) + selected + after.slice(close.length),
      start: start - open.length,
      end: end - open.length,
    };
  }

  const inner = selected || placeholder;
  return {
    text: before + open + inner + close + after,
    start: start + open.length,
    end: start + open.length + inner.length,
  };
}

function applyLines(value: string, start: number, end: number, cmd: MarkdownCommand): EditResult {
  const cfg = LINES[cmd]!;
  const [from, to] = lineBounds(value, start, end);
  const lines = value.slice(from, to).split('\n');
  const filled = lines.filter((line) => line.trim().length > 0);
  const remove = filled.length > 0 && filled.every((line) => cfg.strip.test(line));

  const next = lines.map((line, index) => {
    if (!line.trim()) return line;
    if (remove) return line.replace(cfg.strip, '$1');
    const indent = /^\s*/.exec(line)![0];
    return indent + cfg.add(line.slice(indent.length), index) + line.slice(indent.length);
  });

  const block = next.join('\n');
  return { text: value.slice(0, from) + block + value.slice(to), start: from, end: from + block.length };
}

function applyLink(value: string, start: number, end: number): EditResult {
  const label = value.slice(start, end) || '链接文字';
  const url = 'https://';
  const text = `${value.slice(0, start)}[${label}](${url})${value.slice(end)}`;
  const urlStart = start + label.length + 3; // [label]( 之后
  return { text, start: urlStart, end: urlStart + url.length };
}

/** 去掉行内标记与行首标记，只保留文字本身 */
export function stripMarkup(source: string): string {
  return source
    .replace(/<u>([\s\S]*?)<\/u>/gi, '$1')
    .replace(/\*\*([\s\S]*?)\*\*/g, '$1')
    .replace(/__([\s\S]*?)__/g, '$1')
    .replace(/~~([\s\S]*?)~~/g, '$1')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(^|[^\w])_([^_\n]+)_(?!\w)/g, '$1$2')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*>\s?/gm, '')
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/gm, '');
}

function applyClear(value: string, start: number, end: number): EditResult {
  // 没有选区时只清当前行，避免误伤全文
  const [from, to] = start === end ? lineBounds(value, start, end) : [start, end];
  const cleaned = stripMarkup(value.slice(from, to));
  return { text: value.slice(0, from) + cleaned + value.slice(to), start: from, end: from + cleaned.length };
}

/** 纯函数：给定文本、选区与命令，返回新文本与新选区 */
export function applyCommand(value: string, start: number, end: number, cmd: MarkdownCommand): EditResult {
  if (WRAP[cmd]) return applyWrap(value, start, end, cmd);
  if (LINES[cmd]) return applyLines(value, start, end, cmd);
  if (cmd === 'link') return applyLink(value, start, end);
  return applyClear(value, start, end);
}

/** 在 textarea 上执行命令，并把焦点与选区放回去 */
export function applyMarkdownCommand(
  textarea: HTMLTextAreaElement | null,
  value: string,
  onChange: (next: string) => void,
  cmd: MarkdownCommand,
): void {
  if (!textarea) return;
  const result = applyCommand(value, textarea.selectionStart, textarea.selectionEnd, cmd);
  onChange(result.text);
  requestAnimationFrame(() => {
    textarea.focus();
    textarea.setSelectionRange(result.start, result.end);
  });
}

/** 键盘事件的最小结构，避免把 React 类型带进纯逻辑层 */
export interface ShortcutEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  preventDefault: () => void;
  currentTarget: HTMLTextAreaElement;
}

function resolveCommand(event: ShortcutEvent): MarkdownCommand | null {
  if (!event.shiftKey) {
    switch (event.key.toLowerCase()) {
      case 'b':
        return 'bold';
      case 'i':
        return 'italic';
      case 'u':
        return 'underline';
      case 'k':
        return 'link';
      case '`':
        return 'code';
      default:
        return null;
    }
  }
  if (event.code === 'Backquote' || event.key === '`' || event.key === '~') return 'code';
  if (event.code === 'Digit7' || event.key === '&' || event.key === '7') return 'ol';
  if (event.code === 'Digit8' || event.key === '*' || event.key === '8') return 'ul';
  if (event.code === 'Period' || event.key === '>') return 'quote';
  if (event.key.toLowerCase() === 'x') return 'strike';
  return null;
}

/**
 * 处理 Markdown 快捷键，命中返回 true。
 * 映射：Ctrl/⌘+B 加粗、I 斜体、U 下划线、K 链接、` 代码；
 * Shift+7 有序列表、Shift+8 无序列表、Shift+. 引用、Shift+X 删除线。
 */
export function handleMarkdownShortcut(
  event: ShortcutEvent,
  value: string,
  onChange: (next: string) => void,
): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  const cmd = resolveCommand(event);
  if (!cmd) return false;
  event.preventDefault();
  applyMarkdownCommand(event.currentTarget, value, onChange, cmd);
  return true;
}
