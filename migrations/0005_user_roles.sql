ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'
  CHECK (role IN ('member', 'moderator', 'admin'));
UPDATE users SET role = 'admin' WHERE is_admin = 1;
