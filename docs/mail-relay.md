# Mail relay

`myMailRelay` runs an outbound-only Postfix SMTP relay on the host. Local
processes, Docker containers and tailnet clients submit mail to it on port
`587`; it validates the sender domain and relays everything to the configured
Strato mailbox over authenticated, certificate-verified STARTTLS. It does not
accept inbound mail, deliver locally or store mailboxes.

It is defined in [`mail-relay.nix`](../mail-relay.nix) and enabled in
[`configuration.nix`](../configuration.nix).

## Topology

```text
host process / Docker container / tailnet client
        │  SMTP :587, no client auth/TLS (trusted network only)
        ▼
Postfix relay (host)
        │  STARTTLS + SASL PLAIN/LOGIN, sender domain checked
        ▼
smtp.strato.de:587
```

- Listeners: Postfix submission on `:587` (and Postfix's default SMTP listener
  on `:25`) on all interfaces.
- Firewall: the LAN remains blocked. Loopback, Docker bridge subnets
  (`172.16.0.0/12` via an explicit rule for `:587`) and the tailnet
  (`tailscale0`, already a trusted interface) are allowed.
- Sender policy: `MAIL FROM` must match one of `allowedSenderDomains`; all other
  senders are rejected before queueing. Recipients are unrestricted for trusted
  clients.
- Inbound/local delivery: disabled (`mydestination` is empty; no local
  recipient validation). This is not an MX and should not be published as one.

## Configuration

```nix
myMailRelay = {
  enable = true;
  username = "github@olimo.me";       # full Strato mailbox login
  allowedSenderDomains = [ "olimo.me" ];
  upstreamHost = "smtp.strato.de";    # defaults
  upstreamPort = 587;                 # STARTTLS
};
```

The checked-in `configuration.nix` contains a placeholder username
(`replace-with-strato-mailbox@olimo.me`) and `allowedSenderDomains = [
"olimo.me" ]`. Replace the username with the real Strato mailbox before
deploying. Add more domains if the mailbox is allowed to send for them.

## Password and secrets

The Strato password is kept only on the host, never in Git or the Nix store:

```text
/var/lib/mail-relay/secrets/
  upstream_password          # admin-managed, root:root 0600
  upstream_sasl_passwd       # generated, root:postfix 0640
  upstream_sasl_passwd.db    # compiled Postfix hash map, root:postfix 0640
```

During the first rebuild/start, `mail-relay-auth.service` creates an empty
`upstream_password` file (mode `0600`) and stops with a clear error if it is
empty. Write the password and restart the units:

```bash
sudo nixos-rebuild switch
# first start leaves an empty 0600 file and blocks postfix:
sudo sh -c 'printf "%s" "YOUR-STRATO-MAILBOX-PASSWORD" \
  > /var/lib/mail-relay/secrets/upstream_password'
sudo chmod 0600 /var/lib/mail-relay/secrets/upstream_password
sudo systemctl restart mail-relay-auth postfix
```

The password is read when `mail-relay-auth.service` starts. After rotating it
in the file, run the restart command again. The generated SASL map uses the
Postfix next-hop key `[smtp.strato.de]:587`, matching `relayhost` in `main.cf`.

## Client settings

Use port `587` with no client authentication and no client-side TLS:

| Client | Host | Port |
| --- | --- | --- |
| Host process | `127.0.0.1` | `587` |
| Docker container | `nixos.tail8e6471.ts.net` or `100.86.218.104` | `587` |
| Tailnet machine | `nixos.tail8e6471.ts.net` or `100.86.218.104` | `587` |

Example for an application with plain SMTP settings:

```text
SMTP_HOST=127.0.0.1
SMTP_PORT=587
SMTP_USER=
SMTP_PASSWORD=
SMTP_TLS=off
SMTP_FROM=alerts@olimo.me
```

Container traffic stays on the host bridge or leaves through the tailnet; the
LAN is not allowed to connect to the relay. The upstream leg to Strato always
uses STARTTLS with certificate verification (`smtp_tls_security_level =
secure`) and SASL (`plain`/`login`), so credentials are not sent in clear text.

## Dashboard and reports

The NixOS Control web app (`https://dashboard.intern.olimo.me/`, served by
`nixos-control-web` from `peripherals-ui/`) has a **Mail relay** tab. It reads
`GET /api/mail-relay?hours=24` from the Rust API and shows:

- current Postfix queue items (`postqueue -j`) with sender, recipients, size,
  age and delay/deferral reasons;
- relayed, deferred, bounced and rejected delivery events parsed from the
  Postfix journal for the selected window (6 hours to 7 days);
- analysis and a downloadable JSON report: success rate, status breakdown, top
  senders, top recipient domains, hourly traffic chart and insights for
  queue age, bounces, deferrals, policy rejections and upstream SASL failures;
- the Postfix service state and configured upstream `relayhost`.

The API route is authenticated by the same bearer token as the rest of the
control app. Example:

```bash
curl -fsS -H "Authorization: Bearer $(sudo nixos-control-token)" \
  'http://127.0.0.1:8787/api/mail-relay?hours=24' | jq '.summary, .queue'
```

## Operations

```bash
sudo systemctl status mail-relay-auth postfix
sudo journalctl -u mail-relay-auth -u postfix -n 100 --no-pager
ss -ltnp | grep -E ':(25|587)\b'
postconf -n relayhost mynetworks smtpd_sender_restrictions \
  smtp_sasl_auth_enable smtp_tls_security_level
sudo postqueue -p
```

Confirm the SASL map key exists without printing the password:

```bash
sudo postmap -q '[smtp.strato.de]:587' \
  hash:/var/lib/mail-relay/secrets/upstream_sasl_passwd | cut -d: -f1
```

Send a test message from an allowed sender and watch the queue/log:

```bash
printf 'Subject: mail relay test\n\nHello from the relay.\n' \
  | sendmail -f alerts@olimo.me your-address@example.org
sudo journalctl -u postfix -f
```

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `postfix.service` will not start; `mail-relay-auth` failed | Write the Strato password to `/var/lib/mail-relay/secrets/upstream_password` (non-empty, `0600`) and restart both units. |
| `SASL authentication failed` in the journal | `username` must be the full Strato mailbox address; verify the password and that the map key is `[smtp.strato.de]:587`. |
| TLS certificate or handshake failure | Outbound DNS/port `587` access must work; Postfix verifies Strato against the system CA bundle (`security.pki.caBundle`). |
| `Sender address rejected` | The envelope sender's domain must be in `allowedSenderDomains`; rebuild after editing it. |
| Works on host, not from Docker | Use `nixos.tail8e6471.ts.net:587` or `100.86.218.104:587`; the firewall only opens `:587` for `172.16.0.0/12` and the trusted tailnet interface. |
| Tailnet machine cannot connect | Check `tailscale0` is in `networking.firewall.trustedInterfaces` and that Postfix listens on the tailscale address (`ss -ltnp`). |
| LAN machine cannot connect | Expected; the relay is private to the host, Docker and tailnet. |

## Security notes

- The relay has no client authentication by design: it trusts loopback, Docker
  bridge subnets and the tailnet, and rejects any sender outside
  `allowedSenderDomains`. Any process in those networks can send as those
  domains, so keep the sender domain list narrow and do not expose `:587` to
  the LAN or the internet.
- The Strato password is not passed through Nix evaluation, systemd unit
  arguments or the Nix store; only the root-owned password file and the
  root:postfix readable Postfix map contain it.
- Back up `/var/lib/mail-relay/secrets/upstream_password` if you want to restore
  mail delivery without re-entering the Strato password. Do not commit it.
