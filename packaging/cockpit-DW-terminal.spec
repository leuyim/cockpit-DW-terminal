%{!?pkg_version: %define pkg_version 1.2.0}

Name:           cockpit-DW-terminal
Version:        %{pkg_version}
Release:        1%{?dist}
Summary:        Multi-tab persistent tmux/PTY WebGL terminal plugin for Linux Cockpit
License:        MIT
URL:            https://github.com/leuyim/cockpit-DW-terminal
Source0:        cockpit-DW-terminal-%{version}.tar.gz
BuildArch:      noarch

Requires:       cockpit >= 180
Recommends:     tmux
Recommends:     python3

%description
Zero-CDN, Rollup-bundled Cockpit terminal plugin built by Dim Works with
multi-tab concurrent sessions, server-reboot tmux snapshot resurrection,
smart mouse and copy/paste (OSC 52, Copy-on-Select, Smart Ctrl+C, Right-Click
toggle), roll-up zen toolbar, RO/USER/ADMIN roles, 8 TrueColor themes,
6 languages, and OWASP Top 10 hardening.

%prep
%setup -q -n cockpit-DW-terminal-%{version}

%install
mkdir -p %{buildroot}/usr/share/cockpit/dw-terminal/dist %{buildroot}/usr/share/cockpit/dw-terminal/bin
install -m 0644 dw-terminal/manifest.json %{buildroot}/usr/share/cockpit/dw-terminal/
install -m 0644 dw-terminal/index.html %{buildroot}/usr/share/cockpit/dw-terminal/
install -m 0644 dw-terminal/index.css %{buildroot}/usr/share/cockpit/dw-terminal/
install -m 0644 dw-terminal/dist/dw-terminal.min.js %{buildroot}/usr/share/cockpit/dw-terminal/dist/
install -m 0644 dw-terminal/dist/xterm.css %{buildroot}/usr/share/cockpit/dw-terminal/dist/
install -m 0755 scripts/dw-terminal-resurrect.py %{buildroot}/usr/share/cockpit/dw-terminal/bin/

%files
%license LICENSE
%doc README.md README.es.md SECURITY.md
/usr/share/cockpit/dw-terminal/
