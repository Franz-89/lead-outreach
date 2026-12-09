/** IPC with the launcher (src: launcher/launcher.mjs). Without a parent channel (npm start, dev) everything here is a no-op. */

export type LauncherMessage = { type: 'check-updates' };

/** True when this process was forked by the launcher and has an IPC channel to it. */
export function hasLauncher(): boolean {
  return typeof process.send === 'function';
}

/** Sends a message to the launcher. Returns false when there is no channel or the send failed. */
export function sendToLauncher(message: LauncherMessage): boolean {
  if (typeof process.send !== 'function') return false;
  try {
    return process.send(message) !== false;
  } catch {
    return false;
  }
}

/** Asks the launcher to check for updates now. */
export const requestUpdateCheck = (): boolean => sendToLauncher({ type: 'check-updates' });

/** Handles messages from the launcher: `{type:'shutdown'}` runs `onShutdown`; anything else is ignored. */
export function handleLauncherMessage(message: unknown, onShutdown: () => void): void {
  if (message !== null && typeof message === 'object' && (message as { type?: unknown }).type === 'shutdown') onShutdown();
}

/** Installs the message handler on the process when a launcher channel exists. */
export function listenToLauncher(onShutdown: () => void): void {
  if (typeof process.send !== 'function') return;
  process.on('message', (m) => handleLauncherMessage(m, onShutdown));
}
