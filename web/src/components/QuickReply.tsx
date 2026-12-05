import { Maximize2, Send, Wand2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { api } from '../lib/api';
import { handleMarkdownShortcut } from '../lib/markdown-edit';
import { useApp } from '../lib/store';
import type { ComposeInit } from '../lib/types';
import { MarkdownToolbar } from './MarkdownToolbar';
import { Segmented, Spinner, useToast } from './ui';

const TONES = [
  { value: 'concise', label: '简洁' },
  { value: 'professional', label: '专业' },
  { value: 'friendly', label: '友好' },
  { value: 'formal', label: '正式' },
];

/** 快捷回复：支持 Markdown / 原样 双模式与 AI 语气草稿 */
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
  const [tone, setTone] = useState('professional');
  const [busy, setBusy] = useState<'' | 'ai' | 'send'>('');
  const replyRef = useRef<HTMLTextAreaElement>(null);

  async function aiDraft() {
    setBusy('ai');
    try {
      const r = await api.post<{ text: string }>('/ai/reply', { threadId, tone, mode, instructions: body.trim() || undefined });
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
      {mode === 'markdown' && (
        <div className="mb-1.5 flex items-center gap-1 overflow-x-auto border-b border-line pb-1.5">
          <MarkdownToolbar textareaRef={replyRef} value={body} onChange={setBody} compact />
        </div>
      )}
      <textarea
        ref={replyRef}
        className={`input min-h-[96px] resize-y !bg-transparent !border-0 !shadow-none ${mode === 'markdown' ? 'font-mono !text-[13px]' : ''}`}
        placeholder={mode === 'markdown' ? '快速回复（支持 Markdown）… 也可以写下要点，让 AI 帮你起草' : '快速回复（原样发送）… 也可以写下要点，让 AI 帮你起草'}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            void send();
            return;
          }
          if (mode === 'markdown') handleMarkdownShortcut(e, body, setBody);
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
        <div className="flex items-center gap-1 rounded-[9px] border border-line bg-surface-2 p-0.5">
          <select className="h-[26px] bg-transparent px-1.5 text-[12px] text-fg-2 outline-none" value={tone} onChange={(e) => setTone(e.target.value)} aria-label="AI 回复语气">
            {TONES.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
          <button className="btn !h-[26px] !px-2 !text-[12px] text-[#af52de] hover:bg-hover" onClick={aiDraft} disabled={!!busy}>
            {busy === 'ai' ? <Spinner size={13} /> : <Wand2 size={13} />} AI 起草
          </button>
        </div>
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
