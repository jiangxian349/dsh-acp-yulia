//! Filter the top-level keys understood by each sidecar. This deliberately
//! mirrors the host's *line-oriented* policy, not a general-purpose YAML
//! parser. Mihomo still validates the isolated file before activation.
use napi::bindgen_prelude::{Buffer, Utf16String};
use napi_derive::napi;
use std::borrow::Cow;

fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

fn stripped(key: &str, acp: bool) -> bool {
    match key {
        "port"
        | "socks-port"
        | "redir-port"
        | "tproxy-port"
        | "mixed-port"
        | "listeners"
        | "inbounds"
        | "external-controller"
        | "external-controller-tls"
        | "external-controller-unix"
        | "external-controller-pipe"
        | "external-controller-cors"
        | "external-ui"
        | "external-ui-name"
        | "external-ui-url"
        | "secret"
        | "tun"
        | "tuic-server"
        | "ss-config"
        | "vmess-config"
        | "ebpf"
        | "iptables"
        | "sniffer"
        | "dns"
        | "mode"
        | "allow-lan"
        | "bind-address"
        | "profile"
        | "rules"
        | "rule-providers"
        | "sub-rules"
        | "geodata-mode"
        | "geo-auto-update"
        | "geo-update-interval"
        | "geox-url"
        | "geodata-loader"
        | "geosite-matcher"
        | "log-level"
        | "find-process-mode"
        | "unified-delay"
        | "ipv6"
        | "authentication"
        | "skip-auth-prefixes"
        | "lan-allowed-ips"
        | "lan-disallowed-ips" => true,
        "tunnels" | "external-doh-server" | "tls" | "interface-name" | "routing-mark" => acp,
        _ => false,
    }
}

// Preserve the two historical key grammars, including ACP's dotted and
// quoted names. Indented node, rule and anchor fields are never top-level.
fn top(line: &str, acp: bool) -> Option<(&str, &str)> {
    let first = *line.as_bytes().first()?;
    let quote = matches!(first, b'\'' | b'"');
    let (key, tail) = if acp && quote {
        let end = line[1..].find([first as char, '\r'])? + 1;
        if end == 1 || line.as_bytes()[end] != first {
            return None;
        }
        (&line[1..end], &line[end + 1..])
    } else {
        let s = &line[usize::from(quote)..];
        if acp && !matches!(first, b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'_') {
            return None;
        }
        let end = s
            .bytes()
            .take_while(|&b| {
                b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || (acp && b == b'.')
            })
            .count();
        if end == 0 {
            return None;
        }
        let tail = &s[end..];
        let tail = if acp {
            tail
        } else {
            tail.strip_prefix(['\'', '"']).unwrap_or(tail)
        };
        (&s[..end], tail)
    };
    let value = tail.trim_start_matches(space).strip_prefix(':')?;
    if acp && value.contains(['\r', '\u{2028}', '\u{2029}']) {
        return None;
    }
    Some((key, value))
}

fn lower(key: &str) -> Cow<'_, str> {
    if key.is_ascii() && !key.bytes().any(|b| b.is_ascii_uppercase()) {
        key.into()
    } else {
        key.to_lowercase().into()
    }
}

fn lines(source: &str) -> impl Iterator<Item = &str> {
    let s = source.strip_prefix('\u{feff}').unwrap_or(source);
    // Match split(/\r?\n/) precisely, including final blank lines and lone CR.
    let mut remaining = s.len();
    s.split('\n').map(move |line| {
        if remaining == line.len() {
            line
        } else {
            remaining -= line.len() + 1;
            line.strip_suffix('\r').unwrap_or(line)
        }
    })
}

