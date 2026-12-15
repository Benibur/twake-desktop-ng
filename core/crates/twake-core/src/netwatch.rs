//! Fast offline detection (architecture § 5.4).
//!
//! The first read of a non-downloaded file right after a network cut used to wait for the
//! TCP timeout (8 s) before failing. Here the OS tells us:
//!
//! - **rtnetlink** (always, works in containers, no privilege): a `NETLINK_ROUTE` socket
//!   subscribed to link, address and route events. On every event the default routes are
//!   re-read (`/proc/net/route`, `/proc/net/ipv6_route`): no usable default route ⇒ **offline
//!   at once** (reads fail immediately with EIO). Any change ⇒ the sync engine probes the
//!   server (a pooled connection may be dead, a new network may be up).
//! - **NetworkManager** over D-Bus when present (desktops): `StateChanged` signals of
//!   `org.freedesktop.NetworkManager` (through `gdbus monitor --system`, no extra library).
//!   A state below `CONNECTED_SITE` (60) ⇒ offline; `CONNECTED_GLOBAL` (70) ⇒ probe.
//!
//! A route alone does not prove the server is reachable (captive Wi-Fi, server down): the
//! engine's probe (a pull) stays the judge, and its failures set the short-lived hint.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
#[cfg(target_os = "linux")]
use std::time::Duration;
use std::time::UNIX_EPOCH;

/// Shared network state between the FUSE threads, the sync engine and the watchers.
///
/// - `hint`: Unix time of the last network failure seen by a request (0 = none), held
///   [`NetState::HOLD_SECS`]: reads fail at once instead of waiting for timeouts again.
/// - `os_down`: the OS says there is no network (no default route / NetworkManager
///   disconnected): offline until it says otherwise.
#[derive(Clone, Default)]
pub struct NetState {
    hint: Arc<AtomicU64>,
    os_down: Arc<AtomicBool>,
    /// The connection is metered (NetworkManager `Metered` = yes / guess-yes): uploads go
    /// on, background prefetch (pinned contents) waits (architecture § 5.4).
    metered: Arc<AtomicBool>,
}

impl NetState {
    pub const HOLD_SECS: u64 = 10;
    fn now() -> u64 {
        std::time::SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }
    /// A request failed with a network error.
    pub fn set_offline(&self) {
        self.hint.store(Self::now(), Ordering::Relaxed);
    }
    /// The server answered.
    pub fn set_online(&self) {
        self.hint.store(0, Ordering::Relaxed);
    }
    /// The OS reported the network down (true) or back (false).
    pub fn set_os_down(&self, down: bool) {
        self.os_down.store(down, Ordering::Relaxed);
        if !down {
            self.hint.store(0, Ordering::Relaxed);
        }
    }
    pub fn os_down(&self) -> bool {
        self.os_down.load(Ordering::Relaxed)
    }
    pub fn set_metered(&self, metered: bool) {
        self.metered.store(metered, Ordering::Relaxed);
    }
    pub fn metered(&self) -> bool {
        self.metered.load(Ordering::Relaxed)
    }
    /// True when a request should not even be tried.
    pub fn recently_offline(&self) -> bool {
        if self.os_down() {
            return true;
        }
        let t = self.hint.load(Ordering::Relaxed);
        t != 0 && Self::now().saturating_sub(t) < Self::HOLD_SECS
    }
}

/// What a watcher reports.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetEvent {
    /// No usable network according to the OS.
    Down,
    /// Network (re)appeared or changed: probe the server.
    Up,
}

/// True when a usable default route exists (IPv4 or IPv6, interface up, not a reject route).
#[cfg(target_os = "linux")]
pub fn has_default_route() -> bool {
    default_route_v4(&std::fs::read_to_string("/proc/net/route").unwrap_or_default())
        || default_route_v6(&std::fs::read_to_string("/proc/net/ipv6_route").unwrap_or_default())
}

#[cfg(target_os = "linux")]
const RTF_UP: u32 = 0x1;
#[cfg(target_os = "linux")]
const RTF_REJECT: u32 = 0x200;

