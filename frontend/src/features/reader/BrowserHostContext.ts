import { createContext } from 'react';
import type { HistoryPort, HistoryWindowPort } from './navigation/browserHistoryBridge';
import type { DeviceStorageApi } from '../workspace/deviceStorage';

/**
 * The browser's own session history, tab title and storage, injected by the web composition. Without it (desktop
 * shell, fixtures) the document title, the browser-back bridge and the storage line of the settings stay off.
 */
export type BrowserHost = { history: HistoryPort; window: HistoryWindowPort; getTitle(): string; setTitle(title: string): void; storage?: DeviceStorageApi };
export const BrowserHostContext = createContext<BrowserHost | null>(null);
