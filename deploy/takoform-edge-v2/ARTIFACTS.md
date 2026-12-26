# Edge 2.0 Worker artifact pins

The module pins the Worker manifest by an exact source commit and SHA-256. The
manifest in turn pins each Worker file by exact source commit and SHA-256.
Release tags and moving refs are not used for this artifact chain.

For a Worker update:

1. Commit the new Worker bytes first and record that full commit SHA as
   `<artifact-commit>`.
2. Generate the Worker manifest URL and per-file digest from those exact bytes:

   ```sh
   node scripts/edge-v2-artifacts.mjs --pin-artifact <artifact-commit>
   node scripts/edge-v2-artifacts.mjs --check
   ```

3. Commit the generated Worker manifest and record its full SHA as
   `<manifest-commit>`.
4. Pin the Terraform defaults to that exact manifest commit and its byte digest:

   ```sh
   node scripts/edge-v2-artifacts.mjs --pin-manifest <manifest-commit>
   node scripts/edge-v2-artifacts.mjs --check
   node --test scripts/edge-v2-artifacts.test.mjs
   ```

5. Commit the Terraform pin update. The final check verifies immutable commit
   coordinates, local artifact bytes, SHA-256 values, and retained v1/v2 module
   declarations. It does not depend on local Git history, so it works in shallow
   CI checkouts; the generator verifies source commit bytes before writing pins.

This staged sequence is necessary because a commit cannot include its own
commit SHA in the bytes it contains. Do not replace this sequence with a
`main`, branch, or tag URL.
