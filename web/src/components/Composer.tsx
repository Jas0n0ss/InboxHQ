/**
 * 写信台
 *  - 多发件地址切换、收件人 / 抄送 / 密送标签输入（通讯录联想）
 *  - 本地上传附件、从 R2 云盘选择附件、插入签名、自动保存草稿
 *  - 严格双模式：
 *      Markdown —— 实时预览，发送时渲染为 HTML（并附 Markdown 原文作为纯文本回退）
 *      原样发送 —— 不做任何解析、改写或格式注入，收件人看到的就是输入的原始字符与换行
 *  - AI 润色 / 扩写 / 纠错 / 精简 / 语气 / 翻译，支持撤销
 */
import { MAX_ATTACHMENT_FILE_SIZE, MAX_ATTACHMENT_TOTAL_SIZE, UNDO_SEND_BYPASS_SIZE, needsZipWrap } from '@shared/attachments';
import { renderMarkdownEmail } from '@shared/markdown';
import {
  CheckCheck,
  Clock,
  Columns2,
  Eye,
  FileSignature,
  HardDrive,
  Loader2,
  Maximize2,
  Minimize2,
  Minus,
  Paperclip,
  Send,
  Trash2,
  Undo2,
  X,
} from 'lucide-react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AiToolbar } from './AiToolbar';
import { api, uploadFile } from '../lib/api';
import { clampComposePosition, readComposePosition, saveComposePosition } from '../lib/compose-window';
import { handleMarkdownShortcut } from '../lib/markdown-edit';
import { formatFullTime, formatSize, htmlToText } from '../lib/format';
import { useApp } from '../lib/store';
import type { Address, ComposeAttachment, ComposeInit } from '../lib/types';
import DrivePicker from './DrivePicker';
import { MarkdownToolbar } from './MarkdownToolbar';
import TagInput from './TagInput';
import { Menu, MenuItem, MenuSep, Modal, Segmented, useToast } from './ui';

type Mode = 'markdown' | 'plain';

interface PendingUpload {
  id: string;
  name: string;
  size: number;
  loaded: number;
}

interface Signature {
  id: string;
  name: string;
  html: string;
  mailbox_id: string | null;
  is_default: number;
}

