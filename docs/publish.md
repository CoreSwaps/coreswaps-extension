# Publishing

The packages in `extension/packages/` are the public build. A store upload is that build, or a newer one after `version` is raised in `extension/package.json`. The stores deliver the file. The repo does not.

Chrome has two official copies, and they do not share a wallet.

The Chrome Web Store item is `https://chromewebstore.google.com/detail/coreswaps-extension/lefnkaljclokfbddhdbfogkddmiopldh`. Its id is `lefnkaljclokfbddhdbfogkddmiopldh`, the `store_id` in `chrome-key.json`. Upload `packages/coreswaps-extension-chrome-store.zip`. That zip has `manifest.json` at the root and no `key` field.

The download on get.coreswaps.com is `packages/coreswaps-extension-chrome.zip`. It wraps a `coreswaps` folder and keeps the key, so its id stays `hlmgkefacphmmnhmpbhggnaedjadoelo`. That is the Load unpacked copy.

When the proxy's extension origins are named explicitly, set `MBSX_EXTENSION_ORIGINS` to both `chrome-extension://lefnkaljclokfbddhdbfogkddmiopldh` and `chrome-extension://hlmgkefacphmmnhmpbhggnaedjadoelo`. Until that variable is set, the proxy allows every `chrome-extension://` origin. Naming only the store id would cut off the downloaded copy.

Firefox takes the `.xpi`. The id is `engine@coreswaps.com`. Keep it. `moz-extension://*` stays on the proxy, because the origin differs per profile.

The same id keeps the database and the wallet secret. A new Chrome item or a new Firefox id starts empty; the keys move only by restoring a backup. A different `--site`, `--release-key`, or `EXTENSION_PROTOCOL` (`src/lib/protocol.js`, currently 2) breaks the link with installed copies. A new release key needs the extension out first, then the site built with that key.

`node scripts/install-page.mjs --out <dir> --site https://coreswaps.com` builds the download page. It sends Chrome, Brave and Edge to the Chrome Web Store, and Firefox to Firefox Add-ons (`https://addons.mozilla.org/en-US/firefox/addon/coreswaps-extension/`). Each browser still offers its file as the other copy. The Chrome file is a second wallet. The Firefox file is the same add-on as the Add-ons listing. Deploy that directory on its own, apart from the site.
