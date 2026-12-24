mod display;
mod profile;
mod usb;
mod write;

use display::write_status;
use djictl_core::settings;
use std::io::{self, Write};
use usb::current;

const USAGE: &str = "djictl [status] [--json]\ndjictl get KEY\ndjictl set KEY VALUE [--dry-run]\ndjictl profile [save NAME | apply NAME [--dry-run]]";
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Debug, PartialEq, Eq)]
enum Command<'a> {
    Status {
        json: bool,
    },
    Get(&'a str),
    Set {
        key: &'a str,
        value: &'a str,
        dry_run: bool,
    },
    Profiles,
    Save(&'a str),
    Apply {
        name: &'a str,
        dry_run: bool,
    },
    Help,
}

fn parse_args<'a>(args: &[&'a str]) -> Result<Command<'a>> {
    Ok(match args {
        [] | ["status"] => Command::Status { json: false },
        ["--json"] | ["status", "--json"] => Command::Status { json: true },
        ["get", key] => Command::Get(key),
        ["set", key, value] | ["set", key, value, "--dry-run"] if *value != "--dry-run" => {
            Command::Set {
                key,
                value,
                dry_run: args.len() == 4,
            }
        }
        ["profile"] => Command::Profiles,
        ["profile", "save", name] if *name != "--dry-run" => Command::Save(name),
        ["profile", "apply", name] | ["profile", "apply", name, "--dry-run"]
            if *name != "--dry-run" =>
        {
            Command::Apply {
                name,
                dry_run: args.len() == 4,
            }
        }
        ["--help" | "-h"] => Command::Help,
        _ => return Err(USAGE.into()),
    })
}

fn main() -> Result<()> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let args: Vec<_> = args.iter().map(String::as_str).collect();
    let mut out = io::stdout().lock();
    match parse_args(&args)? {
        Command::Status { json } => write_status(&mut out, &current()?, json),
        Command::Get(key) => Ok(writeln!(out, "{}", settings::get(&current()?, key)?)?),
        Command::Set {
            key,
            value,
            dry_run,
        } => write::run(&[settings::Change::parse(key, value)?], dry_run, &mut out),
        Command::Profiles => profile::list(),
        Command::Save(name) => profile::save(name, &current()?),
        Command::Apply { name, dry_run } => write::run(&profile::changes(name)?, dry_run, &mut out),
        Command::Help => Ok(writeln!(out, "{USAGE}")?),
    }
}

#[test]
fn args_place_dry_run_only_after_a_complete_write() {
    assert_eq!(
        parse_args(&["get", "rx.gain"]).unwrap(),
        Command::Get("rx.gain")
    );
    assert_eq!(
        parse_args(&["set", "rx.gain", "-6", "--dry-run"]).unwrap(),
        Command::Set {
            key: "rx.gain",
            value: "-6",
            dry_run: true
        }
    );
    assert_eq!(
        parse_args(&["profile", "apply", "meeting", "--dry-run"]).unwrap(),
        Command::Apply {
            name: "meeting",
            dry_run: true
        }
    );
    assert!(parse_args(&["profile", "save", "--dry-run"]).is_err());
    assert!(parse_args(&["profile", "apply", "--dry-run"]).is_err());
    assert!(parse_args(&["set", "rx.gain", "--dry-run"]).is_err());
    assert!(parse_args(&["get", "rx.gain", "--dry-run"]).is_err());
}
