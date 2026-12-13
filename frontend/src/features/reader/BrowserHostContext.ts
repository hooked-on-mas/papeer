import { createContext } from 'react';
import type { HistoryPort, HistoryWindowPort } from './navigation/browserHistoryBridge';

/**
 * The browser's own session history and tab title, injected by the web composition. Without it (desktop
 * shell, fixtures) the document title and the browser-back bridge stay off.
 */
export type BrowserHost = { history: HistoryPort; window: HistoryWindowPort; getTitle(): string; setTitle(title: string): void };
export const BrowserHostContext = createContext<BrowserHost | null>(null);