fn has_nodes(source: &str) -> bool {
    let mut pending = false;
    for line in lines(source) {
        if let Some((key, value)) = top(line, true) {
            pending = false;
            if !matches!(&*lower(key), "proxies" | "proxy-providers") {
                continue;
            }
            let mut value = value;
            if let Some((idx, _)) = value
                .match_indices('#')
                .find(|(i, _)| value[..*i].ends_with(space))
            {
                value = &value[..idx];
            }
            let inline = value.trim_matches(space);
            if inline.is_empty() {
                pending = true;
            } else if !matches!(inline, "[]" | "{}" | "null" | "~") {
                return true;
            }
        } else if pending {
            let text = line.trim_start_matches(space);
            if text.is_empty() || text.starts_with('#') {
                continue;
            }
            if text.len() != line.len()
                || line.strip_prefix('-').is_some_and(|s| s.starts_with(space))
            {
                return true;
            }
            pending = false;
        }
    }
    false
}

#[napi]
pub fn proxy_yaml_has_nodes(source: &[u8]) -> Option<bool> {
    std::str::from_utf8(source).ok().map(has_nodes)
}

#[derive(Default)]
struct Plan {
    skip: bool,
    in_providers: bool,
    text: String,
    has_nodes: bool,
    providers: Vec<usize>,
    groups: Option<(usize, usize)>,
    indent: Option<String>,
}

impl Plan {
    fn new(header: String, capacity: usize) -> Self {
        let mut text = header;
        text.reserve(capacity.min(1024 * 1024));
        Self {
            text,
            ..Default::default()
        }
    }

    fn push_line(&mut self, line: &str, acp: bool) {
        let top_key = top(line, acp).map(|(key, _)| key);
        if let Some(key) = top_key {
            let normalized = lower(key);
            self.skip = stripped(&normalized, acp);
            let providers = normalized == "proxy-providers";
            self.has_nodes |= providers || normalized == "proxies";
            if providers != self.in_providers {
                self.providers.push(self.text.len());
                self.in_providers = providers;
            }
        }
        if self.skip || matches!(line.trim_matches(space), "---" | "...") {
            return;
        }
        let start = self.text.len();
        self.text.push_str(line);
        self.text.push('\n');
        // The GPT provider selector needs just the first proxy-groups line
        // and the indentation of its first item, even if it is a flow list.
        if !acp {
            if self.groups.is_none() && top_key == Some("proxy-groups") {
                self.groups = Some((start, self.text.len()));
            } else if self.groups.is_some() && self.indent.is_none() {
                let text = line.trim_start_matches(space);
                if !text.is_empty() && !text.starts_with('#') {
                    self.indent = Some(if text.starts_with('-') {
                        line[..line.len() - text.len()].to_owned()
                    } else {
                        "  ".to_owned()
                    });
                }
            }
        }
    }

    fn finish(mut self) -> Self {
        if self.in_providers {
            self.providers.push(self.text.len());
        }
        self
    }
}

fn filter(source: &str, header: String, acp: bool) -> Plan {
    let mut plan = Plan::new(header, source.len());
    for line in lines(source) {
        plan.push_line(line, acp);
    }
    plan.finish()
}

// For callers already holding a V8 string, avoid transcoding large discarded
// rule sections to UTF-8. Both front ends use the same key and section logic.
fn filter_text(input: &[u16], header: String, acp: bool) -> Option<Plan> {
    let source = input.strip_prefix(&[0xfeff]).unwrap_or(input);
    let mut plan = Plan::new(header, source.len());
    let mut decoded = String::new();
    let mut remaining = source.len();
    for line in source.split(|c| *c == 10) {
        let line = if remaining == line.len() {
            line
        } else {
            remaining -= line.len() + 1;
            line.strip_suffix(&[13]).unwrap_or(line)
        };
        if plan.skip && matches!(line.first(), Some(32 | 9)) {
            continue;
        }
        decoded.clear();
        for c in char::decode_utf16(line.iter().copied()) {
            decoded.push(c.ok()?);
        }
        plan.push_line(&decoded, acp);
    }
    Some(plan.finish())
}