#[cfg(target_os = "linux")]
fn iface_up(name: &str) -> bool {
    match std::fs::read_to_string(format!("/sys/class/net/{name}/operstate")) {
        Ok(s) => s.trim() != "down",
        Err(_) => true, // no sysfs: trust the route
    }
}

/// `/proc/net/route`: "Iface Destination Gateway Flags …", hex fields.
#[cfg(target_os = "linux")]
fn default_route_v4(table: &str) -> bool {
    table.lines().skip(1).any(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        f.len() >= 4
            && f[1] == "00000000"
            && u32::from_str_radix(f[3], 16)
                .is_ok_and(|fl| fl & RTF_UP != 0 && fl & RTF_REJECT == 0)
            && f[0] != "lo"
            && iface_up(f[0])
    })
}

/// `/proc/net/ipv6_route`: "dest plen src splen nexthop metric refcnt use flags iface".
#[cfg(target_os = "linux")]
fn default_route_v6(table: &str) -> bool {
    table.lines().any(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        f.len() >= 10
            && f[0].chars().all(|c| c == '0')
            && f[1] == "00"
            && u32::from_str_radix(f[8], 16)
                .is_ok_and(|fl| fl & RTF_UP != 0 && fl & RTF_REJECT == 0)
            && f[9] != "lo"
            && iface_up(f[9])
    })
}

/// Starts the watchers (rtnetlink thread, NetworkManager thread when available). The
/// initial state is applied at once. `notify` is called on every change.
#[cfg(target_os = "linux")]
pub fn spawn(net: NetState, notify: impl Fn(NetEvent) + Send + Sync + 'static) {
    let notify = Arc::new(notify);
    let up = has_default_route();
    net.set_os_down(!up);
    if !up {
        tracing::warn!("netwatch: no default route at start: offline");
    }
    {
        let (net, notify) = (net.clone(), notify.clone());
        std::thread::Builder::new()
            .name("netwatch-rtnl".into())
            .spawn(move || {
                if let Err(e) = rtnetlink_loop(&net, &*notify) {
                    tracing::warn!("netwatch: rtnetlink unavailable ({e}); polling only");
                }
            })
            .ok();
    }
    std::thread::Builder::new()
        .name("netwatch-nm".into())
        .spawn(move || nm_loop(&net, &*notify))
        .ok();
}

/// Applies the route state after an OS event; returns the event to report.
#[cfg(target_os = "linux")]
fn reevaluate(net: &NetState, source: &str) -> NetEvent {
    let up = has_default_route();
    let was_down = net.os_down();
    net.set_os_down(!up);
    match (was_down, up) {
        (false, false) => {
            tracing::warn!(source, "netwatch: network down (no default route): offline")
        }
        (true, true) => tracing::info!(source, "netwatch: network back"),
        _ => tracing::debug!(source, up, "netwatch: network changed"),
    }
    if up { NetEvent::Up } else { NetEvent::Down }
}

