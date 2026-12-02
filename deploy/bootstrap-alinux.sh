#!/usr/bin/env bash
set -euo pipefail
[[ "$(id -u)" == 0 ]] || exit 1
public_ip=${1:?Usage: bootstrap-alinux.sh PUBLIC_IPV4 CI_PUBLIC_KEY_FILE}
ci_public_key=${2:?Missing CI public key file}
[[ "$public_ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 64
[[ -s "$ci_public_key" ]] || exit 65
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)

dnf -y install nginx rsync tar xz curl python3.11 python3.11-pip
node_version=v24.15.0
node_name="node-$node_version-linux-x64"
if [[ ! -x "/opt/$node_name/bin/node" ]]; then
  download=$(mktemp -d /tmp/gamehall-node.XXXXXX)
  (
    cd "$download"
    curl --proto '=https' --tlsv1.2 -fsSLO "https://nodejs.org/dist/$node_version/$node_name.tar.xz"
    curl --proto '=https' --tlsv1.2 -fsSLO "https://nodejs.org/dist/$node_version/SHASUMS256.txt"
    grep "  $node_name.tar.xz$" SHASUMS256.txt | sha256sum --check --status
    tar -xJf "$node_name.tar.xz" -C /opt
  )
  rm -- "$download/$node_name.tar.xz" "$download/SHASUMS256.txt"
  rmdir -- "$download"
fi
ln -sfn "/opt/$node_name/bin/node" /usr/local/bin/node
/usr/local/bin/node --version

id gamehall >/dev/null 2>&1 || useradd --system --home-dir /var/lib/gamehall-lab --shell /sbin/nologin gamehall
id gamehall-deploy >/dev/null 2>&1 || useradd --create-home --shell /bin/bash gamehall-deploy
install -d -o gamehall-deploy -g gamehall-deploy -m 755 /srv/gamehall-lab /srv/gamehall-lab/releases /srv/gamehall-lab/incoming
install -d -o gamehall -g gamehall -m 700 /var/lib/gamehall-lab
install -d -o gamehall-deploy -g gamehall-deploy -m 700 /home/gamehall-deploy/.ssh
touch /home/gamehall-deploy/.ssh/authorized_keys
key="restrict $(cat "$ci_public_key")"
grep -qxF "$key" /home/gamehall-deploy/.ssh/authorized_keys || printf '\n%s\n' "$key" >> /home/gamehall-deploy/.ssh/authorized_keys
chown gamehall-deploy:gamehall-deploy /home/gamehall-deploy/.ssh/authorized_keys
chmod 600 /home/gamehall-deploy/.ssh/authorized_keys
if command -v restorecon >/dev/null 2>&1; then restorecon -RF /home/gamehall-deploy/.ssh; fi

printf '%s\n' 'gamehall-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl restart gamehall-lab.service' > /etc/sudoers.d/gamehall-lab
chmod 440 /etc/sudoers.d/gamehall-lab
visudo -cf /etc/sudoers.d/gamehall-lab
install -o root -g root -m 755 "$script_dir/release.sh" /usr/local/bin/gamehall-lab-deploy
install -o root -g root -m 644 "$script_dir/gamehall-lab.service" /etc/systemd/system/gamehall-lab.service
printf 'PUBLIC_ORIGIN=https://%s\n' "$public_ip" > /etc/gamehall-lab.env
chown root:gamehall /etc/gamehall-lab.env
chmod 640 /etc/gamehall-lab.env
systemctl daemon-reload
systemctl enable gamehall-lab.service

install -d -m 755 /var/www/acme/.well-known/acme-challenge
if [[ ! -e /etc/nginx/conf.d/gamehall-lab.conf ]]; then
  cat > /etc/nginx/conf.d/gamehall-lab.conf <<NGINX
server {
    listen 80;
    server_name $public_ip;
    location ^~ /.well-known/acme-challenge/ {
        root /var/www/acme;
        default_type text/plain;
        try_files \$uri =404;
    }
    location / { return 503; }
}
NGINX
fi
nginx -t
systemctl enable --now nginx
systemctl reload nginx
if [[ ! -x /opt/certbot/bin/certbot ]]; then
  python3.11 -m venv /opt/certbot
  /opt/certbot/bin/python -m pip install --index-url https://pypi.org/simple 'certbot==5.10.0'
fi
/opt/certbot/bin/certbot --version
