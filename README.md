# boot

A static start page for Gilder: open it and it loads the Gilder boot loader from peers by its IPNS name, then the
app named in the link.

```
https://arsenum.github.io/boot/#app=editor&edit=hello
```

Nothing here changes when Gilder does. The boot loader has a fixed IPNS name; the page:

1. registers `sw.js` (the boot loader's service worker) for this folder;
2. joins the Gilder room (Trystero over Nostr; `vendor/` has Trystero and `@noble/ed25519`), asks peers for the
   name's record and checks it: an Ed25519 signature by the name's own key, not expired, not older than one this
   browser already saw;
3. gets the boot loader and the two files it starts with from peers or this browser's cache, each checked against
   its CID, and puts them in this site's OPFS cache;
4. opens `ipfs/<boot loader CID>#…`, which the service worker serves from that cache. From there the boot loader works
   as it does on a Qynari router's gateway: apps are found by name, fetched from peers and checked by CID.

With nobody online, it starts the last version this browser checked. `#app=` takes a `k51…` name, a CID, or one of the
short names in `names.json` (names never change, so that file stays right).

| File | |
|---|---|
| `index.html` | the start page (stage 0) |
| `sw.js` | the boot loader's service worker: cross-origin isolation, app files from the cache |
| `vendor/` | Trystero and `@noble/ed25519`, the same files the boot loader uses |
| `names.json` | short names → IPNS names |
| `404.html` | sends a hard reload of `ipfs/…` back to the start page |

This folder is made by `npm run pin` in gilder-builder (its `boot/` folder) and published here with `git subtree`.
Someone has to be online with the files: a Gilder node, or browsers that loaded them before.