#[cfg(target_os = "linux")]
fn rtnetlink_loop(net: &NetState, notify: &dyn Fn(NetEvent)) -> std::io::Result<()> {
    // Multicast groups (linux/rtnetlink.h).
    const RTMGRP_LINK: u32 = 0x1;
    const RTMGRP_IPV4_IFADDR: u32 = 0x10;
    const RTMGRP_IPV4_ROUTE: u32 = 0x40;
    const RTMGRP_IPV6_IFADDR: u32 = 0x100;
    const RTMGRP_IPV6_ROUTE: u32 = 0x400;
    // SAFETY: plain socket syscalls on a descriptor we own; sockaddr_nl is zero-initialized.
    let fd = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_RAW | libc::SOCK_CLOEXEC,
            libc::NETLINK_ROUTE,
        )
    };
    if fd < 0 {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: see above.
    unsafe {
        let mut addr: libc::sockaddr_nl = std::mem::zeroed();
        addr.nl_family = libc::AF_NETLINK as libc::sa_family_t;
        addr.nl_groups = RTMGRP_LINK
            | RTMGRP_IPV4_IFADDR
            | RTMGRP_IPV4_ROUTE
            | RTMGRP_IPV6_IFADDR
            | RTMGRP_IPV6_ROUTE;
        if libc::bind(
            fd,
            &addr as *const libc::sockaddr_nl as *const libc::sockaddr,
            std::mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t,
        ) < 0
        {
            let e = std::io::Error::last_os_error();
            libc::close(fd);
            return Err(e);
        }
    }
    tracing::info!("netwatch: watching rtnetlink (link, address, route events)");
    let mut buf = vec![0u8; 16384];
    loop {
        // SAFETY: buf is a valid writable buffer of buf.len() bytes.
        let n = unsafe { libc::recv(fd, buf.as_mut_ptr().cast(), buf.len(), 0) };
        if n < 0 {
            let e = std::io::Error::last_os_error();
            if e.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            if e.raw_os_error() == Some(libc::ENOBUFS) {
                // Overrun: we lost events, the state is re-read anyway.
            } else {
                return Err(e);
            }
        }
        // A link going down emits a burst (link, addresses, routes): drain it briefly.
        std::thread::sleep(Duration::from_millis(20));
        loop {
            // SAFETY: as above, non-blocking drain.
            let m =
                unsafe { libc::recv(fd, buf.as_mut_ptr().cast(), buf.len(), libc::MSG_DONTWAIT) };
            if m <= 0 {
                break;
            }
        }
        notify(reevaluate(net, "rtnetlink"));
    }
}

/// NetworkManager states (NMState).
#[cfg(target_os = "linux")]
const NM_STATE_CONNECTED_SITE: u32 = 60;

