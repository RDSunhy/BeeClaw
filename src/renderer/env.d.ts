import type { BeeclawApi } from '@shared/ipc';

declare global {
  interface Window {
    beeclaw: BeeclawApi;
  }
}

export {};
