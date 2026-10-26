/// <reference types="vite/client" />

interface Window {
  piDesktop?: {
    getAppVersion: () => Promise<string>;
    chooseDirectory: (opts?: { title?: string }) => Promise<string | null>;
  };
}