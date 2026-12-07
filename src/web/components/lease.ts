import type { SpaceInfo } from '../api';

export type LeaseKind = 'this' | 'other' | 'free' | 'handedOver';

export interface LeaseView {
  kind: LeaseKind;
  /** One line, used in the space header and in Settings. */
  label: string;
  tone: 'ok' | 'info' | 'warn';
}

/** Who sends for a space: this PC, another PC, nobody, or nobody because this PC handed it over. */
export function leaseView(s: Pick<SpaceInfo, 'heldByThisPc' | 'leaseHolder' | 'handedOver'>): LeaseView {
  if (s.heldByThisPc) return { kind: 'this', label: 'Questo PC invia per questo spazio', tone: 'ok' };
  if (s.leaseHolder) return { kind: 'other', label: `L’incarico è del PC ${s.leaseHolder.machineName}`, tone: 'info' };
  if (s.handedOver) return { kind: 'handedOver', label: 'Incarico passato da questo PC: non lo riprende da solo', tone: 'warn' };
  return { kind: 'free', label: 'Nessun PC ha l’incarico: nessuno sta inviando', tone: 'warn' };
}
