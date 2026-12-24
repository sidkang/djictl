use crate::Result;
use djictl_core::Status;
use djictl_core::settings::Change;
use std::{
    env, fs,
    io::{ErrorKind, Write},
    path::PathBuf,
};
use toml_edit::{DocumentMut, Item, Table, value};

fn load() -> Result<(PathBuf, DocumentMut)> {
    let base = env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| env::home_dir().map(|p| p.join(".config")))
        .ok_or("no configuration directory")?;
    let path = base.join("djictl/profiles.toml");
    let doc = match fs::read_to_string(&path) {
        Ok(s) => s.parse()?,
        Err(e) if e.kind() == ErrorKind::NotFound => DocumentMut::new(),
        Err(e) => return Err(e.into()),
    };
    Ok((path, doc))
}

pub fn list() -> Result<()> {
    let (_, doc) = load()?;
    for (name, item) in doc.iter() {
        if item.is_table_like() && validate_name(name).is_ok() {
            println!("{name}");
        }
    }
    Ok(())
}

fn validate_name(name: &str) -> Result<()> {
    if name == "--dry-run"
        || name.is_empty()
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err("invalid profile name".into());
    }
    Ok(())
}

pub fn changes(name: &str) -> Result<Vec<Change>> {
    validate_name(name)?;
    let (path, doc) = load()?;
    parse_changes(&doc, name).map_err(|err| format!("{}: {err}", path.display()).into())
}

fn parse_changes(doc: &DocumentMut, name: &str) -> Result<Vec<Change>> {
    let profile = doc
        .get(name)
        .ok_or_else(|| format!("profile {name:?} not found"))?
        .as_table_like()
        .ok_or_else(|| format!("profile {name:?} must be a table"))?;
    let mut changes = Vec::new();
    for (scope, item) in profile.iter() {
        if !matches!(scope, "rx" | "tx") {
            return Err(format!("profile {name:?}: unknown section {scope:?}").into());
        }
        let section = item
            .as_table_like()
            .ok_or_else(|| format!("profile {name:?}: {scope} must be a table"))?;
        for (field, item) in section.iter() {
            let key = format!("{scope}.{field}");
            let (value, expected) = match (scope, field) {
                ("rx", "gain" | "monitoring-gain") => {
                    (item.as_integer().map(|n| n.to_string()), "an integer")
                }
                ("rx", "channel") => (item.as_str().map(str::to_owned), "a string"),
                ("rx", "auto-off" | "safety-track" | "clipping-control")
                | ("tx", "low-cut" | "led" | "auto-off") => {
                    (item.as_bool().map(|b| b.to_string()), "a boolean")
                }
                _ => return Err(format!("profile {name:?}: unknown setting {key}").into()),
            };
            let value =
                value.ok_or_else(|| format!("profile {name:?}: {key} must be {expected}"))?;
            let change = Change::parse(&key, &value)
                .map_err(|err| format!("profile {name:?}: {key}: {err}"))?;
            changes.push(change);
        }
    }
    if changes.is_empty() {
        return Err(format!("profile {name:?} has no settings").into());
    }
    Ok(changes)
}

