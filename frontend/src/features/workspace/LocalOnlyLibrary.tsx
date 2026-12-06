import { createContext, useContext } from 'react';

/** True while the open library is stored only on this device, so "sync stopped" wording and the sync button do not apply. */
const LocalOnlyLibraryContext = createContext(false);

export const LocalOnlyLibraryProvider = LocalOnlyLibraryContext.Provider;
export const useLocalOnlyLibrary = () => useContext(LocalOnlyLibraryContext);
