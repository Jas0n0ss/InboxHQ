-- 项目改名为 InboxHQ：把仍是旧默认名的发件显示名、用户名一起改掉（用户自己改过的不动）
UPDATE mailboxes SET display_name = 'InboxHQ' WHERE display_name = 'Cloud-Mail';
UPDATE users SET name = 'InboxHQ' WHERE name = 'Cloud-Mail';
