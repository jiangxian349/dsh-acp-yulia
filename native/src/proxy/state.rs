//! Decode Mihomo responses without materialising thousands of unused history
//! objects in V8. Only the selected group's names, leaf metadata and the last
//! delay cross Node-API. Unexpected shapes fall back to the same buffered JSON.
use napi::bindgen_prelude::BufferSlice;
use napi_derive::napi;
use serde::de::{MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::value::RawValue;
use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::fmt;

// serde also accepts positional arrays for structs. A controller must send
// an object for these records: e.g. ["node","Http",...] must never turn a
// malformed entry into an eligible proxy.
struct Object<T>(T);

impl<T> std::ops::Deref for Object<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.0
    }
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Map<T>(std::marker::PhantomData<T>);
        impl<'de, T: Deserialize<'de>> Visitor<'de> for Map<T> {
            type Value = Object<T>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a JSON object")
            }
            fn visit_map<A: MapAccess<'de>>(self, map: A) -> Result<Self::Value, A::Error> {
                T::deserialize(serde::de::value::MapAccessDeserializer::new(map)).map(Object)
            }
        }
        d.deserialize_map(Map(std::marker::PhantomData))
    }
}

// Borrow unescaped keys and group members directly from the response.
#[derive(Deserialize, Serialize, Hash, Eq, PartialEq)]
#[serde(transparent)]
struct Name<'a>(#[serde(borrow)] Cow<'a, str>);

impl std::borrow::Borrow<str> for Name<'_> {
    fn borrow(&self) -> &str {
        &self.0
    }
}

struct History(f64);

impl<'de> Deserialize<'de> for History {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Last;
        impl<'de> Visitor<'de> for Last {
            type Value = History;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("an array of latency samples")
            }

            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<History, A::Error> {
                #[derive(Deserialize)]
                struct Sample {
                    delay: Option<f64>,
                }
                let mut last = None;
                while let Some(value) = seq.next_element::<&RawValue>()? {
                    last = Some(value);
                }
                let delay = match last {
                    None => 0.0,
                    Some(raw) => serde_json::from_str::<Option<Object<Sample>>>(raw.get())
                        .map_err(serde::de::Error::custom)?
                        .and_then(|item| item.delay)
                        .unwrap_or(0.0),
                };
                Ok(History(delay))
            }
        }
        d.deserialize_seq(Last)
    }
}

#[derive(Deserialize, Default)]
struct Entry<'a> {
    #[serde(borrow)]
    name: Option<Name<'a>>,
    #[serde(borrow)]
    r#type: Option<Name<'a>>,
    #[serde(borrow)]
    now: Option<Name<'a>>,
    // All other selectors can contain the same thousands of names. Keep them
    // as slices and only decode GLOBAL and the private provider selector.
    #[serde(borrow)]
    all: Option<&'a RawValue>,
    alive: Option<bool>,
    history: Option<History>,
}

impl Entry<'_> {
    fn selected(&self) -> Option<&str> {
        self.now
            .as_ref()
            .map(|v| v.0.as_ref())
            .filter(|s| !s.is_empty())
    }

    fn names(&self) -> Option<Vec<Name<'_>>> {
        match self.all {
            Some(raw) => serde_json::from_str(raw.get()).ok(),
            None => Some(Vec::new()),
        }
    }
}

#[derive(Deserialize)]
struct Controller<'a> {
    #[serde(borrow)]
    proxies: HashMap<Name<'a>, Option<Object<Entry<'a>>>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Provider<'a> {
    #[serde(borrow)]
    vehicle_type: Option<Name<'a>>,
    #[serde(borrow)]
    proxies: Option<Vec<Option<Object<Entry<'a>>>>>,
}

struct OrderedProviders<'a>(Vec<(String, Option<Object<Provider<'a>>>)>);

fn index_of(name: &str) -> u32 {
    if name.len() > 1 && name.starts_with('0') || name.starts_with('+') {
        return u32::MAX;
    }
    name.parse::<u32>().unwrap_or(u32::MAX)
}

// Object.entries enumerates integer keys first, then string keys in input
// order. This matters when two subscriptions expose a node with the same name.
impl<'de: 'a, 'a> Deserialize<'de> for OrderedProviders<'a> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Ordered;
        impl<'de> Visitor<'de> for Ordered {
            type Value = OrderedProviders<'de>;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("provider map")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut seen = HashSet::new();
                let mut entries = Vec::new();
                while let Some((key, value)) =
                    map.next_entry::<String, Option<Object<Provider<'de>>>>()?
                {
                    if !seen.insert(key.clone()) {
                        return Err(serde::de::Error::custom("duplicate provider"));
                    }
                    entries.push((key, value));
                }
                entries.sort_by_key(|(name, _)| index_of(name));
                Ok(OrderedProviders(entries))
            }
        }
        d.deserialize_map(Ordered)
    }
}

