/// <reference types="vite/client" />

interface Window {
  piDesktop?: {
    getAppVersion: () => Promise<string>;
    chooseDirectory: () => Promise<string | null>;
  };
}