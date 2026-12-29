%{!?pkg_version: %define pkg_version 1.3.1}

Name:           cockpit-DW-terminal
Version:        %{pkg_version}
Release:        1%{?dist}
Summary:        Multi-tab persistent tmux/PTY WebGL terminal plugin for Linux Cockpit
License:        MIT
URL:            https://github.com/leuyim/cockpit-DW-terminal
Source0:        cockpit-DW-terminal-%{version}.tar.gz
BuildArch:      noarch

Requires:       cockpit >= 180
Requires:       tmux
Requires:       python3

%description
Zero-CDN, Rollup-bundled Cockpit terminal plugin developed by Dim Works with
multi-tab concurrent sessions, server-reboot tmux snapshot resurrection,
bundled systemd --user units, smart mouse and copy/paste (OSC 52, Copy-on-Select,
Smart Ctrl+C, Right-Click toggle), roll-up zen toolbar, RO/USER/ADMIN roles,
8 TrueColor themes, 6 languages, and 15-cycle OWASP Top 10 hardening.

%prep
%setup -q -n cockpit-DW-terminal-%{version}

%install
mkdir -p %{buildroot}/usr/share/cockpit/dw-terminal/dist %{buildroot}/usr/share/cockpit/dw-terminal/bin %{buildroot}/usr/lib/systemd/user
install -m 0644 dw-terminal/manifest.json %{buildroot}/usr/share/cockpit/dw-terminal/
install -m 0644 dw-terminal/index.html %{buildroot}/usr/share/cockpit/dw-terminal/
install -m 0644 dw-terminal/index.css %{buildroot}/usr/share/cockpit/dw-terminal/
install -m 0644 dw-terminal/dist/dw-terminal.min.js %{buildroot}/usr/share/cockpit/dw-terminal/dist/
install -m 0644 dw-terminal/dist/xterm.css %{buildroot}/usr/share/cockpit/dw-terminal/dist/
install -m 0755 scripts/dw-terminal-resurrect.py %{buildroot}/usr/share/cockpit/dw-terminal/bin/
cat > %{buildroot}/usr/lib/systemd/user/dw-terminal-resurrect.service <<'EOF'
[Unit]
Description=Restore cockpit-DW-terminal tmux sessions after server reboot
After=network.target

[Service]
Type=oneshot
UMask=0077
ExecStart=/usr/bin/env python3 /usr/share/cockpit/dw-terminal/bin/dw-terminal-resurrect.py --restore
RemainAfterExit=yes

[Install]
WantedBy=default.target
EOF
cat > %{buildroot}/usr/lib/systemd/user/dw-terminal-snapshot.service <<'EOF'
[Unit]
Description=Save cockpit-DW-terminal tmux snapshot for server-reboot recovery

[Service]
Type=oneshot
UMask=0077
NoNewPrivileges=yes
ExecStart=/usr/bin/env python3 /usr/share/cockpit/dw-terminal/bin/dw-terminal-resurrect.py --save
EOF
cat > %{buildroot}/usr/lib/systemd/user/dw-terminal-snapshot.timer <<'EOF'
[Unit]
Description=Periodically snapshot cockpit-DW-terminal tmux sessions

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
Persistent=true

[Install]
WantedBy=timers.target
EOF
chmod 0644 %{buildroot}/usr/lib/systemd/user/dw-terminal-*.service %{buildroot}/usr/lib/systemd/user/dw-terminal-*.timer

%files
%license LICENSE
%doc README.md README.es.md SECURITY.md
/usr/share/cockpit/dw-terminal/
/usr/lib/systemd/user/dw-terminal-resurrect.service
/usr/lib/systemd/user/dw-terminal-snapshot.service
/usr/lib/systemd/user/dw-terminal-snapshot.timer
