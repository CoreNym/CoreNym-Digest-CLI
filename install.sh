#!/bin/sh
# Install a self-contained CoreNym Digest release into the current user's home.
set -eu
LC_ALL=C
export LC_ALL

fail() {
    printf 'CoreNym Digest installation failed: %s\n' "$*" >&2
    exit 1
}

[ -n "${HOME:-}" ] || fail 'HOME must be set.'
case "$HOME" in
    /*) ;;
    *) fail 'HOME must be an absolute path.' ;;
esac

for tool in uname curl tar mktemp mkdir rmdir mv ln rm cat awk grep readlink; do
    command -v "$tool" >/dev/null 2>&1 || fail "Required command is unavailable: $tool"
done
if command -v sha256sum >/dev/null 2>&1; then
    hash_tool=sha256sum
elif command -v shasum >/dev/null 2>&1; then
    hash_tool=shasum
else
    fail 'Install sha256sum or shasum to verify release downloads.'
fi

case "$(uname -s)" in
    Darwin) platform=darwin ;;
    Linux)
        platform=linux
        if command -v ldd >/dev/null 2>&1 && ldd --version 2>&1 | grep -iq musl; then
            fail 'Linux musl systems are unsupported. Use a glibc-based Linux distribution.'
        fi
        ;;
    *) fail 'Supported operating systems are macOS and Linux.' ;;
esac
case "$(uname -m)" in
    x86_64) architecture=x64 ;;
    aarch64|arm64) architecture=arm64 ;;
    *) fail 'Supported architectures are x86_64, aarch64, and arm64.' ;;
esac

release_url=${CORENYM_RELEASE_URL:-https://github.com/CoreNym/CoreNym-Digest-CLI/releases/latest/download}
# Plain HTTP is reserved for explicit loopback test servers. Reject credentials,
# fragments, queries, and whitespace so asset names can be appended unchanged.
case "$release_url" in
    *[[:space:][:cntrl:]]*|*'?'*|*'#'*|*'@'*) fail 'Invalid release URL.' ;;
esac
case "$release_url" in
    https://*)
        authority=${release_url#https://}
        authority=${authority%%/*}
        [ -n "$authority" ] || fail 'The release URL needs a host.'
        download_protocols='=https'
        ;;
    http://*)
        authority=${release_url#http://}
        authority=${authority%%/*}
        case "$authority" in
            localhost|127.0.0.1|'[::1]') ;;
            localhost:*|127.0.0.1:*|'[::1]':*)
                port=${authority##*:}
                case "$port" in ''|*[!0-9]*) fail 'Invalid loopback release URL port.' ;; esac
                ;;
            *) fail 'HTTP release URLs are allowed only for loopback test servers.' ;;
        esac
        download_protocols='=http,https'
        ;;
    *) fail 'The release URL must use HTTPS, or HTTP on loopback for testing.' ;;
esac
release_url=${release_url%/}

install_root=$HOME/.local/share/corenym-digest
bin_dir=$HOME/.local/bin
mkdir -p "$install_root" "$bin_dir"
lock_dir=$install_root/.install-lock
if ! mkdir "$lock_dir" 2>/dev/null; then
    fail "Another installation is running, or a stale lock exists at $lock_dir. Remove a stale lock only after confirming no installer is running."
fi
work_dir=
installed_dir=
committed=no
cleanup() {
    status=$?
    trap - 0 HUP INT TERM
    [ -z "$work_dir" ] || rm -rf "$work_dir"
    if [ "$committed" = no ] && [ -n "$installed_dir" ]; then
        # A signal may arrive after the atomic rename and before committed=yes.
        # Keep any directory that has already become the active installation.
        if [ "$(readlink "$install_root/current" 2>/dev/null || :)" != "$installed_dir" ]; then
            rm -rf "$installed_dir"
        fi
    fi
    rmdir "$lock_dir" 2>/dev/null || :
    exit "$status"
}
trap cleanup 0
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM
work_dir=$(mktemp -d "$install_root/.install.XXXXXXXX") || fail 'Cannot create installation staging directory.'

# Refuse to claim any command that belongs to another installation or program.
for command_name in corenym-digest comd cndigest; do
    command_path=$bin_dir/$command_name
    if [ -e "$command_path" ] || [ -L "$command_path" ]; then
        [ -L "$command_path" ] || fail "Refusing to overwrite $command_path. Move that command aside first."
        [ "$(readlink "$command_path")" = "$install_root/current/bin/$command_name" ] ||
            fail "Refusing to overwrite unrelated symlink $command_path."
    fi
done
if [ -e "$install_root/current" ] || [ -L "$install_root/current" ]; then
    [ -L "$install_root/current" ] || fail "Refusing to replace non-symlink $install_root/current."
fi

# curl retries transient transport/server failures, with bounded connect and total time.
download() {
    curl --fail --location --silent --show-error \
        --proto "$download_protocols" --proto-redir '=https' \
        --retry 2 --retry-delay 1 --connect-timeout 15 --max-time 600 \
        --output "$2" "$1"
}
download "$release_url/version.txt" "$work_dir/version.txt" || fail 'Could not download release version.txt.'
# Require exactly one semver line. Optional CRLF and a final newline are accepted.
version=$(awk '
    NR == 1 { sub(/\r$/, ""); version = $0; next }
    { extra = 1 }
    END { if (NR != 1 || extra) exit 1; print version }
' "$work_dir/version.txt") || fail 'version.txt must contain one version line.'
printf '%s\n' "$version" | grep -Eq '^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$' ||
    fail 'version.txt contains an invalid release version.'
# Semver numeric prerelease identifiers cannot have leading zeroes.
case "$version" in
    *-*)
        prerelease=${version#*-}
        printf '%s\n' "$prerelease" | awk -F. '{ for (i = 1; i <= NF; i++) if ($i ~ /^0[0-9]+$/) exit 1 }' ||
            fail 'version.txt contains an invalid prerelease version.'
        ;;
esac
archive=corenym-digest-v$version-$platform-$architecture.tar.gz
download "$release_url/$archive" "$work_dir/$archive" || fail "Could not download $archive."
download "$release_url/$archive.sha256" "$work_dir/$archive.sha256" || fail 'Could not download the release checksum.'
expected_hash=$(awk -v name="$archive" '
    NR == 1 {
        sub(/\r$/, "")
        if (NF != 2 || length($1) != 64 || $1 ~ /[^0-9a-fA-F]/ || $2 != name) exit 1
        digest = tolower($1)
        next
    }
    { extra = 1 }
    END { if (NR != 1 || extra || digest == "") exit 1; print digest }
' "$work_dir/$archive.sha256") || fail 'The checksum file must contain exactly one SHA256 digest and the archive basename.'
if [ "$hash_tool" = sha256sum ]; then
    actual_hash=$(sha256sum "$work_dir/$archive") || fail 'Could not hash the release archive.'
else
    actual_hash=$(shasum -a 256 "$work_dir/$archive") || fail 'Could not hash the release archive.'
fi
actual_hash=${actual_hash%% *}
[ "$actual_hash" = "$expected_hash" ] || fail 'Release archive SHA256 verification failed.'

# List and inspect before extraction. Release archives consist solely of regular
# files and directories. Reject links and special files to prevent link traversal.
tar -tzf "$work_dir/$archive" > "$work_dir/archive-paths" || fail 'Could not read the release archive.'
awk '
    BEGIN { count = 0 }
    {
        if ($0 !~ /^corenym-digest\// || $0 ~ /(^|\/)\.\.?($|\/)/ || $0 ~ /\\/ || $0 ~ /[[:cntrl:]]/) exit 1
        count++
    }
    END { if (!count) exit 1 }
' "$work_dir/archive-paths" || fail 'The archive contains unsafe paths or an unexpected root directory.'
tar -tvzf "$work_dir/$archive" > "$work_dir/archive-types" || fail 'Could not inspect release archive entry types.'
awk 'substr($0, 1, 1) != "-" && substr($0, 1, 1) != "d" { exit 1 }' "$work_dir/archive-types" ||
    fail 'The release archive contains links or special files.'
mkdir "$work_dir/extracted"
tar -xzf "$work_dir/$archive" -C "$work_dir/extracted" || fail 'Could not extract the release archive.'
payload=$work_dir/extracted/corenym-digest
for required_dir in runtime app app/dist app/node_modules app/knowledge-base-template bin; do
    [ -d "$payload/$required_dir" ] || fail "The release is missing $required_dir."
done
[ -f "$payload/app/package.json" ] || fail 'The release is missing app/package.json.'
[ -x "$payload/runtime/bin/node" ] || fail 'The release is missing its executable Node.js runtime.'
for command_name in corenym-digest comd cndigest; do
    [ -f "$payload/bin/$command_name" ] && [ -x "$payload/bin/$command_name" ] ||
        fail "The release is missing executable bin/$command_name."
done
"$payload/runtime/bin/node" --version >/dev/null || fail 'The bundled Node.js runtime cannot execute on this system.'
package_version=$("$payload/runtime/bin/node" -p 'require(process.argv[1]).version' "$payload/app/package.json") ||
    fail 'The bundled package metadata cannot be read.'
[ "$package_version" = "$version" ] || fail 'The bundled package version does not match version.txt.'
"$payload/bin/corenym-digest" --version >/dev/null || fail 'The bundled CLI version check failed.'

# Write the PATH environment file without interpolating HOME into shell code.
# Refuse to replace an unrelated symlink, including a dangling one.
env_file=$install_root/env
[ ! -L "$env_file" ] || fail "Refusing to replace symlink $env_file."
[ ! -e "$env_file" ] || [ -f "$env_file" ] || fail "Refusing to replace non-file $env_file."
cat > "$work_dir/env" <<'ENV'
# CoreNym Digest user commands
case ":${PATH:-}:" in
    *":$HOME/.local/bin:"*) ;;
    *) export PATH="$HOME/.local/bin${PATH:+:$PATH}" ;;
esac
ENV

# Keep HOME expansion inside the startup shell, including when ZDOTDIR points
# elsewhere. Home directory characters never become executable shell source.
hook='[ ! -f "$HOME/.local/share/corenym-digest/env" ] || . "$HOME/.local/share/corenym-digest/env" # CoreNym Digest PATH'
# Preflight all init files before updating the active installation. Appending
# through existing symlinks preserves the user's shell-file arrangement.
for init_file in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.bash_profile" "${ZDOTDIR:-$HOME}/.zshrc" "${ZDOTDIR:-$HOME}/.zprofile"; do
    if [ -L "$init_file" ] && [ ! -e "$init_file" ]; then
        fail "Shell initialization symlink has no target: $init_file"
    fi
    if [ -e "$init_file" ]; then
        [ -f "$init_file" ] && [ -w "$init_file" ] || fail "Cannot safely append to $init_file."
    else
        init_parent=${init_file%/*}
        mkdir -p "$init_parent" || fail "Cannot create shell configuration directory $init_parent."
        [ -w "$init_parent" ] || fail "Cannot create $init_file."
    fi
done

# Reinstalling the same archive reuses its current installation. Upgrades get a
# unique directory so old running processes and application data remain intact.
switch_current=yes
if [ -L "$install_root/current" ] && [ -f "$install_root/current/.archive-sha256" ]; then
    previous_hash=$(cat "$install_root/current/.archive-sha256")
    if [ "$previous_hash" = "$expected_hash" ]; then
        switch_current=no
    fi
fi
if [ "$switch_current" = yes ]; then
    installed_dir=$(mktemp -d "$install_root/v$version-$platform-$architecture.XXXXXXXX") || fail 'Cannot reserve an installation directory.'
    rmdir "$installed_dir"
    mv "$payload" "$installed_dir"
    printf '%s\n' "$expected_hash" > "$installed_dir/.archive-sha256"
fi
mv -f "$work_dir/env" "$env_file"
# Creating .bash_profile changes Bash's login-file precedence. Preserve the
# startup file Bash previously selected before adding our PATH hook.
if [ ! -e "$HOME/.bash_profile" ]; then
    (
        set -C
        cat > "$HOME/.bash_profile" <<'BASH_PROFILE'
# Preserve Bash login startup when CoreNym Digest creates this file.
if [ -f "$HOME/.bash_login" ]; then
    . "$HOME/.bash_login"
elif [ -f "$HOME/.profile" ]; then
    . "$HOME/.profile"
fi
BASH_PROFILE
    ) || fail 'Could not safely create .bash_profile.'
fi
for init_file in "$HOME/.profile" "$HOME/.bashrc" "$HOME/.bash_profile" "${ZDOTDIR:-$HOME}/.zshrc" "${ZDOTDIR:-$HOME}/.zprofile"; do
    if [ ! -f "$init_file" ] || ! grep -Fqx "$hook" "$init_file"; then
        printf '\n%s\n' "$hook" >> "$init_file"
    fi
done
# Renaming a symlink over a symlink is atomic. Platform flags prevent mv from
# following an existing symlink to a directory.
if [ "$switch_current" = yes ]; then
    ln -s "$installed_dir" "$work_dir/current"
    case "$platform" in
        darwin) mv -fh "$work_dir/current" "$install_root/current" ;;
        linux) mv -fT "$work_dir/current" "$install_root/current" ;;
    esac
fi
committed=yes
for command_name in corenym-digest comd cndigest; do
    if [ ! -L "$bin_dir/$command_name" ]; then
        ln -s "$install_root/current/bin/$command_name" "$bin_dir/$command_name"
    fi
done

printf '\nInstalled CoreNym Digest %s for %s/%s.\n' "$version" "$platform" "$architecture"
printf 'Commands: corenym-digest, comd, cndigest\n'
case ":${PATH:-}:" in
    *":$bin_dir:"*) ;;
    *)
        printf '\nThe installer cannot change the caller shell PATH. Run this in your current shell:\n'
        printf '  . "$HOME/.local/share/corenym-digest/env"\n'
        ;;
esac
printf '\nFor curl installation, source the environment in the caller shell:\n'
printf '  curl --fail --location https://github.com/CoreNym/CoreNym-Digest-CLI/releases/latest/download/install.sh | sh && . "$HOME/.local/share/corenym-digest/env"\n'
printf 'Fresh supported login and interactive shells load the command PATH automatically.\n'
