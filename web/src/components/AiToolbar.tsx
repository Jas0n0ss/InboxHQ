import { ChevronDown, Loader2, Wand2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { AI_MORE_ACTIONS, AI_QUICK_ACTIONS } from '../lib/ai-actions';
import { Menu, MenuItem, MenuSep } from './ui';

/**
 * 编辑工具栏里的 AI 区块：润色/扩写/正式/译中/译英 做成一键按钮，
 * 其余动作收进「AI」下拉，避免菜单过长。
 */
export function AiToolbar({
  onAction,
  busy = false,
  compact = false,
  renderExtra,
}: {
  onAction: (action: string) => void;
  busy?: boolean;
  compact?: boolean;
  /** 额外菜单项（例如快速回复的「起草回复」子菜单），会放在动作列表上方 */
  renderExtra?: (close: () => void) => ReactNode;
}) {
  const size = compact ? '!h-[26px] !px-1.5 !text-[11.5px]' : '!h-7 !px-2 !text-[12px]';

  return (
    <div className="flex flex-none items-center gap-0.5">
      {AI_QUICK_ACTIONS.map((action) => (
        <button
          key={action.id}
          type="button"
          className={`btn btn-ghost ${size} text-[#af52de]`}
          title={action.title}
          aria-label={action.title}
          disabled={busy}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => onAction(action.id)}
        >
          {action.label}
        </button>
      ))}
      <Menu
        width={190}
        trigger={() => (
          <button type="button" className={`btn btn-ghost ${size} text-[#af52de]`} title="更多 AI 功能" disabled={busy}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />} AI <ChevronDown size={11} />
          </button>
        )}
      >
        {(close) => (
          <>
            {renderExtra?.(close)}
            {renderExtra && <MenuSep />}
            {AI_MORE_ACTIONS.map((action) => (
              <MenuItem
                key={action.id}
                onClick={() => {
                  close();
                  onAction(action.id);
                }}
              >
                {action.label}
              </MenuItem>
            ))}
          </>
        )}
      </Menu>
    </div>
  );
}