#[napi(object)]
pub struct ProxyYaml {
    pub bytes: Buffer,
    pub has_nodes: bool,
    pub providers: Vec<u32>,
    pub groups: Option<Vec<u32>>,
    pub indent: Option<String>,
}

// Half-open byte ranges let Node rewrite just the small provider sections
// with its existing path resolution, copy callbacks and rollback policy.
#[napi]
pub fn prepare_proxy_yaml(source: &[u8], header: String, acp: bool) -> Option<ProxyYaml> {
    as_output(filter(std::str::from_utf8(source).ok()?, header, acp))
}

#[napi]
pub fn prepare_proxy_text(source: Utf16String, header: String, acp: bool) -> Option<ProxyYaml> {
    as_output(filter_text(&source, header, acp)?)
}

fn as_output(plan: Plan) -> Option<ProxyYaml> {
    u32::try_from(plan.text.len()).ok()?;
    Some(ProxyYaml {
        bytes: Buffer::from(plan.text.into_bytes()),
        has_nodes: plan.has_nodes,
        providers: plan.providers.into_iter().map(|n| n as u32).collect(),
        groups: plan.groups.map(|(a, b)| vec![a as u32, b as u32]),
        indent: plan.indent,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filters_nested_keys_and_preserves_crlf_and_sections() {
        let text = "\u{feff}---\r\n'PORT': 9999\r\nproxies:\r\n  - name: 🌿\r\n    port: 9\r\nproxy-providers:\r\n  a: {}\nRULES:\n- REJECT\nproxy-groups:\n  # c\n    - name: x\n";
        let plan = filter(text, "header\n".into(), false);
        let units: Vec<_> = text.encode_utf16().collect();
        let utf16 = filter_text(&units, "header\n".into(), false).unwrap();
        assert_eq!(plan.text, utf16.text);
        assert_eq!(plan.providers, utf16.providers);
        assert!(filter_text(&[0xd800], String::new(), true).is_none());
        assert!(plan.has_nodes);
        assert_eq!(
            plan.text,
            "header\nproxies:\n  - name: 🌿\n    port: 9\nproxy-providers:\n  a: {}\nproxy-groups:\n  # c\n    - name: x\n\n"
        );
        assert_eq!(
            &plan.text[plan.providers[0]..plan.providers[1]],
            "proxy-providers:\n  a: {}\n"
        );
        assert_eq!(plan.indent.as_deref(), Some("    "));
        assert_eq!(lines("\r\nx\r").collect::<Vec<_>>(), vec!["", "x\r"]);
    }

    #[test]
    fn exported_yaml_inputs_preserve_identical_bodies_and_ranges() {
        let source = "port: 8\nproxy-providers:\n  p: {type: file}\nproxy-groups:\n  - name: G\n";
        let bytes = prepare_proxy_yaml(source.as_bytes(), "h\n".into(), false).unwrap();
        let text = prepare_proxy_text(source.to_owned().into(), "h\n".into(), false).unwrap();
        assert_eq!(bytes.bytes.as_ref(), text.bytes.as_ref());
        assert_eq!(bytes.providers, text.providers);
        assert_eq!(bytes.groups, text.groups);
        assert_eq!(bytes.indent, text.indent);
        assert!(bytes.has_nodes);
        assert_eq!(proxy_yaml_has_nodes(source.as_bytes()), Some(true));
        assert_eq!(proxy_yaml_has_nodes(&[0xff]), None);
    }

    #[test]
    fn checks_non_empty_sections() {
        assert!(!has_nodes(
            "proxies: [] # none\nproxy-providers:\n# none\ntun:\n  enable: true"
        ));
        assert!(has_nodes("proxies: # comment\n# blank\n- {x: 1}"));
        assert!(has_nodes("proxy-providers:\n  foo: {}"));
        assert!(!has_nodes("hosts:\n  proxies: not-top-level\n"));
    }
}
