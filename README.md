![STINK.MIXER — pocket control surface](assets/stink-mixer.png)

# STINK.MIXER

**STINKWIND // AUDIO TOOLS** · Community preview · v0.1.0

Your desktop mixer. In your pocket.

STINK.MIXER is an independent, local-network iPhone control surface for [BananaSplit](https://github.com/LudaLunizz/BananaSplit) on Linux. Open it in Safari, pair once, and add it to your Home Screen. No App Store download, cloud service, account or JavaScript build step.

## Features

- Live application-strip and output-bus faders, mute and level meters.
- Twelve soundboard pads with names, artwork and playback status; stop all and SFX channel control.
- Spotify album art, track information and previous/play-pause/next via Linux MPRIS.
- Hold-to-reset application gains to 0 dB, without changing mutes or output gains.
- Persistent device pairing, automatic reconnection and a phosphor-green STINKY.WAY interface.

## Setup

**Requirements:** a Linux workstation running BananaSplit with its local HTTP API available, Python 3, and an iPhone on the same trusted Wi-Fi network. Spotify integration additionally needs the Spotify desktop client and `busctl`. Developed against BananaSplit 2.9.37 with the integrated soundboard; other versions and operating systems have not been independently verified.

```sh
git clone https://github.com/StinkWind/stink-mixer.git ~/Documents/STINK.MIXER
cd ~/Documents/STINK.MIXER
# Replace the example subnet with YOUR trusted LAN's actual CIDR.
STINK_MIXER_ALLOW='127.0.0.0/8,192.168.1.0/24' python3 stink-mixer.py
```

Do not overwrite an existing installation with this example. Use the pairing URL printed locally by the bridge (including its generated key). Open it in Safari on your iPhone. After pairing, use Share → Add to Home Screen. If prompted again in standalone mode, pair there once.

If the .local hostname does not resolve, use the IP fallback printed by the bridge. Keep BananaSplit running. Allow TCP 8791 only from your trusted LAN in your firewall. Never expose the bridge to the public internet.

See [INSTALL.md](INSTALL.md) for the optional systemd service and output mapping, and [SECURITY.md](SECURITY.md) for the trust model.

## Design

iPhone Safari → authenticated LAN bridge (Python standard library) → BananaSplit loopback API. The browser never receives BananaSplit's runtime token.

This is a web control surface, not a native iOS app and not a standalone audio engine. The actual audio processing and soundboard remain on the workstation.

## Current limits

- Two output buses default to V2 and B2. Edit the OUTPUTS array in web/app.js for your own bus routing; names are read from the mixer.
- Soundboard bank 0 only; the SFX fader controls strip 6. Configure soundboard routing accordingly in BananaSplit.
- Pad creation, editing, routing, effects and other advanced settings remain desktop-only.
- No global master: BananaSplit uses independent output buses.
- Custom pad images rely on the Linux BananaSplit WebKit artwork store. Missing images fall back to labels.
- HTTP on a trusted LAN; no TLS. iOS standalone behavior varies by version. This preview has not been independently security-audited.

## Credits and license

STINK.MIXER is an independent companion for BananaSplit by LudaLunizz, not an official BananaSplit release. Source distributed under GPL-3.0, matching the upstream project license. Pixelify Sans and Geist Mono are separately licensed under the SIL Open Font License; see web/fonts.

**STINKWIND // CUTLER.INK**
