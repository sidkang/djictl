import type { Status } from './types.js';

export interface ToolContext {
  status(): Status | undefined;
  mode(): 'idle' | 'connecting' | 'device' | 'demo';
  busy(): boolean;
  supported(key: string, value: string): boolean;
  apply(changes: Record<string, string>): Promise<void>;
  notify(text: string, error?: boolean): void;
}
