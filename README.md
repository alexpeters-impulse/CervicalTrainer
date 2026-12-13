# Cervical JPE trainer

Browser app for cervical joint position error (JPE) testing/training and head-guided target finding, using the laptop camera. Face tracking (MediaPipe Face Landmarker) runs locally; no video leaves the device.

## Run locally

    cd jpe-trainer
    python3 -m http.server 8000
    # open http://localhost:8000

The camera only works on `localhost` or `https://`.

## Deploy

Static files only: drop the folder on Netlify, Vercel, Cloudflare Pages or GitHub Pages.

## How it measures

- Head orientation comes from the face's 3D transform matrix; the "laser" is the nose direction relative to a neutral calibration taken at the start of every session.
- JPE: eyes closed, voice cues, auto-detected return (head still and back within 40% of peak excursion) or Space bar. Reports AE, CE (overshoot +/undershoot -), VE per movement; 4.5 deg reference line.
- Target finding: dwell-to-acquire targets; reaction time, time to target, path efficiency, overshoots. Hidden-cursor mode scores landing error.
- Movement tracking: follow a target moving at constant angular speed along a figure of eight, zigzag or random closed curve. Mean/RMS tracking error, time on target (within 3 deg), lag (time shift that best aligns head and target) and error after removing lag. Results show target path vs head trace.
- Target relocation: memorise an off-neutral target (rotation or flex/ext, 20/30/40 deg) with eyes open, return to centre, relocate with eyes closed. AE, CE (past +/short -), VE per position; test or training mode.
- History is stored in localStorage; CSV export per session or all.

## Files

- `index.html`, `style.css`, `app.js`: the app
- `vendor/`: MediaPipe tasks-vision 0.10.35 bundle, wasm, and `face_landmarker.task` model (vendored so it works offline)

Not a medical device. The camera method has not been validated against laser or motion-capture JPE.
