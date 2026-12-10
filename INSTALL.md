# Installation and configuration

Follow the foreground launch instructions in the README first. Ensure the phone and PC are on the same trusted LAN, and confirm the actual LAN subnet before opening a firewall port.

## Optional persistent Linux user service

The included service assumes the repository is at ~/Documents/STINK.MIXER. Adjust WorkingDirectory and ExecStart if installed elsewhere. Edit the service before installing it: add an Environment=STINK_MIXER_ALLOW=127.0.0.0/8,YOUR_LAN_CIDR line using your actual subnet. It binds all IPv4 interfaces, so restrict your firewall to the intended subnet. Do not enable it on an untrusted network.

```sh
mkdir -p ~/.config/systemd/user
cp stink-mixer.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now stink-mixer.service
./start.sh
```

The start script shows local journal output, including the pairing URL. Do not share this output. Stop with ./stop.sh; revoke all paired devices with ./revoke.sh. To rotate the pairing key, stop the service, delete .access-key and .paired-devices.json, then start the service and pair again.

## Environment variables

| Variable | Purpose |
|---|---|
| STINK_MIXER_ALLOW | Comma-separated permitted CIDRs; default loopback and 192.168.1.0/24 |
| STINK_MIXER_HOST | Bind address; foreground defaults to detected LAN IP |
| STINK_MIXER_PORT | Bridge TCP port, default 8791 |
| BANANA_PORT | Optional BananaSplit local API port override |

## Bus mapping

In web/app.js, OUTPUTS lists the two default buses, V2 and B2. Change those IDs and the corresponding status indicators in web/index.html if your setup differs. Soundboard side fader is strip 6, so route your soundboard accordingly. The web app requires no compilation.

## Checks

Run python3 -m py_compile stink-mixer.py and node --check web/app.js (Node is optional, for checking only). The included test.sh performs endpoint checks against a running bridge; run against your own local installation after pairing key generation. Inspect the script before running it against a production audio session.
