import { describe, expect, it } from 'vitest';
import { applyCommand, stripMarkup } from '../src/lib/markdown-edit';

const run = (value: string, start: number, end: number, cmd: Parameters<typeof applyCommand>[3]) =>
  applyCommand(value, start, end, cmd);

describe('markdown-edit 行内标记', () => {
  it('空选区插入占位文字并选中它', () => {
    expect(run('', 0, 0, 'bold')).toEqual({ text: '**加粗文字**', start: 2, end: 6 });
  });

  it('包裹选区后再执行一次会拆掉标记', () => {
    const wrapped = run('abc', 0, 3, 'bold');
    expect(wrapped.text).toBe('**abc**');
    expect(run(wrapped.text, wrapped.start, wrapped.end, 'bold')).toEqual({ text: 'abc', start: 0, end: 3 });
  });

  it('下划线用 HTML 标签，斜体用单星号', () => {
    expect(run('x', 0, 1, 'underline').text).toBe('<u>x</u>');
    expect(run('x', 0, 1, 'italic').text).toBe('*x*');
    expect(run('x', 0, 1, 'strike').text).toBe('~~x~~');
    expect(run('x', 0, 1, 'code').text).toBe('`x`');
  });

  it('斜体不会把外层的加粗标记吃掉', () => {
    expect(run('**abc**', 2, 5, 'italic').text).toBe('***abc***');
  });

  it('链接把选区作为文字，并选中默认 URL', () => {
    const result = run('docs', 0, 4, 'link');
    expect(result.text).toBe('[docs](https://)');
    expect(result.text.slice(result.start, result.end)).toBe('https://');
  });
});

describe('markdown-edit 行首命令', () => {
  it('给多行加无序列表，再执行一次撤销', () => {
    const added = run('a\nb', 0, 3, 'ul');
    expect(added.text).toBe('- a\n- b');
    expect(run(added.text, added.start, added.end, 'ul').text).toBe('a\nb');
  });

  it('有序列表按行编号', () => {
    expect(run('a\nb\nc', 0, 5, 'ol').text).toBe('1. a\n2. b\n3. c');
  });

  it('引用保留缩进', () => {
    expect(run('  a', 2, 3, 'quote').text).toBe('  > a');
  });

  it('空行不追加前缀', () => {
    expect(run('a\n\nb', 0, 4, 'ul').text).toBe('- a\n\n- b');
  });
});

describe('markdown-edit 清除格式', () => {
  it('去掉行内标记并保留文字', () => {
    expect(stripMarkup('**a** [b](https://x) `c` ~~d~~')).toBe('a b c d');
  });

  it('没有选区时只清当前行', () => {
    const result = run('# 标题\n正文', 0, 0, 'clear');
    expect(result.text).toBe('标题\n正文');
  });

  it('保留普通的下划线命名', () => {
    expect(stripMarkup('user_name 与 user_id')).toBe('user_name 与 user_id');
  });
});
