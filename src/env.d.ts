/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

interface Window {
  aistudio?: {
    hasSelectedApiKey?: () => Promise<boolean>;
    openSelectKey?: () => Promise<void>;
  };
  webkitAudioContext?: typeof AudioContext;
}

declare namespace NodeJS {
  interface ProcessEnv {
    GEMINI_API_KEY?: string;
    APP_URL?: string;
  }
}
