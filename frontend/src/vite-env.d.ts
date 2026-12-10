/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_BLOCKFROST_API_KEY?: string;
  readonly VITE_KOIOS_API_KEY?: string;
  readonly VITE_PROVIDER?: string;
  readonly VITE_SETTINGS_POLICY_ID?: string;
  readonly VITE_SETTINGS_TOKEN_NAME?: string;
  readonly VITE_SETTINGS_ADDRESS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
