-- IMAP / SMTP 网关：给每封邮件分配稳定、递增的 IMAP UID
--
-- IMAP 要求同一文件夹内 UID 严格递增且不复用。InboxHQ 的文件夹由线程标记决定（归档 / 垃圾箱 / 垃圾邮件），
-- 所以线程换文件夹、草稿内容变化时，相关邮件都分配新的 UID（客户端会看到旧 UID 消失、新 UID 出现）。
-- UID 全局递增，因此在任何文件夹里都满足递增要求。

ALTER TABLE messages ADD COLUMN uid INTEGER;
UPDATE messages SET uid = rowid;
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_uid ON messages(uid);

-- 新邮件：分配下一个 UID
CREATE TRIGGER IF NOT EXISTS trg_messages_uid_insert AFTER INSERT ON messages
WHEN NEW.uid IS NULL
BEGIN
  UPDATE messages SET uid = (SELECT COALESCE(MAX(uid), 0) + 1 FROM messages) WHERE rowid = NEW.rowid;
END;

-- 草稿内容变化：IMAP 邮件不可变，换新 UID
CREATE TRIGGER IF NOT EXISTS trg_messages_uid_draft AFTER UPDATE OF updated_at ON messages
WHEN NEW.status = 'draft' AND OLD.updated_at IS NOT NEW.updated_at
BEGIN
  UPDATE messages SET uid = (SELECT COALESCE(MAX(uid), 0) + 1 FROM messages) WHERE rowid = NEW.rowid;
END;

-- 线程换文件夹：线程内所有邮件换新 UID（基数取当前最大值，再按 rowid 依次加 1，保证互不重复）
CREATE TRIGGER IF NOT EXISTS trg_threads_folder_uid AFTER UPDATE OF is_archived, is_trashed, ai_is_spam ON threads
WHEN OLD.is_archived IS NOT NEW.is_archived OR OLD.is_trashed IS NOT NEW.is_trashed OR OLD.ai_is_spam IS NOT NEW.ai_is_spam
BEGIN
  UPDATE messages
     SET uid = (SELECT COALESCE(MAX(uid), 0) FROM messages)
             + (SELECT COUNT(*) FROM messages m2 WHERE m2.thread_id = NEW.id AND m2.rowid <= messages.rowid)
   WHERE thread_id = NEW.id;
END;