/// Parses "(<uint32 70>,)" (gdbus call) or "...StateChanged (uint32 20,)" (gdbus monitor).
#[cfg(target_os = "linux")]
fn parse_nm_state(line: &str) -> Option<u32> {
    let i = line.find("uint32 ")? + "uint32 ".len();
    line[i..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .ok()
}

/// NMMetered: 1 = yes, 3 = guess-yes (0 unknown, 2 no, 4 guess-no).
#[cfg(target_os = "linux")]
fn nm_metered(v: u32) -> bool {
    v == 1 || v == 3
}

/// `Metered` value in a `PropertiesChanged` line of `gdbus monitor`
/// (`... {'Metered': <uint32 1>, ...} ...`).
#[cfg(target_os = "linux")]
fn parse_nm_metered_change(line: &str) -> Option<u32> {
    let i = line.find("'Metered': <uint32 ")? + "'Metered': <uint32 ".len();
    line[i..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect::<String>()
        .parse()
        .ok()
}

#[cfg(target_os = "linux")]
fn nm_get(prop: &str) -> Option<u32> {
    use std::process::{Command, Stdio};
    Command::new("gdbus")
        .args([
            "call",
            "--system",
            "--dest",
            "org.freedesktop.NetworkManager",
            "--object-path",
            "/org/freedesktop/NetworkManager",
            "--method",
            "org.freedesktop.DBus.Properties.Get",
            "org.freedesktop.NetworkManager",
            prop,
        ])
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| parse_nm_state(&String::from_utf8_lossy(&o.stdout)))
}

#[cfg(target_os = "linux")]
fn nm_loop(net: &NetState, notify: &dyn Fn(NetEvent)) {
    use std::io::BufRead;
    use std::process::{Command, Stdio};
    // Present? (no NetworkManager, no system bus or no gdbus: silently skipped)
    let state = Command::new("gdbus")
        .args([
            "call",
            "--system",
            "--dest",
            "org.freedesktop.NetworkManager",
            "--object-path",
            "/org/freedesktop/NetworkManager",
            "--method",
            "org.freedesktop.DBus.Properties.Get",
            "org.freedesktop.NetworkManager",
            "State",
        ])
        .stderr(Stdio::null())
        .output();
    let Some(initial) = state
        .ok()
        .filter(|o| o.status.success())
        .and_then(|o| parse_nm_state(&String::from_utf8_lossy(&o.stdout)))
    else {
        tracing::debug!("netwatch: NetworkManager not available on the system bus");
        return;
    };
    let metered = nm_get("Metered").is_some_and(nm_metered);
    net.set_metered(metered);
    tracing::info!(
        state = initial,
        metered,
        "netwatch: watching NetworkManager (D-Bus)"
    );
    let apply = |s: u32| {
        if s < NM_STATE_CONNECTED_SITE {
            if !net.os_down() {
                tracing::warn!(state = s, "netwatch: NetworkManager disconnected: offline");
            }
            net.set_os_down(true);
            notify(NetEvent::Down);
        } else {
            // Connected: the route table decides (NetworkManager may lag behind).
            notify(reevaluate(net, "networkmanager"));
        }
    };
    if initial < NM_STATE_CONNECTED_SITE {
        apply(initial);
    }
    loop {
        let child = Command::new("gdbus")
            .args([
                "monitor",
                "--system",
                "--dest",
                "org.freedesktop.NetworkManager",
                "--object-path",
                "/org/freedesktop/NetworkManager",
            ])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn();
        let Ok(mut child) = child else { return };
        if let Some(out) = child.stdout.take() {
            for line in std::io::BufReader::new(out).lines().map_while(|l| l.ok()) {
                if line.contains("org.freedesktop.NetworkManager.StateChanged")
                    && let Some(s) = parse_nm_state(&line)
                {
                    apply(s);
                } else if line.contains("PropertiesChanged")
                    && let Some(m) = parse_nm_metered_change(&line)
                {
                    let m = nm_metered(m);
                    if m != net.metered() {
                        tracing::info!(metered = m, "netwatch: metered connection changed");
                        net.set_metered(m);
                        notify(NetEvent::Up); // the engine re-evaluates (prefetch)
                    }
                }
            }
        }
        let _ = child.wait();
        std::thread::sleep(Duration::from_secs(5)); // bus restarted: reconnect
    }
}

/// Non-Linux builds (the Windows adapter has its own network handling): no OS watcher; the
/// engine still detects offline from request failures.
#[cfg(not(target_os = "linux"))]
pub fn has_default_route() -> bool {
    true
}

#[cfg(not(target_os = "linux"))]
pub fn spawn(net: NetState, notify: impl Fn(NetEvent) + Send + Sync + 'static) {
    let _ = (net, notify);
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn route_tables() {
        let v4 = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\n\
                  eth0\t00000000\t010011AC\t0003\t0\t0\t0\t00000000\n\
                  eth0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\n";
        // "eth0" may not exist in the test environment: iface_up() then trusts the route.
        assert!(default_route_v4(v4) || !std::path::Path::new("/sys/class/net/eth0").exists());
        let only_lan = "Iface\tDestination\tGateway\tFlags\n eth0\t000011AC\t00000000\t0001\n";
        assert!(!default_route_v4(only_lan));
        let v6_reject = "00000000000000000000000000000000 00 00000000000000000000000000000000 00 \
                         00000000000000000000000000000000 ffffffff 00000001 00000000 00200200 lo\n";
        assert!(!default_route_v6(v6_reject));
    }

    #[test]
    fn nm_states() {
        assert_eq!(parse_nm_state("(<uint32 70>,)"), Some(70));
        assert_eq!(
            parse_nm_state(
                "/org/freedesktop/NetworkManager: org.freedesktop.NetworkManager.StateChanged (uint32 20,)"
            ),
            Some(20)
        );
        assert_eq!(parse_nm_state("nothing"), None);
        let l = "/org/freedesktop/NetworkManager: org.freedesktop.DBus.Properties.PropertiesChanged                  ('org.freedesktop.NetworkManager', {'Metered': <uint32 1>, 'State': <uint32 70>}, @as [])";
        assert_eq!(parse_nm_metered_change(l), Some(1));
        assert!(nm_metered(1) && nm_metered(3) && !nm_metered(4) && !nm_metered(0));
    }

    #[test]
    fn os_down_overrides_hint() {
        let n = NetState::default();
        assert!(!n.recently_offline());
        n.set_os_down(true);
        assert!(n.recently_offline());
        n.set_offline();
        n.set_os_down(false);
        assert!(!n.recently_offline(), "network back clears the hint too");
    }
}
