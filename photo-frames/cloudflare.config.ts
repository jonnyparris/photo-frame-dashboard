import { bindings, defineConfig } from "cf/config";

// Photo frames for family: one Worker serves every gift frame. Each frame has its own key and
// profile (KV `frame:<sha256(key)>`), so frames can differ and one key can be revoked alone.
// Ruskin's own Home HQ frame is a different Worker (dashboard/, `home-dashboard`) and is not
// touched by this one.
//
// Secrets (cf workers secrets update <NAME> --worker photo-frames --type secret_text --text <v>):
// - IMMICH_KEY_<ID>: per-frame Immich API key (asset.read, asset.view, album.read), e.g.
//   IMMICH_KEY_MUM, IMMICH_KEY_JR. Falls back to IMMICH_KEY if no per-frame key is set.
// - SIGNING_KEY: random string; signs image URLs so the Worker is not an open Immich proxy
// Plain vars below. Existing secrets survive `cf deploy`.
export default defineConfig({
	accountId: "4b430e167a301330d13a9bb42f3986a2", // jonnyparris
	worker: {
		name: "photo-frames",
		compatibilityDate: "2026-12-01",
		entrypoint: "./worker/index.js",
		workersDev: true,
		previewUrls: false,
		observability: { enabled: true },
		assets: {
			notFoundHandling: "single-page-application",
			runWorkerFirst: ["/api/*", "/img/*"],
		},
		env: {
			FRAMES: bindings.kv({ id: "e73803437dbb4e568e101b37c5c4a112" }),
			IMMICH_HOST: bindings.text("https://p.jonnyparris.club"),
			IMMICH_KEY_MUM: bindings.secret(),
			IMMICH_KEY_JR: bindings.secret(),
			SIGNING_KEY: bindings.secret(),
		},
	},
});