#[derive(Deserialize)]
struct Subscriptions<'a> {
    #[serde(borrow)]
    providers: OrderedProviders<'a>,
}

struct Node<'a> {
    name: &'a str,
    r#type: &'a str,
    provider: Option<&'a str>,
    alive: bool,
    delay: f64,
    is_special: bool,
}

#[derive(Serialize)]
#[serde(transparent)]
struct Delay(#[serde(serialize_with = "delay_number")] f64);

fn delay_number<S: serde::Serializer>(delay: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    let integer = *delay as u32;
    if !delay.is_sign_negative() && *delay == f64::from(integer) {
        serializer.serialize_u32(integer)
    } else {
        serializer.serialize_f64(*delay)
    }
}

struct Nodes<'a> {
    acp: bool,
    seen: HashSet<&'a str>,
    leaves: Vec<Node<'a>>,
    special: Vec<Node<'a>>,
}

impl<'a> Nodes<'a> {
    fn add(&mut self, name: &'a str, entry: Option<&'a Entry<'_>>, provider: Option<&'a str>) {
        let kind = entry
            .and_then(|e| e.r#type.as_ref())
            .map(|t| t.0.as_ref())
            .filter(|s| !s.is_empty())
            .unwrap_or("Unknown");
        if matches!(
            kind,
            "Compatible"
                | "Pass"
                | "PassRule"
                | "Reject"
                | "RejectDrop"
                | "Selector"
                | "URLTest"
                | "Fallback"
                | "LoadBalance"
        ) {
            return;
        }
        if !self.acp && !self.seen.insert(name) {
            return;
        }
        let is_special = kind == "Direct"
            || (!self.acp && kind == "Unknown")
            || matches!(name, "DIRECT" | "REJECT");
        let node = Node {
            name,
            r#type: kind,
            provider,
            alive: entry.and_then(|e| e.alive).unwrap_or(false),
            delay: entry.and_then(|e| e.history.as_ref()).map_or(0.0, |h| h.0),
            is_special,
        };
        if is_special {
            self.special.push(node);
        } else {
            self.leaves.push(node);
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Selection {
    preferred_node: Option<String>,
    node_priority: Vec<Option<String>>,
    disabled_nodes: HashSet<String>,
}

impl Selection {
    fn choose<'a>(&'a self, nodes: &[Node<'a>], acp: bool) -> Option<&'a str> {
        // Priority lists are generally much smaller than a subscription. Rank
        // just the list, then scan the inventory once without a second copy.
        let mut ranks = HashMap::new();
        for (index, name) in self
            .preferred_node
            .as_deref()
            .filter(|name| !acp || !name.is_empty())
            .into_iter()
            .chain(self.node_priority.iter().filter_map(Option::as_deref))
            .enumerate()
        {
            ranks.entry(name).or_insert(index);
        }
        let mut best = None;
        let mut best_rank = usize::MAX;
        for node in nodes {
            if (!acp && node.is_special) || self.disabled_nodes.contains(node.name) {
                continue;
            }
            if let Some(&rank) = ranks.get(node.name) {
                if rank < best_rank {
                    best_rank = rank;
                    best = Some(node.name);
                    if rank == 0 {
                        break;
                    }
                }
            } else if best.is_none() && !node.is_special {
                best = Some(node.name);
            }
        }
        best
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot<'a> {
    // Columnar transfer omits thousands of repeated property names. Only
    // provider-backed subscriptions need the extra provider column.
    names: Vec<&'a str>,
    types: Vec<&'a str>,
    alive: Vec<bool>,
    delays: Vec<Delay>,
    providers: Option<Vec<Option<&'a str>>>,
    leaf_count: usize,
    active_node: Option<&'a str>,
    chosen: Option<&'a str>,
}

fn snapshot(
    raw: &[u8],
    acp: bool,
    provider_group: Option<&str>,
    provider_reply: Option<&[u8]>,
    selection: Option<&str>,
) -> Option<String> {
    let Object(Controller { proxies }) = serde_json::from_slice(raw).ok()?;
    let lookup = |name: &str| proxies.get(name).and_then(Option::as_deref);
    let global = lookup("GLOBAL")?;
    global.all?; // Missing selector membership is not a valid sidecar snapshot.
    let group = provider_group.filter(|s| !acp && !s.is_empty());
    let selector = group.and_then(lookup);
    let subscriptions: Option<Object<Subscriptions<'_>>> = if selector.is_some() {
        // A provider request is issued only when the selector actually exists.
        // The caller keeps the original bytes, including for JS fallback.
        let Some(reply) = provider_reply else {
            return Some("providers".to_owned());
        };
        Some(serde_json::from_slice(reply).ok()?)
    } else {
        None
    };
    let names = global.names()?;
    let mut nodes = Nodes {
        acp,
        seen: HashSet::with_capacity(if acp { 0 } else { names.len() }),
        leaves: Vec::with_capacity(names.len()),
        special: Vec::new(),
    };
    for name in &names {
        nodes.add(&name.0, lookup(&name.0), None);
    }
    let provider_names;
    if let (Some(name), Some(selector), Some(subs)) = (group, selector, subscriptions.as_ref())
        && names.iter().any(|n| n.0 == name)
    {
        let mut members = HashMap::new();
        for (provider, item) in &subs.providers.0 {
            let Some(item) = item else {
                continue;
            };
            if item
                .vehicle_type
                .as_ref()
                .is_some_and(|t| t.0 == "Compatible")
            {
                continue;
            }
            for row in item.proxies.iter().flatten().flatten() {
                if let Some(member) = row.name.as_ref().filter(|n| !n.0.is_empty()) {
                    members
                        .entry(member.0.as_ref())
                        .or_insert((provider.as_str(), row));
                }
            }
        }
        provider_names = selector.names()?;
        for member in &provider_names {
            if let Some(&(provider, info)) = members.get(member.0.as_ref()) {
                nodes.add(&member.0, Some(info), Some(provider));
            }
        }
    }
    let leaf_count = nodes.leaves.len();
    let mut output = nodes.leaves;
    output.extend(nodes.special);
    let selected = global.selected();
    let active_node = if group.is_some() && selected == group {
        selector.and_then(Entry::selected).filter(|member| {
            output
                .iter()
                .any(|n| n.name == *member && n.provider.is_some_and(|p| !p.is_empty()))
        })
    } else {
        selected
    };
    let options: Option<Selection> = match selection {
        Some(text) => Some(serde_json::from_str(text).ok()?),
        None => None,
    };
    let chosen = options.as_ref().and_then(|s| s.choose(&output, acp));
    serde_json::to_string(&Snapshot {
        names: output.iter().map(|n| n.name).collect(),
        types: output.iter().map(|n| n.r#type).collect(),
        alive: output.iter().map(|n| n.alive).collect(),
        delays: output.iter().map(|n| Delay(n.delay)).collect(),
        providers: selector.map(|_| output.iter().map(|n| n.provider).collect()),
        leaf_count,
        active_node,
        chosen,
    })
    .ok()
}

#[napi]
pub fn proxy_snapshot(
    raw: &[u8],
    acp: bool,
    provider_group: Option<String>,
    provider_reply: Option<BufferSlice<'_>>,
    selection: Option<String>,
) -> Option<String> {
    snapshot(
        raw,
        acp,
        provider_group.as_deref(),
        provider_reply.as_deref(),
        selection.as_deref(),
    )
}

// The main client can have arbitrary selection chains and locale-dependent
// group ordering. Keep those decisions in JS and stream only the columns it
// consumes. Named group lists are borrowed, so repeated lists do not require
// thousands of intermediate String allocations.
#[derive(Serialize)]
struct Group<'a> {
    index: usize,
    name: Name<'a>,
    now: Option<Name<'a>>,
    all: &'a RawValue,
}

#[derive(Serialize, Default)]
struct Catalog<'a> {
    keys: Vec<Name<'a>>,
    types: Vec<Option<Name<'a>>>,
    alive: Vec<bool>,
    delays: Vec<Delay>,
    groups: Vec<Group<'a>>,
}

impl<'de: 'a, 'a> Deserialize<'de> for Catalog<'a> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Rows;
        impl<'de> Visitor<'de> for Rows {
            type Value = Catalog<'de>;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("Mihomo proxy map")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut out = Catalog::default();
                while let Some((key, Object(row))) =
                    map.next_entry::<Name<'de>, Object<Entry<'de>>>()?
                {
                    if let Some(all) = row.all {
                        let name = row
                            .name
                            .ok_or_else(|| serde::de::Error::missing_field("name"))?;
                        out.groups.push(Group {
                            index: out.keys.len(),
                            name,
                            now: row.now,
                            all,
                        });
                    }
                    out.keys.push(key);
                    out.types.push(row.r#type);
                    out.alive.push(row.alive.unwrap_or(false));
                    out.delays.push(Delay(row.history.map_or(0.0, |h| h.0)));
                }
                Ok(out)
            }
        }
        d.deserialize_map(Rows)
    }
}

#[derive(Deserialize)]
struct MainController<'a> {
    #[serde(borrow)]
    proxies: Catalog<'a>,
}

#[napi]
pub fn proxy_catalog(raw: &[u8]) -> Option<String> {
    let Object(MainController { proxies }) = serde_json::from_slice(raw).ok()?;
    serde_json::to_string(&proxies).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn result(source: &[u8], acp: bool, selection: Option<&str>) -> Value {
        serde_json::from_str(&snapshot(source, acp, None, None, selection).unwrap()).unwrap()
    }

    #[test]
    fn sorts_skips_wrappers_and_retains_latest_sample() {
        let source = br#"{"proxies":{"GLOBAL":{"all":["DIRECT","A","Wrap","A","Missing"],"now":"A"},"A":{"type":"Http","alive":true,"history":[{"delay":10},{"delay":47}]},"DIRECT":{"type":"Direct"},"Wrap":{"type":"Selector"}}}"#;
        let selection =
            Some(r#"{"preferredNode":"DIRECT","disabledNodes":[],"nodePriority":["A"]}"#);
        let gpt = result(source, false, selection);
        let acp = result(source, true, selection);
        assert_eq!(gpt["names"].as_array().unwrap().len(), 3);
        assert_eq!(gpt["delays"][0].as_f64(), Some(47.0));
        assert_eq!(gpt["leafCount"], 1);
        assert_eq!(gpt["chosen"], "A");
        assert_eq!(acp["names"].as_array().unwrap().len(), 4);
        assert_eq!(acp["names"][2], "Missing");
        assert_eq!(acp["leafCount"], 3);
        assert_eq!(acp["chosen"], "DIRECT");
    }

    #[test]
    fn extracts_providers_in_js_key_order() {
        let source = br#"{"proxies":{"GLOBAL":{"all":["P"],"now":"P"},"P":{"all":["A","A"],"type":"Selector","now":"A"}}}"#;
        let reply = br#"{"providers":{"x":{"proxies":[{"name":"A","type":"Http"}]},"2":{"proxies":[{"name":"A","type":"Vmess"}]},"1":{"vehicleType":"Compatible","proxies":[{"name":"A","type":"Direct"}]}}}"#;
        let first = snapshot(source, false, Some("P"), None, None);
        assert_eq!(first.as_deref(), Some("providers"));
        let second = snapshot(source, false, Some("P"), Some(reply), None).unwrap();
        let value: Value = serde_json::from_str(&second).unwrap();
        assert_eq!(value["providers"][0], json!("2"));
        assert_eq!(value["activeNode"], json!("A"));
    }

    #[test]
    fn main_controller_projects_only_metadata_and_preserves_group_order() {
        let raw = br#"{"proxies":{"z":{"type":"Http","history":[{"delay":4},{"delay":8}],"unused":"do not forward"},"a":{"name":"a","type":"Selector","all":["z"],"now":"z"}}}"#;
        let encoded = proxy_catalog(raw).unwrap();
        assert!(!encoded.contains("do not forward"));
        let table: Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(table["keys"], json!(["z", "a"]));
        assert_eq!(table["delays"], json!([8, 0]));
        assert_eq!(table["groups"][0]["all"], json!(["z"]));
        assert_eq!(table["groups"][0]["index"], 1);
    }

    #[test]
    fn malformed_or_duplicate_fields_use_host_fallback() {
        let array = br#"{"proxies":{"GLOBAL":{"all":["A"]},"A":["A","Http",null,null,true,[]]}}"#;
        assert!(proxy_snapshot(array, false, None, None, None).is_none());
        let duplicate =
            br#"{"proxies":{"GLOBAL":{"all":["A"]},"A":{"type":"Direct","type":"Http"}}}"#;
        assert!(snapshot(duplicate, false, None, None, None).is_none());
        assert!(snapshot(br#"{"proxies":{"GLOBAL":{}"#, true, None, None, None).is_none());
    }
}
