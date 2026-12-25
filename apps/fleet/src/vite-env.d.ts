/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_SUPABASE_URL: string | undefined
  readonly VITE_SUPABASE_ANON_KEY: string | undefined
  readonly VITE_TELEMETRY_INGEST_URL: string | undefined
  readonly VITE_TRUCK_ID: string | undefined
  readonly VITE_CARTO_API_KEY?: string | undefined
  readonly VITE_STORE_URL?: string | undefined
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
