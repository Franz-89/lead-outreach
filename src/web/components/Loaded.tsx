import type { ReactNode } from 'react';
import type { Async } from '../useAsync';
import { errorText } from '../format';
import { Notice } from './Notice';

/** Renders the data of an `Async` once there is some; skeleton while the first load runs; the error with a retry. */
export function Loaded<T>({ state, children, what }: { state: Async<T>; children: (data: T) => ReactNode; what: string }) {
  if (state.data !== undefined) return <>{children(state.data)}</>;
  if (state.error) {
    return (
      <Notice tone="bad" title={`Impossibile caricare ${what}`}>
        <p>{errorText(state.error)}</p>
        <button className="btn btn-sm" style={{ marginTop: 8 }} onClick={state.reload}>Riprova</button>
      </Notice>
    );
  }
  return (
    <div className="stack-sm" aria-busy="true" aria-label={`Caricamento di ${what}`}>
      <div className="skeleton" style={{ width: '40%' }} />
      <div className="skeleton" />
      <div className="skeleton" style={{ width: '75%' }} />
    </div>
  );
}
