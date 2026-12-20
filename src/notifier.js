import { execFile } from 'node:child_process';

/**
 * Send a native macOS desktop notification via osascript (no external dependencies).
 * Safely passes text via argv to avoid shell interpolation.
 */
export function sendMacNotification({ title, message }, options = {}) {
  const enabled =
    options.enabled !== undefined
      ? Boolean(options.enabled)
      : process.env.MAC_NOTIFICATIONS !== 'false';
  const platform = options.platform || process.platform;
  const execFileImpl = options.execFileImpl || execFile;

  if (!enabled || platform !== 'darwin') {
    return false;
  }

  const safeTitle = String(title || 'Job Hunter').slice(0, 120);
  const safeMessage = String(message || '').slice(0, 240);

  const script = [
    'on run argv',
    '  display notification (item 2 of argv) with title (item 1 of argv)',
    'end run',
  ].join('\n');

  execFileImpl('osascript', ['-e', script, '--', safeTitle, safeMessage], (err) => {
    if (err) {
      console.warn('[Notify] macOS notification failed:', err.message);
    }
  });

  return true;
}
