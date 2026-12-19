# CoreSwaps extension

The CoreSwaps extension runs the atomic-swap engine in the browser and keeps the keys out of the website. It works with [https://coreswaps.com](https://coreswaps.com). There is no account.

A swap is between you and another trader. Bitcoin, Monero, and Litecoin stay on their own blockchains. Before any coins are sent, the extension asks in its own window. The swap keeps running after you close the site tab. If a swap cannot finish, the coins you locked go back to a refund address you chose.

This repository is version **0.2.24**.

## Install

- Chrome, Brave, and Edge: [Chrome Web Store](https://chromewebstore.google.com/detail/coreswaps-extension/lefnkaljclokfbddhdbfogkddmiopldh)
- Firefox: [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/coreswaps-extension/)
- Direct downloads: [https://get.coreswaps.com](https://get.coreswaps.com)

The Chrome Web Store item and the direct Chrome download are two different extension ids. They do not share a wallet.

| Copy | Id |
| --- | --- |
| Chrome Web Store | `lefnkaljclokfbddhdbfogkddmiopldh` |
| Direct Chrome download, and Load unpacked | `hlmgkefacphmmnhmpbhggnaedjadoelo` |
| Firefox | `engine@coreswaps.com` |

A new id starts with an empty wallet. The keys move only by restoring a backup.

## What a swap sends

A swap sends the coins, amounts, and addresses it needs to the CoreSwaps relay and to public blockchain servers. The extension does not collect an account, a name, or analytics. The privacy policy is at [https://coreswaps.com/privacy](https://coreswaps.com/privacy).

## Source

This repository is the extension wrapper. It is MIT, copyright 2026 CoreSwaps S.A. See `LICENSE`.

The swap engine it runs is the BasicSwap engine, MIT, copyright 2025-2026 The Basicswap developers. That engine is not rebuilt from this repository.

The extension pages also bundle [qrcode](https://github.com/soldair/node-qrcode) 1.5.4, which is MIT.

## Support

[https://coreswaps.com/support](https://coreswaps.com/support)
