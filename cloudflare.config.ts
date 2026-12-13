import { bindings, defineConfig, triggers } from "cf/config";

const accessConfigured = process.env.WECHATSTEP_ACCESS_TEAM || process.env.WECHATSTEP_ACCESS_AUD;
const authMode = process.env.WECHATSTEP_AUTH_MODE ?? (accessConfigured ? "access" : "password");
if (!["access", "password"].includes(authMode)) throw new Error("WECHATSTEP_AUTH_MODE must be access or password");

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
      AUTH_MODE: bindings.text(authMode),
      ADMIN_USERNAME: authMode === "password" && bindings.secret(),
      ADMIN_PASSWORD: authMode === "password" && bindings.secret(),
      LOGIN_LIMIT: authMode === "password" && bindings.rateLimit({
        namespace: "9204103", simple: { limit: 5, period: 60 },
      }),
      ACCESS_TEAM: bindings.text(process.env.WECHATSTEP_ACCESS_TEAM || ""),
      ACCESS_AUD: bindings.text(process.env.WECHATSTEP_ACCESS_AUD || ""),
      CREDENTIAL_KEY: bindings.secret(),
    },
  },
});
