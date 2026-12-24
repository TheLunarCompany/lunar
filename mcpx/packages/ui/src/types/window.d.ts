import type { mcpxStore } from "../store/mcpx";

declare global {
  interface Window {
    __MCPX_STORE__?: typeof mcpxStore;
  }
}

export {};
