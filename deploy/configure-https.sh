#!/usr/bin/env bash
set -euo pipefail
[[ "$(id -u)" == 0 ]] || exit 1
public_ip=${1:?Usage: configure-https.sh PUBLIC_IPV4}
[[ "$public_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 64

/opt/certbot/bin/certbot certonly --non-interactive --agree-tos \
  --register-unsafely-without-email --preferred-profile shortlived \
  --webroot --webroot-path /var/www/acme --ip-address "$public_ip" \
  --cert-name gamehall-ip --keep-until-expiring

cp -a /etc/nginx/conf.d/gamehall-lab.conf /etc/nginx/conf.d/gamehall-lab.conf.before-https
cat > /etc/nginx/conf.d/gamehall-lab.conf <<NGINX
map \$http_upgrade \$gamehall_connection_upgrade {
    default upgrade;
    '' close;
}
server {
    listen 80;
    server_name $public_ip;
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/acme;
        default_type text/plain;
        try_files \$uri =404;
    }
    location / { return 308 https://$public_ip\$request_uri; }
}
server {
    listen 443 ssl;
    server_name $public_ip;
    ssl_certificate /etc/letsencrypt/live/gamehall-ip/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/gamehall-ip/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    client_max_body_size 2m;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$gamehall_connection_upgrade;
        proxy_read_timeout 75s;
    }
}
NGINX
nginx -t
systemctl reload nginx

install -d -m 755 /etc/letsencrypt/renewal-hooks/deploy
cat > /etc/letsencrypt/renewal-hooks/deploy/reload-nginx <<'HOOK'
#!/usr/bin/env bash
set -e
/usr/sbin/nginx -t
/usr/bin/systemctl reload nginx
HOOK
chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx
cat > /etc/systemd/system/gamehall-certbot-renew.service <<'SERVICE'
[Unit]
Description=Renew GameHall public IP TLS certificate
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/opt/certbot/bin/certbot renew --quiet
SERVICE
cat > /etc/systemd/system/gamehall-certbot-renew.timer <<'TIMER'
[Unit]
Description=Check GameHall certificate renewal twice daily

[Timer]
OnCalendar=*-*-* 00,12:00:00
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
TIMER
systemctl daemon-reload
systemctl enable --now gamehall-certbot-renew.timer
systemctl list-timers gamehall-certbot-renew.timer --no-pager
