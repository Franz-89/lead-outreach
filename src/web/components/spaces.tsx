import { createContext, useContext } from 'react';
import type { SpaceInfo } from '../api';

/** The spaces of Jira with their state on this PC, loaded once by the shell and refreshed after actions. */
export interface SpacesState {
  spaces: SpaceInfo[];
  reload: () => void;
}
export const SpacesContext = createContext<SpacesState>({ spaces: [], reload: () => undefined });
export const useSpaces = (): SpacesState => useContext(SpacesContext);
