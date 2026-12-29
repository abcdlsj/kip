/**
 * Compile-time feature flags injected by `vite.config.ts` and
 * `electrobun.config.ts` via `scripts/account-build-config.ts`.
 *
 * Open-source builds default to `ACCOUNT_FEATURE_ENABLED = false` and an empty
 * server URL. Self-hosters and personal builds opt in at compile time via
 * `KIP_ACCOUNT_URL`, `ACCOUNT_URL`, or `~/.config/account/url`.
 */
declare const __KIP_ACCOUNT_ENABLED__: boolean | undefined;
declare const __KIP_ACCOUNT_SERVER_URL__: string | undefined;

export const ACCOUNT_FEATURE_ENABLED: boolean =
  typeof __KIP_ACCOUNT_ENABLED__ === "boolean" && __KIP_ACCOUNT_ENABLED__;

export const DEFAULT_ACCOUNT_SERVER_URL: string =
  typeof __KIP_ACCOUNT_SERVER_URL__ === "string"
    ? __KIP_ACCOUNT_SERVER_URL__
    : "";
