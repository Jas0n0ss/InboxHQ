/**
 * 写信浮窗的位置计算：只允许在视口内移动，并且至少留出标题栏高度。
 * 抽成纯函数，方便测试与后续复用到其它浮层。
 */

export const COMPOSER_POS_KEY = 'cm.composePos';

/** 窗口顶部至少要露出这么多像素，否则拖出去就再也点不到了 */
export const MIN_VISIBLE_HEADER = 46;

export interface Point {
  x: number;
  y: number;
}

export function clampComposePosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  panelWidth: number,
): Point {
  return {
    x: Math.min(Math.max(0, x), Math.max(0, viewportWidth - panelWidth)),
    y: Math.min(Math.max(0, y), Math.max(0, viewportHeight - MIN_VISIBLE_HEADER)),
  };
}

export function readComposePosition(storage: Pick<Storage, 'getItem'> = localStorage): Point | null {
  try {
    const raw = storage.getItem(COMPOSER_POS_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { x?: unknown; y?: unknown };
    if (typeof parsed.x !== 'number' || typeof parsed.y !== 'number') return null;
    return { x: parsed.x, y: parsed.y };
  } catch {
    return null;
  }
}

export function saveComposePosition(position: Point, storage: Pick<Storage, 'setItem'> = localStorage): void {
  try {
    storage.setItem(COMPOSER_POS_KEY, JSON.stringify(position));
  } catch {
    // 隐私模式或配额满时忽略，位置只是体验优化
  }
}
