# Security and trust model

Designed for a trusted private LAN only, not the internet. HTTP does not encrypt credentials or audio control traffic. Do not port-forward, expose through a public reverse proxy, or use on public Wi-Fi.

The bridge uses a generated pairing key, rate limiting, a peer CIDR allowlist, hashed per-device tokens, same-origin checks for state-changing requests, and allowlisted mixer operations. BananaSplit's token is read locally for soundboard requests, not returned to browsers. These measures do not replace TLS or a properly configured firewall.

Keep .access-key, .paired-devices.json, runtime tokens and service logs private. A compromised LAN or host may undermine these protections. Revoke devices if a phone is lost; rotate the key if disclosed.

Report suspected vulnerabilities privately to the repository owner. Do not include real pairing keys, cookies or logs containing credentials.
