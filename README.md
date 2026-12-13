# Impulse PT neck sensorimotor trainer

Camera-guided neck exercises that run in the browser: head repositioning (eyes closed), target finding, movement tracking and target relocation. Face tracking (MediaPipe Face Landmarker) runs on the device; video is never recorded or sent anywhere. Results are kept in the visitor's own browser (localStorage) with CSV export.

For exercise and education only. Not for diagnosis or assessment.

## Run locally

    python3 -m http.server 8000
    # open http://localhost:8000

The camera only works on `localhost` or `https://`.

## Publish with GitHub Pages

1. Create a repository (public, or private on a paid plan) and push this folder to the `main` branch.
2. Repository Settings > Pages > Source: "Deploy from a branch", branch `main`, folder `/ (root)`.
3. Custom domain (recommended): in Settings > Pages enter e.g. `trainer.<your-domain>`, then at your DNS provider add a CNAME record `trainer` pointing to `<github-username>.github.io`. Tick "Enforce HTTPS" once the certificate is issued.

A subdomain of your own site matters: browsers treat it as the same site as your WordPress pages, so saved history keeps working when the trainer is embedded (Safari blocks storage in iframes from other sites).

`.nojekyll` is included so GitHub serves the files as they are.

## Add it to a WordPress / Elementor page

Option A, embed: add an **HTML** widget and paste

    <iframe src="https://trainer.<your-domain>/?embed"
            allow="camera; fullscreen"
            style="width:100%;height:90vh;min-height:640px;border:0;border-radius:12px"
            title="Neck sensorimotor trainer"></iframe>

`?embed` hides the trainer's own header so it sits inside your page. `allow="camera; fullscreen"` is required.

If the camera does not start inside the page but works when the trainer is opened directly, a security plugin or the host is sending a `Permissions-Policy` header that blocks the camera. Allow it for the trainer's address, e.g. `Permissions-Policy: camera=(self "https://trainer.<your-domain>")`.

Option B, link: add a **Button** widget linking to `https://trainer.<your-domain>/`. Simplest, and full screen works without any iframe settings.

## Branding

Colors are CSS variables at the top of `style.css`: `--band` (header and hero) and `--acc` (buttons and targets). The name appears in `index.html` (title, header, footer).

## Files

- `index.html`, `style.css`, `app.js`: the app
- `vendor/`: MediaPipe tasks-vision 0.10.35 bundle, wasm, and the `face_landmarker.task` model
- `fonts/`: Figtree, self-hosted (no requests to Google)
- `licenses/`: MediaPipe (Apache 2.0) and Figtree (SIL OFL) licences

About 15 MB downloads on the first visit (one wasm build plus the model); the browser caches it after that.