export default function Composer({ init }: { init: ComposeInit }) {
  const { mailboxes, user, closeComposer, openComposer, bump } = useApp();
  const toast = useToast();
  const [from, setFrom] = useState(init.from || user?.default_from || mailboxes[0]?.address || '');
  const [to, setTo] = useState<Address[]>(init.to || []);
  const [cc, setCc] = useState<Address[]>(init.cc || []);
  const [bcc, setBcc] = useState<Address[]>(init.bcc || []);
  const [showCc, setShowCc] = useState(!!(init.cc?.length || init.bcc?.length));
  const [subject, setSubject] = useState(init.subject || '');
  const [mode, setMode] = useState<Mode>(init.mode || (localStorage.getItem('cm.composeMode') as Mode) || 'markdown');
  const [body, setBody] = useState(init.body || '');
  const [attachments, setAttachments] = useState<ComposeAttachment[]>(init.attachments || []);
  const [uploads, setUploads] = useState<PendingUpload[]>([]);
  const uploadSeq = useRef(0);
  const [draftId, setDraftId] = useState<string | undefined>(init.draftId);
  const [scheduling, setScheduling] = useState(false);
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [sending, setSending] = useState(false);
  const [preview, setPreview] = useState<'off' | 'split' | 'only'>('off');
  const [size, setSize] = useState<'normal' | 'max' | 'min'>('normal');
  const [aiBusy, setAiBusy] = useState(false);
  const [undo, setUndo] = useState<string | null>(null);
  const [signatures, setSignatures] = useState<Signature[]>([]);
  const [domainSigs, setDomainSigs] = useState<{ id: string; name: string; signature_html: string }[]>([]);
  const [drivePicker, setDrivePicker] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const dirty = useRef(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragOffset = useRef<{ dx: number; dy: number } | null>(null);
  const moveFrame = useRef(0);
  const pendingPos = useRef<{ x: number; y: number } | null>(null);
  const posRef = useRef<{ x: number; y: number } | null>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(() => {
    if (!window.matchMedia('(min-width: 768px)').matches) return null;
    const stored = readComposePosition();
    if (stored) return { x: Math.max(0, stored.x), y: Math.max(0, stored.y) };
    const width = Math.min(window.innerWidth, 680);
    return { x: Math.max(12, window.innerWidth - width - 24), y: Math.max(12, window.innerHeight - 640 - 12) };
  });
  const [dragging, setDragging] = useState(false);
  const [isDesktop, setIsDesktop] = useState(() => window.matchMedia('(min-width: 768px)').matches);

  const place = (next: { x: number; y: number } | null) => {
    posRef.current = next;
    setPos(next);
  };

  const clampPosition = (x: number, y: number, el: HTMLElement) =>
    clampComposePosition(x, y, window.innerWidth, window.innerHeight, el.offsetWidth);

  function startDrag(e: ReactPointerEvent<HTMLDivElement>) {
    if (!isDesktop || size !== 'normal') return;
    if ((e.target as HTMLElement).closest('button, input, select, textarea, a')) return;
    const el = panelRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    dragOffset.current = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  }

  function moveDrag(e: ReactPointerEvent<HTMLDivElement>) {
    const offset = dragOffset.current;
    const el = panelRef.current;
    if (!offset || !el) return;
    // 每帧最多更新一次，拖动时不触发整棵写信台的重复渲染
    pendingPos.current = clampPosition(e.clientX - offset.dx, e.clientY - offset.dy, el);
    if (moveFrame.current) return;
    moveFrame.current = requestAnimationFrame(() => {
      moveFrame.current = 0;
      if (pendingPos.current) place(pendingPos.current);
    });
  }

  function endDrag(e: ReactPointerEvent<HTMLDivElement>) {
    if (!dragOffset.current) return;
    dragOffset.current = null;
    if (moveFrame.current) {
      cancelAnimationFrame(moveFrame.current);
      moveFrame.current = 0;
    }
    // 松开时把最后一帧没来得及提交的位置补上，避免窗口停在旧位置
    if (pendingPos.current) {
      place(pendingPos.current);
      pendingPos.current = null;
    }
    setDragging(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (posRef.current) saveComposePosition(posRef.current);
  }

  useEffect(() => {
    return () => {
      if (moveFrame.current) cancelAnimationFrame(moveFrame.current);
    };
  }, []);

  useEffect(() => {
    const media = window.matchMedia('(min-width: 768px)');
    const sync = () => setIsDesktop(media.matches);
    media.addEventListener('change', sync);
    return () => media.removeEventListener('change', sync);
  }, []);

  // 首次打开、从最大化/最小化恢复时校正位置，避免窗口落在视口外
  useEffect(() => {
    if (!isDesktop || size !== 'normal') return;
    const el = panelRef.current;
    if (!el) return;
    if (posRef.current) {
      place(clampPosition(posRef.current.x, posRef.current.y, el));
      return;
    }
    const saved = readComposePosition();
    if (saved) {
      place(clampPosition(saved.x, saved.y, el));
      return;
    }
    place({ x: Math.max(12, window.innerWidth - el.offsetWidth - 24), y: Math.max(12, window.innerHeight - el.offsetHeight - 12) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDesktop, size]);

  // 切换分栏预览会改宽度，窗口可能超出右边界，重新夹一次
  useEffect(() => {
    if (!isDesktop || size !== 'normal') return;
    const el = panelRef.current;
    const current = posRef.current;
    if (!el || !current) return;
    place(clampPosition(current.x, current.y, el));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [preview, mode, isDesktop, size]);

  useEffect(() => {
    if (!isDesktop) return;
    const onResize = () => {
      const el = panelRef.current;
      const current = posRef.current;
      if (!el || !current || size !== 'normal') return;
      place(clampPosition(current.x, current.y, el));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDesktop, size]);

  useEffect(() => {
    api
      .get<{ signatures: Signature[]; domainSignatures: { id: string; name: string; signature_html: string }[] }>('/settings/signatures')
      .then((r) => {
        setSignatures(r.signatures);
        setDomainSigs(r.domainSignatures);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    // 没有收件人时焦点留在「收件人」，已有收件人时直接进入正文
    if (!init.body && !init.draftId && init.to?.length) bodyRef.current?.focus();
    if (init.body && init.replyToMessageId) {
      // 回复时光标放在开头
      bodyRef.current?.setSelectionRange(0, 0);
      bodyRef.current?.focus();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const payload = useCallback(
    () => ({ draftId, from, to, cc, bcc, subject, mode, body, attachments, replyToMessageId: init.replyToMessageId || null }),
    [draftId, from, to, cc, bcc, subject, mode, body, attachments, init.replyToMessageId],
  );

  const saveDraft = useCallback(
    async (silent = true) => {
      setSaveState('saving');
      try {
        const r = await api.post<{ id: string }>('/compose/drafts', payload());
        setDraftId(r.id);
        dirty.current = false;
        setSaveState('saved');
        if (!silent) toast('草稿已保存', 'success');
        bump();
        return r.id;
      } catch (e) {
        setSaveState('idle');
        if (!silent) toast((e as Error).message, 'error');
      }
    },
    [payload, toast, bump],
  );

  // 自动保存草稿（停止输入 3 秒后）
  useEffect(() => {
    if (!dirty.current || sending) return;
    const t = setTimeout(() => {
      if (body.trim() || subject.trim() || to.length) saveDraft(true);
    }, 3000);
    return () => clearTimeout(t);
  }, [from, to, cc, bcc, subject, mode, body, attachments, sending, saveDraft]);

  const touch = <T,>(setter: (v: T) => void) => (v: T) => {
    dirty.current = true;
    setSaveState('idle');
    setter(v);
  };

  const markDirty = () => {
    dirty.current = true;
    setSaveState('idle');
  };

  async function close() {
    if (dirty.current && (body.trim() || subject.trim() || to.length)) await saveDraft(true);
    closeComposer();
  }

  async function discard() {
    if ((body.trim() || attachments.length) && !confirm('确定丢弃这封邮件吗？')) return;
    if (draftId) await api.del(`/compose/drafts/${draftId}`).catch(() => {});
    bump();
    closeComposer();
  }

  /** 撤销发送的等待秒数，0 = 关闭（设置 → 通用） */
  const undoSeconds = () => Number(localStorage.getItem('cm.undoSend') ?? 10) || 0;

  async function send(sendAt?: number) {
    if (!to.length && !cc.length && !bcc.length) return toast('请填写收件人', 'error');
    if (uploads.length) return toast('附件仍在上传中', 'error');
    if (!subject.trim() && !confirm('邮件没有主题，确定发送吗？')) return;
    const attachmentBytes = attachments.reduce((n, a) => n + (a.size || 0), 0);
    // 大附件不走服务端的撤销等待队列：后台 waitUntil 有执行时限，等待 10 秒后大文件很容易被中断
    const wait = sendAt || attachmentBytes > UNDO_SEND_BYPASS_SIZE ? 0 : undoSeconds();
    setSending(true);
    try {
      if (!sendAt && !wait) {
        await api.post('/compose/send', payload());
        toast(mode === 'markdown' ? '已发送（Markdown 已渲染为 HTML）' : '已发送（原样纯文本）', 'success');
      } else {
        const r = await api.post<{ id: string }>('/compose/schedule', { ...payload(), sendAt: sendAt ?? Date.now() + wait * 1000 });
        if (sendAt) toast(`已定时：${formatFullTime(sendAt)} 发送`, 'success');
        else
          toast(`${wait} 秒后发送`, 'info', {
            label: '撤销',
            ms: wait * 1000,
            run: async () => {
              try {
                await api.post(`/compose/schedule/${r.id}/cancel`);
                const d = await api.get<{ draft: ComposeInit }>(`/compose/drafts/${r.id}`);
                openComposer({ ...d.draft, draftId: r.id });
              } catch (e) {
                toast((e as Error).message, 'error');
              }
            },
          });
      }
      bump();
      closeComposer();
    } catch (e) {
      toast((e as Error).message, 'error');
      setSending(false);
    }
  }

  function addAttachments(files: ComposeAttachment[]) {
    const pendingBytes = uploads.reduce((n, u) => n + u.size, 0);
    let total = attachments.reduce((n, a) => n + (a.size || 0), 0) + pendingBytes;
    const accepted: ComposeAttachment[] = [];
    for (const f of files) {
      if (attachments.some((a) => a.key === f.key)) continue;
      const size = f.size || 0;
      if (size > MAX_ATTACHMENT_FILE_SIZE) {
        toast(`附件「${f.filename}」超过 ${formatSize(MAX_ATTACHMENT_FILE_SIZE)}`, 'error');
        continue;
      }
      if (total + size > MAX_ATTACHMENT_TOTAL_SIZE) {
        toast(`附件总大小不能超过 ${formatSize(MAX_ATTACHMENT_TOTAL_SIZE)}`, 'error');
        continue;
      }
      total += size;
      accepted.push(f);
    }
    if (!accepted.length) return;
    markDirty();
    setAttachments((prev) => [...prev, ...accepted.filter((f) => !prev.some((a) => a.key === f.key))]);
  }

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    const list = [...files];
    let total = attachments.reduce((n, a) => n + (a.size || 0), 0) + uploads.reduce((n, u) => n + u.size, 0);
    const accepted: File[] = [];
    for (const f of list) {
      if (f.size > MAX_ATTACHMENT_FILE_SIZE) {
        toast(`附件「${f.name}」超过 ${formatSize(MAX_ATTACHMENT_FILE_SIZE)}`, 'error');
        continue;
      }
      if (total + f.size > MAX_ATTACHMENT_TOTAL_SIZE) {
        toast(`附件总大小不能超过 ${formatSize(MAX_ATTACHMENT_TOTAL_SIZE)}`, 'error');
        continue;
      }
      total += f.size;
      accepted.push(f);
    }
    if (fileRef.current) fileRef.current.value = '';
    if (!accepted.length) return;

    const tasks = accepted.map((file) => ({ file, id: String(++uploadSeq.current) }));
    setUploads((prev) => [...prev, ...tasks.map((t) => ({ id: t.id, name: t.file.name, size: t.file.size, loaded: 0 }))]);

    // 同一个文件一个请求，最多并发 3 个；边传边写 R2，速度快且不占 Worker 内存
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const task = tasks[cursor++];
        if (!task) return;
        try {
          // 进度事件很密，限制到约 8 次/秒，避免上传时整棵写信台反复重渲染
          let lastProgressAt = 0;
          const r = await uploadFile<{ files: ComposeAttachment[] }>('/compose/upload?raw=1', task.file, {
            onProgress: (loaded) => {
              const now = performance.now();
              if (now - lastProgressAt < 120) return;
              lastProgressAt = now;
              setUploads((prev) => prev.map((u) => (u.id === task.id ? { ...u, loaded } : u)));
            },
          });
          markDirty();
          setAttachments((prev) => [...prev, ...r.files]);
        } catch (e) {
          toast((e as Error).message, 'error');
        } finally {
          setUploads((prev) => prev.filter((u) => u.id !== task.id));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, tasks.length) }, () => worker()));
  }

  function insertSignature(html: string) {
    // Markdown 模式插入 HTML 片段（Markdown 支持内联 HTML）；原样模式插入签名的纯文本
    const sig = mode === 'markdown' ? html : htmlToText(html);
    const sep = mode === 'markdown' ? '\n\n<br>\n\n' : '\n\n-- \n';
    touch(setBody)(`${body.replace(/\s+$/, '')}${sep}${sig}\n`);
  }

  async function aiRewrite(action: string) {
    if (!body.trim()) return toast('请先输入正文', 'error');
    setAiBusy(true);
    try {
      const r = await api.post<{ text: string }>('/ai/rewrite', { text: body, action, mode });
      setUndo(body);
      touch(setBody)(r.text);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setAiBusy(false);
    }
  }

  const previewHtml = useMemo(() => (mode === 'markdown' && preview !== 'off' ? renderMarkdownEmail(body) : ''), [mode, preview, body]);

  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        send();
      } else if ((e.metaKey || e.ctrlKey) && e.key === 's') {
        e.preventDefault();
        saveDraft(false);
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  });

  const attachmentBytes = attachments.reduce((n, a) => n + (a.size || 0), 0) + uploads.reduce((n, u) => n + u.size, 0);
  const frame =
    // 手机上写信直接全屏；桌面浮窗位置由拖动状态决定，默认落在右下角
    size === 'max' ? 'inset-0 md:inset-8' : size === 'min' ? 'bottom-0 right-4 h-[46px]' : 'inset-0 md:inset-auto md:h-[640px]';
  const width = size === 'min' ? 340 : size === 'normal' ? (preview === 'split' && mode === 'markdown' ? 1000 : 680) : undefined;

  return (
    <div
      ref={panelRef}
      className={`elevated anim-pop fixed z-50 flex flex-col overflow-hidden ${dragging ? 'select-none' : ''} ${size === 'max' ? 'md:rounded-2xl' : size === 'min' ? 'rounded-t-2xl' : 'md:rounded-t-2xl'} ${frame}`}
      style={
        isDesktop && size === 'normal' && pos
          ? { width: `min(100vw, ${width}px)`, left: pos.x, top: pos.y }
          : width
            ? { width: `min(100vw, ${width}px)` }
            : undefined
      }
      role="dialog"
      aria-label="写邮件"
    >
      {/* 标题栏：桌面浮窗可拖动，双击仍在最大化与还原之间切换 */}
      <div
        className={`glass hairline-b flex h-[46px] flex-none select-none items-center gap-2 px-4 ${isDesktop && size === 'normal' ? (dragging ? 'cursor-grabbing' : 'cursor-grab') : ''}`}
        onPointerDown={startDrag}
        onPointerMove={moveDrag}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onDoubleClick={() => setSize(size === 'max' ? 'normal' : 'max')}
        title={isDesktop && size === 'normal' ? '拖动标题栏移动窗口，双击切换最大化' : undefined}
      >
        <span className="t-headline min-w-0 flex-1 truncate">{subject || (init.replyToMessageId ? '回复' : '新邮件')}</span>
        <span className="t-caption text-fg-3">
          {saveState === 'saving' ? '保存中…' : saveState === 'saved' ? (
            <span className="inline-flex items-center gap-1">
              <CheckCheck size={12} /> 草稿已保存
            </span>
          ) : ''}
        </span>
        <button className="icon-btn !h-7 !w-7" onClick={() => setSize(size === 'min' ? 'normal' : 'min')} aria-label="最小化">
          <Minus size={15} />
        </button>
        <button className="icon-btn !h-7 !w-7" onClick={() => setSize(size === 'max' ? 'normal' : 'max')} aria-label={size === 'max' ? '还原' : '最大化'}>
          {size === 'max' ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button className="icon-btn !h-7 !w-7" onClick={close} aria-label="关闭（自动保存草稿）">
          <X size={16} />
        </button>
      </div>

      {size !== 'min' && (
        <>
          <div className="flex-none">
            <div className="hairline-b flex h-[40px] items-center gap-2 px-4">
              <span className="t-footnote w-12 flex-none text-fg-3">发件人</span>
              <select className="h-8 min-w-0 flex-1 bg-transparent text-[13.5px] outline-none" value={from} onChange={(e) => touch(setFrom)(e.target.value)} aria-label="发件人">
                {mailboxes.map((m) => (
                  <option key={m.id} value={m.address}>
                    {m.display_name ? `${m.display_name} <${m.address}>` : m.address}
                    {m.alias_of ? '（别名）' : m.is_shared ? '（共享）' : ''}
                  </option>
                ))}
              </select>
              {!showCc && (
                <button className="t-footnote text-fg-2 hover:text-accent" onClick={() => setShowCc(true)}>
                  抄送 / 密送
                </button>
              )}
            </div>
            <TagInput label="收件人" value={to} onChange={touch(setTo)} autoFocus={!init.to?.length && !init.draftId} />
            {showCc && (
              <>
                <TagInput label="抄送" value={cc} onChange={touch(setCc)} />
                <TagInput label="密送" value={bcc} onChange={touch(setBcc)} />
              </>
            )}
            <div className="hairline-b flex h-[40px] items-center gap-2 px-4">
              <span className="t-footnote w-12 flex-none text-fg-3">主题</span>
              <input className="h-8 min-w-0 flex-1 bg-transparent text-[13.5px] font-medium outline-none" value={subject} onChange={(e) => touch(setSubject)(e.target.value)} aria-label="主题" />
            </div>

            {/* 工具栏 */}
            <div className="hairline-b flex flex-wrap items-center gap-1.5 px-3 py-1.5">
              <Segmented
                value={mode}
                onChange={(v) => {
                  touch(setMode)(v);
                  localStorage.setItem('cm.composeMode', v);
                  if (v === 'plain') setPreview('off');
                }}
                options={[
                  { value: 'markdown', label: 'Markdown', title: '发送时渲染为 HTML，并保留纯文本回退' },
                  { value: 'plain', label: '原样发送', title: '不做任何解析与格式化，收件人收到的就是你输入的内容' },
                ]}
              />
              {mode === 'markdown' && (
                <div className="segmented">
                  <button className={preview === 'off' ? 'on' : ''} onClick={() => setPreview('off')} title="仅编辑">
                    编辑
                  </button>
                  <button className={preview === 'split' ? 'on' : ''} onClick={() => setPreview('split')} title="分栏实时预览（窄屏时上下排列）">
                    <Columns2 size={12} /> 分栏
                  </button>
                  <button className={preview === 'only' ? 'on' : ''} onClick={() => setPreview('only')} title="预览收件人看到的效果">
                    <Eye size={12} /> 预览
                  </button>
                </div>
              )}
              <div className="mx-0.5 h-5 w-px bg-line" />
              <button className="icon-btn" title="上传本地附件" aria-label="上传本地附件" onClick={() => fileRef.current?.click()}>
                <Paperclip size={15} />
              </button>
              <input ref={fileRef} type="file" multiple hidden onChange={(e) => upload(e.target.files)} />
              <button className="icon-btn" title="从 R2 云盘选择" aria-label="从 R2 云盘选择附件" onClick={() => setDrivePicker(true)}>
                <HardDrive size={15} />
              </button>
              <Menu
                width={240}
                trigger={() => (
                  <button className="icon-btn" title="插入签名" aria-label="插入签名">
                    <FileSignature size={15} />
                  </button>
                )}
              >
                {(closeMenu) => (
                  <>
                    {!signatures.length && !domainSigs.length && <div className="t-footnote px-2.5 py-2 text-fg-3">还没有签名，可在「设置 → 签名」中创建</div>}
                    {signatures.map((s) => (
                      <MenuItem key={s.id} onClick={() => (closeMenu(), insertSignature(s.html))} hint={s.is_default ? '默认' : undefined}>
                        {s.name}
                      </MenuItem>
                    ))}
                    {domainSigs.length > 0 && signatures.length > 0 && <MenuSep />}
                    {domainSigs.map((d) => (
                      <MenuItem key={d.id} onClick={() => (closeMenu(), insertSignature(d.signature_html))} hint="域名">
                        {d.name}
                      </MenuItem>
                    ))}
                  </>
                )}
              </Menu>
            </div>

            {mode === 'markdown' && preview !== 'only' && (
              <div className="hairline-b flex flex-none flex-wrap items-center gap-x-1 gap-y-0.5 px-3 py-1">
                <MarkdownToolbar textareaRef={bodyRef} value={body} onChange={touch(setBody)} compact />
                <span className="mx-1 h-4 w-px flex-none bg-line" aria-hidden="true" />
                <AiToolbar onAction={aiRewrite} busy={aiBusy} compact />
                {undo !== null && (
                  <button
                    className="btn btn-ghost !h-[26px] !px-2"
                    title="撤销 AI 修改"
                    aria-label="撤销 AI 修改"
                    onClick={() => (touch(setBody)(undo), setUndo(null))}
                  >
                    <Undo2 size={13} />
                  </button>
                )}
              </div>
            )}

            {mode === 'plain' && preview !== 'only' && (
              <div className="hairline-b flex flex-none items-center gap-1 px-3 py-1">
                <AiToolbar onAction={aiRewrite} busy={aiBusy} compact />
                {undo !== null && (
                  <button
                    className="btn btn-ghost !h-[26px] !px-2"
                    title="撤销 AI 修改"
                    aria-label="撤销 AI 修改"
                    onClick={() => (touch(setBody)(undo), setUndo(null))}
                  >
                    <Undo2 size={13} />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 编辑区 / 预览区 */}
          <div className={`flex min-h-0 flex-1 ${preview === 'split' ? 'flex-col md:flex-row' : ''}`}>
            {preview !== 'only' && (
              <textarea
                ref={bodyRef}
                className={`scroll min-h-0 flex-1 resize-none bg-transparent px-5 py-4 outline-none placeholder:text-fg-3 ${
                  mode === 'markdown' ? 'font-mono text-[13px] leading-[1.7]' : 'text-[14px] leading-[1.65]'
                } ${preview === 'split' ? 'border-b border-line md:border-b-0 md:border-r' : ''}`}
                value={body}
                onChange={(e) => touch(setBody)(e.target.value)}
                onKeyDown={(e) => {
                  if (mode === 'markdown') handleMarkdownShortcut(e, body, touch(setBody));
                }}
                spellCheck={false}
                placeholder={
                  mode === 'markdown'
                    ? '使用 Markdown 书写，例如：\n# 标题\n- 列表项\n**加粗**、[链接](https://example.com)、`代码`\n\n发送时会渲染为排版好的 HTML 邮件。'
                    : '在此输入正文。\n原样发送模式下，收件人收到的内容与你输入的字符、空格和换行完全一致。'
                }
                aria-label="邮件正文"
              />
            )}
            {mode === 'markdown' && preview !== 'off' && (
              <div className="scroll min-h-0 flex-1 bg-surface-2/60 p-3">
                <div className="t-caption mb-2 text-fg-3">收件人看到的效果</div>
                <iframe title="Markdown 预览" sandbox="" srcDoc={previewHtml} className="h-[calc(100%-22px)] w-full rounded-xl border border-line bg-white" style={{ colorScheme: 'light' }} />
              </div>
            )}
          </div>

          {(attachments.length > 0 || uploads.length > 0) && (
            <div className="hairline-t flex max-h-24 flex-none flex-wrap gap-1.5 overflow-auto px-4 py-2">
              {attachments.map((a) => (
                <span key={a.key} className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-surface-2 pl-2 pr-1 text-[12px]">
                  <Paperclip size={12} className="text-fg-3" />
                  <span className="max-w-[180px] truncate">{a.filename}</span>
                  {needsZipWrap(a.filename) && (
                    <span className="rounded bg-accent-soft px-1 text-[10px] text-accent" title="发信服务不能直接发送这种格式，发送时会自动打包为 zip">
                      自动打包
                    </span>
                  )}
                  {a.size ? <span className="text-fg-3">{formatSize(a.size)}</span> : null}
                  <button className="flex h-5 w-5 items-center justify-center rounded hover:bg-hover" onClick={() => touch(setAttachments)(attachments.filter((x) => x.key !== a.key))} aria-label={`移除 ${a.filename}`}>
                    <X size={11} />
                  </button>
                </span>
              ))}
              {uploads.map((u) => (
                <span key={u.id} className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-line bg-surface-2 pl-2 pr-2 text-[12px]">
                  <Loader2 size={12} className="animate-spin text-fg-3" />
                  <span className="max-w-[150px] truncate">{u.name}</span>
                  <span className="text-fg-3">{u.size ? `${Math.round((Math.min(u.loaded, u.size) / u.size) * 100)}%` : ''}</span>
                </span>
              ))}
              <span className={`t-caption ml-auto flex h-7 flex-none items-center ${attachmentBytes > MAX_ATTACHMENT_TOTAL_SIZE ? 'text-danger' : 'text-fg-3'}`}>
                {formatSize(attachmentBytes)} / {formatSize(MAX_ATTACHMENT_TOTAL_SIZE)}
              </span>
            </div>
          )}

          <div className="hairline-t flex flex-none items-center gap-2 px-4 py-2.5">
            <button className="btn btn-primary !px-4" onClick={() => send()} disabled={sending || uploads.length > 0} title={uploads.length ? '附件仍在上传中' : undefined}>
              {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} 发送
            </button>
            <button className="icon-btn" title="定时发送" aria-label="定时发送" onClick={() => setScheduling(true)} disabled={sending || uploads.length > 0}>
              <Clock size={15} />
            </button>
            <span className="t-caption hidden text-fg-3 sm:inline">⌘/Ctrl + Enter</span>
            <div className="flex-1" />
            <span className="t-caption hidden text-fg-3 md:inline">{mode === 'markdown' ? 'HTML 正文 + Markdown 纯文本回退' : '纯文本 · 原样发送'}</span>
            <button className="btn btn-ghost" onClick={() => saveDraft(false)}>
              保存草稿
            </button>
            <button className="icon-btn" title="丢弃" aria-label="丢弃" onClick={discard}>
              <Trash2 size={15} />
            </button>
          </div>
        </>
      )}
      <ScheduleModal open={scheduling} onClose={() => setScheduling(false)} onPick={(t) => (setScheduling(false), send(t))} />
      <DrivePicker open={drivePicker} onClose={() => setDrivePicker(false)} onPick={addAttachments} />
    </div>
  );
}

/** 定时发送：常用时间 + 自定义 */
function ScheduleModal({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (ts: number) => void }) {
  const at = (days: number, h: number, weekday?: number) => {
    const d = new Date();
    if (weekday !== undefined) days = ((weekday - d.getDay() + 7) % 7) || 7;
    d.setDate(d.getDate() + days);
    d.setHours(h, 0, 0, 0);
    return d.getTime();
  };
  const presets = [
    { label: '明天上午', ts: at(1, 8) },
    { label: '明天下午', ts: at(1, 13) },
    { label: '下周一上午', ts: at(0, 8, 1) },
  ];
  const local = (ts: number) => new Date(ts - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  const [custom, setCustom] = useState(() => local(Date.now() + 3600_000));
  const ts = new Date(custom).getTime();
  const valid = ts > Date.now() && ts < Date.now() + 30 * 86400_000;
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="定时发送"
      width={380}
      footer={
        <>
          <button className="btn btn-secondary" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary" disabled={!valid} onClick={() => onPick(ts)}>
            定时发送
          </button>
        </>
      }
    >
      <div className="space-y-1">
        {presets.map((p) => (
          <button key={p.label} className="flex h-10 w-full items-center justify-between rounded-lg px-3 text-[13px] hover:bg-hover" onClick={() => onPick(p.ts)}>
            <span>{p.label}</span>
            <span className="text-fg-2">{formatFullTime(p.ts)}</span>
          </button>
        ))}
      </div>
      <label className="t-footnote mt-3 block text-fg-2">
        自定义时间（30 天内）
        <input type="datetime-local" className="input mt-1" value={custom} min={local(Date.now())} onChange={(e) => setCustom(e.target.value)} />
      </label>
    </Modal>
  );
}
