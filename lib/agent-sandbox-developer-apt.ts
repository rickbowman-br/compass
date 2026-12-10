/**
 * The DEVELOPER sandbox layer's system packages for a Debian/Ubuntu base image (the Podman/Docker sandbox provider's golden image is
 * Debian 12). The Vercel recipe in lib/agent-sandbox-developer.ts installs the same things with `dnf` on Amazon Linux; this is the
 * `apt` equivalent. No imports on purpose: the scripts are plain strings, so they can be run and tested on their own.
 */

/** PostgreSQL major version baked into the layer. Debian 12 ships 15, so 16 comes from the PostgreSQL project's own apt repository (PGDG). */
export const DEVELOPER_APT_POSTGRES_MAJOR = 16

/** Installed after the PGDG repository is configured. Part of the fingerprint (docker provider only). */
export const DEVELOPER_APT_PACKAGES: readonly string[] = [
  `postgresql-${DEVELOPER_APT_POSTGRES_MAJOR}`,
  `postgresql-client-${DEVELOPER_APT_POSTGRES_MAJOR}`,
  "g++",
  "make",
  // Needed to unpack the .tar.xz Node tarball.
  "xz-utils",
]

/** PGDG's "PostgreSQL Debian Repository" signing key (https://www.postgresql.org/media/keys/ACCC4CF8.asc). The script refuses any other key. */
export const PGDG_KEY_FINGERPRINT = "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8"

/**
 * Configures the PGDG repository (key fingerprint verified, repository pinned to this key) and installs {@link DEVELOPER_APT_PACKAGES}.
 * Run as the sandbox's unprivileged user (it uses `sudo`), like the other layer steps. Cleans the apt lists afterwards: a committed image
 * keeps every byte the build wrote.
 */
export function developerAptInstallScript(): string {
  return [
    "set -euo pipefail",
    "export DEBIAN_FRONTEND=noninteractive",
    "sudo -E apt-get update -qq",
    "sudo -E apt-get install -y -qq --no-install-recommends ca-certificates curl gnupg postgresql-common",
    // The package would otherwise create and try to start a default cluster nobody uses (and there is no systemd in a sandbox).
    'sudo mkdir -p /etc/postgresql-common && echo "create_main_cluster = false" | sudo tee /etc/postgresql-common/createcluster.conf >/dev/null',
    "KEY=$(mktemp)",
    'curl -fsSL -o "$KEY" https://www.postgresql.org/media/keys/ACCC4CF8.asc',
    `gpg --show-keys --with-colons "$KEY" | awk -F: '/^fpr/{print $10}' | grep -qx ${PGDG_KEY_FINGERPRINT} || { echo "PGDG signing key fingerprint mismatch" >&2; exit 1; }`,
    "sudo install -d /usr/share/postgresql-common/pgdg",
    'sudo install -m 0644 "$KEY" /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc',
    '. /etc/os-release',
    'echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt ${VERSION_CODENAME}-pgdg main" | sudo tee /etc/apt/sources.list.d/pgdg.list >/dev/null',
    "sudo -E apt-get update -qq",
    `sudo -E apt-get install -y -qq --no-install-recommends ${DEVELOPER_APT_PACKAGES.join(" ")}`,
    // PGDG keeps the server tools (initdb, pg_ctl, postgres, ...) in a versioned directory that is not on PATH; only the client
    // wrappers (psql, pg_dump, ...) land in /usr/bin. Link the rest into /usr/local/bin so plain `initdb`/`pg_ctl` work, as on the dnf image.
    `for f in /usr/lib/postgresql/${DEVELOPER_APT_POSTGRES_MAJOR}/bin/*; do n=$(basename "$f"); command -v "$n" >/dev/null 2>&1 || sudo ln -s "$f" "/usr/local/bin/$n"; done`,
    "sudo apt-get clean && sudo rm -rf /var/lib/apt/lists/*",
    `/usr/lib/postgresql/${DEVELOPER_APT_POSTGRES_MAJOR}/bin/postgres --version`,
    "initdb --version && pg_ctl --version",
  ].join("\n")
}
