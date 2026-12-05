/**
 * Markdown 格式工具栏：加粗、斜体、下划线、删除线、列表、引用、链接、代码、清除格式。
 * 只操作 textarea 的选区，快捷键与按钮共用 lib/markdown-edit 的实现。
 */
import { Bold, Code, Italic, Link2, List, ListOrdered, Quote, RemoveFormatting, Strikethrough, Underline } from 'lucide-react';
import type { ReactNode, RefObject } from 'react';
import { applyMarkdownCommand, type MarkdownCommand } from '../lib/markdown-edit';

interface Tool {
  group: number;
  cmd: MarkdownCommand;
  label: string;
  shortcut: string;
  icon: (size: number) => ReactNode;
}

const TOOLS: Tool[] = [
  { group: 0, cmd: 'bold', label: '加粗', shortcut: 'Ctrl/⌘+B', icon: (size) => <Bold size={size} /> },
  { group: 0, cmd: 'italic', label: '斜体', shortcut: 'Ctrl/⌘+I', icon: (size) => <Italic size={size} /> },
  { group: 0, cmd: 'underline', label: '下划线', shortcut: 'Ctrl/⌘+U', icon: (size) => <Underline size={size} /> },
  { group: 0, cmd: 'strike', label: '删除线', shortcut: 'Ctrl/⌘+Shift+X', icon: (size) => <Strikethrough size={size} /> },
  { group: 1, cmd: 'ul', label: '无序列表', shortcut: 'Ctrl/⌘+Shift+8', icon: (size) => <List size={size} /> },
  { group: 1, cmd: 'ol', label: '有序列表', shortcut: 'Ctrl/⌘+Shift+7', icon: (size) => <ListOrdered size={size} /> },
  { group: 1, cmd: 'quote', label: '引用', shortcut: 'Ctrl/⌘+Shift+.', icon: (size) => <Quote size={size} /> },
  { group: 2, cmd: 'link', label: '链接', shortcut: 'Ctrl/⌘+K', icon: (size) => <Link2 size={size} /> },
  { group: 2, cmd: 'code', label: '行内代码', shortcut: 'Ctrl/⌘+`', icon: (size) => <Code size={size} /> },
  { group: 3, cmd: 'clear', label: '清除格式', shortcut: '无快捷键', icon: (size) => <RemoveFormatting size={size} /> },
];

export function MarkdownToolbar({
  textareaRef,
  value,
  onChange,
  compact = false,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  value: string;
  onChange: (next: string) => void;
  compact?: boolean;
}) {
  const size = compact ? 13 : 15;
  const groups = [...new Set(TOOLS.map((tool) => tool.group))];

  return (
    <div className="flex items-center gap-0.5" role="toolbar" aria-label="Markdown 格式">
      {groups.map((group, index) => (
        <div key={group} className="flex items-center gap-0.5">
          {index > 0 && <span className="mx-1 h-4 w-px bg-line" aria-hidden="true" />}
          {TOOLS.filter((tool) => tool.group === group).map((tool) => (
            <button
              key={tool.cmd}
              type="button"
              className={`icon-btn ${compact ? '!h-[26px] !w-[26px]' : ''}`}
              title={`${tool.label}（${tool.shortcut}）`}
              aria-label={tool.label}
              // 保持 textarea 的焦点与选区，点按钮不会把光标挪走
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => applyMarkdownCommand(textareaRef.current, value, onChange, tool.cmd)}
            >
              {tool.icon(size)}
            </button>
          ))}
        </div>
      ))}
    </div>
  );
}
