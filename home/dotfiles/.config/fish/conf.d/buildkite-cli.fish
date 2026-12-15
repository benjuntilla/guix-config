# The Buildkite CLI (bk) has no keyring on FreeBSD, and /dev/shm there is not a
# tmpfs, so keep its login in the Linuxulator's tmpfs. The login is lost at
# reboot; `bk auth login --device --credential-store shm` recreates it.
# Elsewhere /compat/linux/dev/shm does not exist and nothing is set.
if test -d /compat/linux/dev/shm
    and /sbin/mount -p | string match -qr '^tmpfs\s+/compat/linux/dev/shm\s'
    set -gx BUILDKITE_CREDENTIAL_STORE shm
    set -gx BUILDKITE_CREDENTIAL_STORE_PATH /compat/linux/dev/shm/buildkite-cli-(id -u)/credentials.json
end
