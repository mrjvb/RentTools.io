# Self-hosting RentTools with Docker Compose

One VPS, three containers:

| Service | What it does |
| --- | --- |
| `app` | The Next.js app, built from `deploy/docker/Dockerfile`. SQLite in `./data`, uploads in `./uploads`. |
| `caddy` | Reverse proxy on ports 80/443 with automatic Let's Encrypt HTTPS. |
| `cron` | Calls the calendar-sync endpoint every 5 minutes. |

All paths below are relative to `deploy/selfhost/`.

## 0. Prerequisites

- An Ubuntu or Debian VPS (x86_64 or ARM64). Plan on at least **2 GB RAM** for
  the build, or add swap (see step 1).
- A DNS **A record** (and AAAA record if you use IPv6) pointing your domain, e.g.
  `rent.example.com`, at the VPS. Make the record before step 4, or Let's Encrypt fails.
- Ports 80 and 443 open in any provider firewall.

## 1. Prepare the server (once)

```bash
# Docker Engine + Compose plugin
curl -fsSL https://get.docker.com | sudo sh

# Firewall
sudo ufw allow OpenSSH && sudo ufw allow 80/tcp && sudo ufw allow 443 && sudo ufw enable

# Optional: 2 GB swap so `next build` doesn't run out of memory on small VPSes
sudo fallocate -l 2G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile \
  && sudo swapon /swapfile && echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

## 2. Get the code

```bash
sudo git clone -b add-dutch-language https://github.com/mrjvb/RentTools.io.git /opt/renttools
cd /opt/renttools/deploy/selfhost
```

## 3. Configure

```bash
sudo cp env.example .env && sudo chmod 600 .env
# Generate the three required secrets:
for k in JWT_SECRET CRON_SECRET GUEST_DATA_ENCRYPTION_KEY; do
  sudo sed -i "s|^$k=.*|$k=$(openssl rand -hex 32)|" .env
done
sudo nano .env   # set DOMAIN, ACME_EMAIL, PUBLIC_APP_URL (+ optional keys)
```

`PUBLIC_APP_URL` must be `https://<DOMAIN>`. Back up `.env` somewhere safe.
Without `GUEST_DATA_ENCRYPTION_KEY`, encrypted guest data can't be read.

The `NEXT_PUBLIC_*` values are compiled into the frontend at build time.
After you change one, rebuild (step 6).

## 4. Build, create the database, start

```bash
C="docker compose -f compose.yml --env-file .env"

# The container runs as uid 1000 ("node"), so it must own the data dirs
sudo mkdir -p data uploads && sudo chown 1000:1000 data uploads

sudo $C build app                        # takes a few minutes
sudo $C run --rm app npm run db:push     # create/upgrade the schema
sudo $C up -d
sudo $C ps                               # app should be "healthy"
curl https://YOUR_DOMAIN/api/health      # {"status":"ok","db":"ok",...}
```

## 5. Create your admin account

```bash
sudo $C exec -e SEED_ADMIN_USERNAME=admin app npm run db:seed
```

This prints a generated password once, so save it. Log in at
`https://YOUR_DOMAIN/login`; the Dutch UI is at `https://YOUR_DOMAIN/nl`.
To choose the password yourself, add `-e SEED_ADMIN_PASSWORD='…'`.

## 6. Updating

```bash
C="docker compose -f compose.yml --env-file .env"
cd /opt/renttools
sudo ./deploy/selfhost/backup.sh                 # always back up first
sudo git pull
cd deploy/selfhost
sudo sed -i "s|^GIT_COMMIT_SHA=.*|GIT_COMMIT_SHA=$(sudo git rev-parse HEAD)|" .env
sudo $C build app
sudo $C run --rm app npm run db:push   # idempotent; applies new additive changes
sudo $C up -d
```

**Rollback:** each build is tagged `renttools-site:<GIT_COMMIT_SHA>`. Put the
previous SHA back in `.env`, run `sudo $C up -d`, and the previous image starts.
Remove old images with `docker image rm`.

## 7. Backups

`backup.sh` makes an online SQLite backup plus an uploads tarball in `./backups`
and keeps 14 days. Schedule it daily:

```bash
echo '15 3 * * * root /opt/renttools/deploy/selfhost/backup.sh >> /var/log/renttools-backup.log 2>&1' \
  | sudo tee /etc/cron.d/renttools-backup
```

Copy `./backups` off the server regularly, e.g. with rsync or restic.
A backup on the same disk won't survive losing the VPS.

**Restore:** `sudo $C stop app`, copy a `prod-*.db` over `data/prod.db`
(`chown 1000:1000`), then `sudo $C start app`.

## Troubleshooting

- **Logs:** `sudo $C logs -f app` (also `caddy` and `cron`).
- **No certificate:** the DNS record doesn't point at the server yet, or port 80
  is blocked. Check with `sudo $C logs caddy`.
- **Build killed / exit 137:** the build ran out of memory. Add swap (step 1),
  or build on another machine and copy the image:
  `docker save renttools-site:<sha> | ssh vps docker load`.
- **`SQLITE_CANTOPEN` / permission denied:** run `sudo chown -R 1000:1000 data uploads`.
- **Cloudflare in front:** set SSL mode to *Full (strict)*. Caddy still gets its own
  certificate.
