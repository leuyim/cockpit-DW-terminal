#!/usr/bin/env sh
set -eu

VERSION="${1:-1.2.1}"
VERSION="${VERSION#v}"
case "$VERSION" in
  ""|*[!0-9A-Za-z._+-]*)
    echo "Invalid version string: $VERSION" >&2
    exit 1
    ;;
esac

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
DIST_DIR="$REPO_ROOT/dist"
PKG_NAME="cockpit-DW-terminal"
DEB_PKG_NAME="cockpit-dw-terminal"
PLUGIN_DIR="dw-terminal"

rm -rf "$DIST_DIR"
mkdir -p "$DIST_DIR"

# 1. Source/prebuilt tarball (.tar.gz)
STAGE_TAR="$DIST_DIR/${PKG_NAME}-${VERSION}"
mkdir -p "$STAGE_TAR/${PLUGIN_DIR}/dist" "$STAGE_TAR/scripts"
cp "$REPO_ROOT/install.sh" "$STAGE_TAR/"
cp "$REPO_ROOT/Makefile" "$STAGE_TAR/"
cp "$REPO_ROOT/README.md" "$STAGE_TAR/"
cp "$REPO_ROOT/README.es.md" "$STAGE_TAR/"
cp "$REPO_ROOT/LICENSE" "$STAGE_TAR/"
cp "$REPO_ROOT/SECURITY.md" "$STAGE_TAR/"
cp "$REPO_ROOT/scripts/dw-terminal-resurrect.py" "$STAGE_TAR/scripts/"
cp "$REPO_ROOT/${PLUGIN_DIR}/manifest.json" "$STAGE_TAR/${PLUGIN_DIR}/"
cp "$REPO_ROOT/${PLUGIN_DIR}/index.html" "$STAGE_TAR/${PLUGIN_DIR}/"
cp "$REPO_ROOT/${PLUGIN_DIR}/index.css" "$STAGE_TAR/${PLUGIN_DIR}/"
cp "$REPO_ROOT/${PLUGIN_DIR}/dist/dw-terminal.min.js" "$STAGE_TAR/${PLUGIN_DIR}/dist/"
cp "$REPO_ROOT/${PLUGIN_DIR}/dist/xterm.css" "$STAGE_TAR/${PLUGIN_DIR}/dist/"
chmod 755 "$STAGE_TAR/install.sh" "$STAGE_TAR/scripts/dw-terminal-resurrect.py"
chmod 644 "$STAGE_TAR/${PLUGIN_DIR}/manifest.json" "$STAGE_TAR/${PLUGIN_DIR}/index.html" \
          "$STAGE_TAR/${PLUGIN_DIR}/index.css" "$STAGE_TAR/${PLUGIN_DIR}/dist/dw-terminal.min.js" \
          "$STAGE_TAR/${PLUGIN_DIR}/dist/xterm.css"

tar -C "$DIST_DIR" -czf "$DIST_DIR/${PKG_NAME}-${VERSION}.tar.gz" "${PKG_NAME}-${VERSION}"
rm -rf "$STAGE_TAR"
echo "Built: $DIST_DIR/${PKG_NAME}-${VERSION}.tar.gz"

# 2. Debian/Ubuntu package (.deb)
if command -v dpkg-deb >/dev/null 2>&1; then
  STAGE_DEB="$DIST_DIR/deb_stage"
  mkdir -p "$STAGE_DEB/DEBIAN" "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/dist" "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/bin"
  cat > "$STAGE_DEB/DEBIAN/control" <<EOF
Package: ${DEB_PKG_NAME}
Version: ${VERSION}
Section: admin
Priority: optional
Architecture: all
Depends: cockpit
Recommends: tmux, python3
Maintainer: Dim Works <https://www.dimworks.org>
Homepage: https://leuyim.github.io/cockpit-DW-terminal/
Description: Multi-tab persistent tmux/PTY WebGL terminal plugin for Linux Cockpit
 Zero-CDN, Rollup-bundled Cockpit terminal plugin with reboot-surviving tmux
 snapshots, smart mouse and copy/paste, roll-up zen toolbar, RO/USER/ADMIN
 roles, 8 themes, 6 languages, and OWASP Top 10 hardening.
EOF
  cp "$REPO_ROOT/${PLUGIN_DIR}/manifest.json" "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/"
  cp "$REPO_ROOT/${PLUGIN_DIR}/index.html" "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/"
  cp "$REPO_ROOT/${PLUGIN_DIR}/index.css" "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/"
  cp "$REPO_ROOT/${PLUGIN_DIR}/dist/dw-terminal.min.js" "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/dist/"
  cp "$REPO_ROOT/${PLUGIN_DIR}/dist/xterm.css" "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/dist/"
  cp "$REPO_ROOT/scripts/dw-terminal-resurrect.py" "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/bin/"
  chmod 755 "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/bin/dw-terminal-resurrect.py"
  chmod 644 "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/manifest.json" \
            "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/index.html" \
            "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/index.css" \
            "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/dist/dw-terminal.min.js" \
            "$STAGE_DEB/usr/share/cockpit/${PLUGIN_DIR}/dist/xterm.css"
  dpkg-deb --root-owner-group --build "$STAGE_DEB" "$DIST_DIR/${DEB_PKG_NAME}_${VERSION}_all.deb" >/dev/null
  rm -rf "$STAGE_DEB"
  echo "Built: $DIST_DIR/${DEB_PKG_NAME}_${VERSION}_all.deb"
else
  echo "Note: dpkg-deb not found; skipping .deb package."
fi

# 3. RPM package (.rpm) — AlmaLinux, Rocky, RHEL, Fedora, openSUSE
if command -v rpmbuild >/dev/null 2>&1; then
  RPM_TOP="$DIST_DIR/rpmbuild"
  mkdir -p "$RPM_TOP/BUILD" "$RPM_TOP/RPMS" "$RPM_TOP/SOURCES" "$RPM_TOP/SPECS" "$RPM_TOP/SRPMS"
  cp "$DIST_DIR/${PKG_NAME}-${VERSION}.tar.gz" "$RPM_TOP/SOURCES/"
  rpmbuild --define "_topdir $RPM_TOP" --define "pkg_version $VERSION" -bb "$REPO_ROOT/packaging/cockpit-DW-terminal.spec" >/dev/null
  find "$RPM_TOP/RPMS" -name '*.rpm' -exec cp {} "$DIST_DIR/" \;
  rm -rf "$RPM_TOP"
  echo "Built RPM in: $DIST_DIR/"
else
  echo "Note: rpmbuild not found; skipping .rpm package."
fi

# 4. SHA-256 checksums
cd "$DIST_DIR"
: > SHA256SUMS
for f in *.tar.gz *.deb *.rpm; do
  if [ -f "$f" ]; then
    sha256sum -- "$f" >> SHA256SUMS
  fi
done
echo "Built: $DIST_DIR/SHA256SUMS"
