import { describe, expect, it } from 'vitest';
import { clampComposePosition, MIN_VISIBLE_HEADER, readComposePosition, saveComposePosition } from '../src/lib/compose-window';

describe('clampComposePosition', () => {
  it('视口内的位置保持不变', () => {
    expect(clampComposePosition(100, 80, 1440, 900, 680)).toEqual({ x: 100, y: 80 });
  });

  it('拖出左上角时贴边', () => {
    expect(clampComposePosition(-40, -12, 1440, 900, 680)).toEqual({ x: 0, y: 0 });
  });

  it('拖出右侧时保留完整窗口', () => {
    expect(clampComposePosition(1200, 100, 1440, 900, 680)).toEqual({ x: 760, y: 100 });
  });

  it('拖出底部时至少露出标题栏', () => {
    expect(clampComposePosition(100, 2000, 1440, 900, 680)).toEqual({ x: 100, y: 900 - MIN_VISIBLE_HEADER });
  });

  it('窗口比视口更宽时贴左', () => {
    expect(clampComposePosition(50, 10, 600, 800, 680)).toEqual({ x: 0, y: 10 });
  });
});

describe('compose position storage', () => {
  const fakeStorage = () => {
    const data = new Map<string, string>();
    return {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    };
  };

  it('保存后能原样读回', () => {
    const storage = fakeStorage();
    saveComposePosition({ x: 120, y: 240 }, storage);
    expect(readComposePosition(storage)).toEqual({ x: 120, y: 240 });
  });

  it('没有记录或格式损坏时返回 null', () => {
    const storage = fakeStorage();
    expect(readComposePosition(storage)).toBeNull();
    storage.setItem('cm.composePos', '{not json');
    expect(readComposePosition(storage)).toBeNull();
    storage.setItem('cm.composePos', JSON.stringify({ x: 'left', y: 1 }));
    expect(readComposePosition(storage)).toBeNull();
  });
});
