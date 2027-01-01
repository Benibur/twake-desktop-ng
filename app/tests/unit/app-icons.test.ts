// Icons of the Twake application windows (src/main/app-icons.ts, window-class.ts, shared/app-ids.ts): file names,
// accepted sources, .ico layout, window ids per account, Linux desktop entry and X11 detection.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { drawableSource, iconFileBase } from '../../src/main/app-icons';
import { encodeIco, iconPng } from '../../src/main/icons';
import { appDesktopEntry, applicationsDir, isX11, WindowClasses, xidOf } from '../../src/main/window-class';
import { appWindowId, isAccountWindowId } from '../../src/shared/app-ids';

describe('app icon files', () => {
  it('are named after the slug and a hash of the source: a new icon gets new files', () => {
    const a = iconFileBase('drive', 'data:image/svg+xml;base64,AAA');
    expect(a).toMatch(/^drive-[0-9a-f]{16}$/);
    expect(iconFileBase('drive', 'data:image/svg+xml;base64,AAA')).toBe(a);
    expect(iconFileBase('drive', 'data:image/svg+xml;base64,BBB')).not.toBe(a);
    expect(iconFileBase('../x y', 's')).toMatch(/^___x_y-/);
  });
  it('accept image data URLs only (no remote address, no HTML, no huge source)', () => {
    expect(drawableSource('data:image/svg+xml;base64,PHN2Zz4=')).toBe(true);
    expect(drawableSource('data:image/png;base64,AAAA')).toBe(true);
    expect(drawableSource(undefined)).toBe(false);
    expect(drawableSource('https://alice-drive.twake.app/icon.svg')).toBe(false);
    expect(drawableSource('data:text/html,<script>')).toBe(false);
    expect(drawableSource(`data:image/png;base64,${'A'.repeat(3 << 20)}`)).toBe(false);
  });
});

describe('encodeIco', () => {
  it('writes one PNG entry per size, 256 px written as 0', () => {
    const entries = [16, 256].map(size => ({ size, png: iconPng(size) }));
    const ico = encodeIco(entries);
    expect(ico.readUInt16LE(2)).toBe(1);
    expect(ico.readUInt16LE(4)).toBe(2);
    expect(ico[6]).toBe(16);
    expect(ico[6 + 16]).toBe(0);
    const off = ico.readUInt32LE(6 + 16 + 12), len = ico.readUInt32LE(6 + 16 + 8);
    expect(ico.subarray(off, off + len).equals(entries[1].png)).toBe(true);
    expect(ico.length).toBe(6 + 32 + entries[0].png.length + entries[1].png.length);
  });
});

describe('application window ids', () => {
  it('one per application and per account; the historical slot keeps the short form', () => {
    expect(appWindowId('drive')).toBe('app.twake.desktop.ng.drive');
    expect(appWindowId('drive', 'k3x9')).toBe('app.twake.desktop.ng.k3x9.drive');
  });
  it('an account removal matches its own windows only', () => {
    expect(isAccountWindowId('app.twake.desktop.ng.drive')).toBe(true);
    expect(isAccountWindowId('app.twake.desktop.ng.k3x9.drive')).toBe(false);
    expect(isAccountWindowId('app.twake.desktop.ng.k3x9.drive', 'k3x9')).toBe(true);
    expect(isAccountWindowId('app.twake.desktop.ng.k3x9.drive', 'k3')).toBe(false);
    expect(isAccountWindowId('app.twake.desktop.ng.drive', 'k3x9')).toBe(false);
    expect(isAccountWindowId('twake-desktop-ng')).toBe(false);
  });
});

describe('Linux identity of an application window', () => {
  it('hidden desktop entry: name, icon, class, command opening the application', () => {
    const e = appDesktopEntry({ id: 'app.twake.desktop.ng.drive', name: 'Twake Drive\n— Perso', icon: '/home/u/.config/T D/icons/drive-1-256.png',
      command: ['/opt/Twake Desktop NG/twake-desktop-ng', '--app=drive'] });
    expect(e).toContain('Name=Twake Drive — Perso\n');
    expect(e).toContain('Icon=/home/u/.config/T D/icons/drive-1-256.png\n');
    expect(e).toContain('StartupWMClass=app.twake.desktop.ng.drive\n');
    expect(e).toContain('Exec="/opt/Twake Desktop NG/twake-desktop-ng" --app=drive\n');
    expect(e).toContain('NoDisplay=true\n');
  });
  it('X11 windows: XWayland (forced), X11 session; not native Wayland', () => {
    if (process.platform !== 'linux') return;
    expect(isX11(['--ozone-platform=x11'], { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
    expect(isX11([], { DISPLAY: ':0', XDG_SESSION_TYPE: 'x11' })).toBe(true);
    expect(isX11(['--ozone-platform=wayland'], { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).toBe(false);
    expect(isX11([], { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).toBe(false);
    expect(isX11([], {})).toBe(false);
  });
  it('X window id from the native handle', () => {
    const b = Buffer.alloc(8); b.writeBigUInt64LE(0xe0000an);
    expect(xidOf(b)).toBe(0xe0000a);
    const c = Buffer.alloc(4); c.writeUInt32LE(0x1400003);
    expect(xidOf(c)).toBe(0x1400003);
  });
  it('entries in $XDG_DATA_HOME/applications; account removal deletes its own entries only', () => {
    expect(applicationsDir({ XDG_DATA_HOME: '/x' }, '/h')).toBe('/x/applications');
    expect(applicationsDir({}, '/h')).toBe('/h/.local/share/applications');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tdesk-apps-'));
    const entry = (id: string) => appDesktopEntry({ id, name: id, icon: '/i.png', command: ['t'] });
    fs.writeFileSync(path.join(dir, 'app.twake.desktop.ng.drive.desktop'), entry('app.twake.desktop.ng.drive'));
    fs.writeFileSync(path.join(dir, 'app.twake.desktop.ng.k3x9.drive.desktop'), entry('app.twake.desktop.ng.k3x9.drive'));
    fs.writeFileSync(path.join(dir, 'app.twake.desktop.ng.home.desktop'), '[Desktop Entry]\nName=written by someone else\n');
    new WindowClasses({ x11: true, log: () => {}, dir }).forget(id => isAccountWindowId(id));
    expect(fs.readdirSync(dir).sort()).toEqual(['app.twake.desktop.ng.home.desktop', 'app.twake.desktop.ng.k3x9.drive.desktop']);
    fs.rmSync(dir, { recursive: true });
  });
});
