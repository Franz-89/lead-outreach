import type { ReactNode } from 'react';

const ICON = { info: 'i', warn: '!', bad: '✕', ok: '✓' } as const;

/** An inline message. Problems use role="alert" so they are announced; the rest is a polite status. */
export function Notice({ tone = 'info', title, children, live }: { tone?: keyof typeof ICON; title?: string; children?: ReactNode; live?: boolean }) {
  return (
    <div className={`notice notice-${tone}`} role={tone === 'bad' ? 'alert' : live ? 'status' : undefined}>
      <span aria-hidden="true">{ICON[tone]}</span>
      <div className="stack-sm">
        {title && <strong>{title}</strong>}
        {children && <div>{children}</div>}
      </div>
    </div>
  );
}
