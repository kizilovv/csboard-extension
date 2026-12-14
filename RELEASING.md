# Releasing

The private source repository is where work happens; this public repository receives one
commit per Store release, so it never lags the Chrome Web Store.

Why one commit per release and not the private history: older private commits contain test
data that named real accounts. Only trees that passed the secret gate are published, and the
public history is append-only (never force-push).

1. In the source repo, on the exact commit that goes to the Store, with the public gateway
   values from README "Build" exported:

   ```bash
   npm run build:store
   npm run package:store
   ```

2. Upload `artifacts/releases/csboard-extension-<version>-store.zip` to the Chrome Web Store.

3. Publish the same commit here:

   ```bash
   npm run release:public            # dry run: secret gate (gitleaks + deny list), plan
   npm run release:public -- --push  # commit on public main, tag v<version>, GitHub release (Latest)
   ```

   `scripts/publish-public.mjs` refuses a dirty tree, a zip built from another commit, an
   existing tag, and any secret-gate hit. The push is fast-forward only.

4. After the Store has published, optionally compare: download the CRX, strip its header and
   hash the files. Only `manifest.json` (`update_url`) and `_metadata/` may differ.
