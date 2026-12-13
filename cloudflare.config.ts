import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
  worker: {
    name: process.env.WECHATSTEP_WORKER_NAME || "wechat-step-cloudflare",
    entrypoint: "./cloudflare/index.ts",
    compatibilityDate: "2026-12-10",
    workersDev: true,
    previewUrls: false,
    assets: { runWorkerFirst: true },
    triggers: [triggers.scheduled({ schedule: "* * * * *" })],
    observability: { logs: { enabled: true, invocationLogs: false } },
    env: {
      ASSETS: bindings.assets(),
      DB: bindings.d1({ name: "wechat-step-cloudflare", id: process.env.WECHATSTEP_D1_ID || undefined }),
      ACCESS_TEAM: bindings.text(process.env.WECHATSTEP_ACCESS_TEAM || ""),
      ACCESS_AUD: bindings.text(process.env.WECHATSTEP_ACCESS_AUD || ""),
      CREDENTIAL_KEY: bindings.secret(),
    },
  },
});
