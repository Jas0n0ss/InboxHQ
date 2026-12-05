import { Maximize2, PenLine, Send, Undo2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { api } from '../lib/api';
import { handleMarkdownShortcut } from '../lib/markdown-edit';
import { useApp } from '../lib/store';
import type { ComposeInit } from '../lib/types';
import { AiToolbar } from './AiToolbar';
import { MarkdownToolbar } from './MarkdownToolbar';
import { MenuItem, Segmented, Spinner, SubMenu, useToast } from './ui';

const TONES = [
  { value: 'concise', label: '简洁' },
  { value: 'professional', label: '专业' },
  { value: 'friendly', label: '友好' },
  { value: 'formal', label: '正式' },
];

/** 快捷回复：支持 Markdown / 原样 双模式，AI 菜单可起草或对正文做改写 */
export function QuickReply({
  threadId,
  onSent,
  onExpand,
  buildReply,
}: {
  threadId: string;
  onSent: () => void;
  onExpand: (body: string, mode: 'markdown' | 'plain') => void;
  buildReply: (body: string, mode: 'markdown' | 'plain') => ComposeInit;
}) {
  const toast = useToast();
  const { bump } = useApp();
  const [body, setBody] = useState('');
  const [mode, setMode] = useState<'markdown' | 'plain'>(() => (localStorage.getItem('cm.composeMode') as 'markdown' | 'plain') || 'markdown');
  const [busy, setBusy] = useState<'' | 'ai' | 'send'>('');
  const [undo, setUndo] = useState<string | null>(null);
  const replyRef = useRef<HTMLTextAreaElement>(null);

  // 手动编辑后不再提供「撤销 AI 修改」，避免把用户自己的改动一起回滚
  function updateBody(next: string) {
    setBody(next);
    setUndo(null);
  }

  async function aiDraft(tone: string) {
    setBusy('ai');
    try {
      const r = await api.post<{ text: string }>('/ai/reply', { threadId, tone, mode, instructions: body.trim() || undefined });
      setUndo(body);
      setBody(r.text);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function aiRewrite(action: string) {
    if (!body.trim()) return toast('请先输入内容', 'error');
    setBusy('ai');
    try {
      const r = await api.post<{ text: string }>('/ai/rewrite', { text: body, action, mode });
      setUndo(body);
      setBody(r.text);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }

  async function send() {
    if (!body.trim()) return;
    setBusy('send');
    try {
      const init = buildReply(body, mode);
      // 快捷回复不附带引用原文：发送内容即输入内容
      await api.post('/compose/send', { ...init, body, mode, to: init.to, cc: [], attachments: [] });
      toast('已发送', 'success');
      setBody('');
      setUndo(null);
      bump();
      onSent();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="card mt-5 rounded-2xl p-3">
      <div className="mb-1.5 flex flex-wrap items-center gap-x-1 gap-y-0.5 border-b border-line pb-1.5">
        {mode === 'markdown' && (
          <>
            <MarkdownToolbar textareaRef={replyRef} value={body} onChange={updateBody} compact />
            <span className="mx-1 h-4 w-px flex-none bg-line" aria-hidden="true" />
          </>
        )}
        <AiToolbar
          busy={busy === 'ai'}
          onAction={aiRewrite}
          compact
          renderExtra={(close) => (
            <SubMenu icon={<PenLine size={13} />} label="起草回复">
              {TONES.map((t) => (
                <MenuItem
                  key={t.value}
                  onClick={() => {
                    close();
                    void aiDraft(t.value);
                  }}
                >
                  {t.label}
                </MenuItem>
              ))}
            </SubMenu>
          )}
        />
        {undo !== null && (
          <button
            className="btn btn-ghost !h-[26px] !px-2"
            title="撤销 AI 修改"
            aria-label="撤销 AI 修改"
            onClick={() => {
              setBody(undo);
              setUndo(null);
            }}
          >
            <Undo2 size={13} />
          </button>
        )}
      </div>
      <textarea
        ref={replyRef}
        className={`input min-h-[96px] resize-y !bg-transparent !border-0 !shadow-none ${mode === 'markdown' ? 'font-mono !text-[13px]' : ''}`}
        placeholder={mode === 'markdown' ? '快速回复（支持 Markdown）… 也可以写下要点，让 AI 帮你起草' : '快速回复（原样发送）… 也可以写下要点，让 AI 帮你起草'}
        value={body}
        onChange={(e) => updateBody(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void send();
            return;
          }
          if (mode === 'markdown') handleMarkdownShortcut(e, body, updateBody);
        }}
        aria-label="快速回复"
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Segmented
          value={mode}
          onChange={(v) => (setMode(v), localStorage.setItem('cm.composeMode', v))}
          options={[
            { value: 'markdown', label: 'Markdown' },
            { value: 'plain', label: '原样发送' },
          ]}
        />

        <div className="flex-1" />
        <button className="icon-btn" title="在写信台中打开（含引用、附件、抄送）" aria-label="展开到写信台" onClick={() => onExpand(body, mode)}>
          <Maximize2 size={15} />
        </button>
        <button className="btn btn-primary" onClick={send} disabled={!body.trim() || !!busy}>
          {busy === 'send' ? <Spinner size={14} className="!text-white" /> : <Send size={14} />} 发送
        </button>
      </div>
    </div>
  );
}