fn insert(doc: &mut DocumentMut, name: &str, s: &Status) -> Result<()> {
    validate_name(name)?;
    if doc.contains_key(name) {
        return Err("profile already exists; choose a new name".into());
    }
    let mut rx = Table::new();
    rx["gain"] = value(i64::from(s.gain_db));
    rx["channel"] = value(match s.receiver.channel_mode {
        0 => "mono",
        2 => "stereo",
        _ => return Err("unknown channel mode".into()),
    });
    if let Some(db) = s.receiver.monitoring_gain_db {
        rx["monitoring-gain"] = value(i64::from(db));
    }
    for (key, v) in [
        ("auto-off", Some(s.receiver.auto_off)),
        ("safety-track", s.receiver.safety_track),
        ("clipping-control", s.receiver.clipping_control),
    ] {
        if let Some(v) = v {
            rx[key] = value(v);
        }
    }
    let mut profile = Table::new();
    profile.set_implicit(true);
    profile["rx"] = Item::Table(rx);
    let mut tx = Table::new();
    if let Some(first) = s.transmitters.first() {
        for (key, v) in [
            ("low-cut", first.low_cut),
            ("led", first.led_on),
            ("auto-off", first.auto_off),
        ] {
            if let Some(v) = v {
                tx[key] = value(v);
            }
        }
        if s.transmitters.iter().any(|t| {
            (t.low_cut, t.led_on, t.auto_off) != (first.low_cut, first.led_on, first.auto_off)
        }) {
            return Err("transmitters disagree on shared settings".into());
        }
    }
    if !tx.is_empty() {
        profile["tx"] = Item::Table(tx);
    }
    doc[name] = Item::Table(profile);
    Ok(())
}

pub fn save(name: &str, status: &Status) -> Result<()> {
    let (path, mut doc) = load()?;
    insert(&mut doc, name, status)?;
    fs::create_dir_all(path.parent().unwrap())?;
    let tmp = path.with_extension(format!("toml.{}.tmp", std::process::id()));
    let mut file = fs::File::create_new(&tmp)?;
    let result = (|| -> std::io::Result<()> {
        file.write_all(doc.to_string().as_bytes())?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, &path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result?;
    println!("Saved {name} to {}", path.display());
    Ok(())
}

#[test]
fn one_document_preserves_existing_profiles() {
    let mut doc: DocumentMut = "# custom\n[meeting.rx]\ngain = 6\n".parse().unwrap();
    let s = Status::default();
    insert(&mut doc, "asr", &s).unwrap();
    assert!(insert(&mut doc, "meeting", &s).is_err());
    let text = doc.to_string();
    assert!(text.starts_with("# custom"));
    let saved: DocumentMut = text.parse().unwrap();
    assert_eq!(saved["meeting"]["rx"]["gain"].as_integer(), Some(6));
    assert_eq!(saved["asr"]["rx"]["channel"].as_str(), Some("mono"));
    assert!(!text.contains("firmware"));
    let changes = parse_changes(&saved, "asr").unwrap();
    let pairs: Vec<_> = changes.iter().map(|c| (c.key(), c.value())).collect();
    assert_eq!(
        pairs,
        [
            ("rx.gain", "0".into()),
            ("rx.channel", "mono".into()),
            ("rx.auto-off", "off".into()),
        ]
    );
}

#[test]
fn accepts_boolean_transmitter_settings_and_ignores_other_profiles() {
    let doc: DocumentMut = "[other.bad]\nunknown = 2\n[meeting.tx]\nlow-cut = true\nled = false"
        .parse()
        .unwrap();
    let changes = parse_changes(&doc, "meeting").unwrap();
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0].key(), "tx.low-cut");
    assert_eq!(changes[0].value(), "on");
    assert_eq!(changes[1].key(), "tx.led");
    assert_eq!(changes[1].value(), "off");
}

#[test]
fn rejects_invalid_profiles_with_context() {
    for (input, error) in [
        ("other = 0", "not found"),
        ("meeting = false", "must be a table"),
        ("[meeting.rx]", "has no settings"),
        ("[meeting]\nrx = 0", "rx must be a table"),
        ("[meeting.device]\nreset = true", "unknown section"),
        (
            "[meeting.rx]\ngain = 0\nreset = true",
            "unknown setting rx.reset",
        ),
        ("[meeting.rx]\ngain = '6'", "rx.gain must be an integer"),
        ("[meeting.tx]\nled = 'off'", "tx.led must be a boolean"),
        ("[meeting.rx]\nchannel = 'surround'", "rx.channel"),
    ] {
        let doc: DocumentMut = input.parse().unwrap();
        let message = parse_changes(&doc, "meeting").unwrap_err().to_string();
        assert!(
            message.contains("meeting") && message.contains(error),
            "{message}"
        );
    }
}
