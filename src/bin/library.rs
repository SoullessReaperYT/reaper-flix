use serde_json::{json, Value as V};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs, io,
    path::{Path, PathBuf},
    time::SystemTime,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn id(p: &str) -> String {
    format!("{:x}", Sha256::digest(p.to_lowercase().as_bytes()))
}
fn media(p: &Path) -> bool {
    matches!(
        p.extension()
            .and_then(|x| x.to_str())
            .unwrap_or("")
            .to_ascii_lowercase()
            .as_str(),
        "mp4" | "m4v" | "mov" | "webm" | "mkv" | "ogv"
    )
}
fn now(t: SystemTime) -> u64 {
    t.duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn merge(v: &mut V, x: &V) {
    if let Some(m) = x.as_object() {
        v.as_object_mut().unwrap().extend(m.clone())
    }
}
fn run(q: V) -> Result<V> {
    let folder = PathBuf::from(q["folder"].as_str().ok_or("missing folder")?);
    let dir = folder.parent().ok_or("missing parent")?.join("data");
    let index = dir.join("library.json");
    let mut saved = BTreeMap::new();
    match fs::read(&index) {
        Ok(b) => {
            let data: V = serde_json::from_slice(&b)?;
            for r in data["files"].as_array().ok_or("invalid library")? {
                if let Some(f) = r["file"].as_str() {
                    if Path::new(f).is_absolute() {
                        saved.insert(id(f), r.clone());
                    }
                }
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    let episode = regex::Regex::new(r"(?i)^(.*?) - S([0-9]+)E([0-9]+)(?: \([0-9]+\))?$")?;
    let describe = |p: &Path| {
        let stem = p.file_stem().unwrap_or_default().to_string_lossy();
        if let Some(c) = episode.captures(&stem) {
            json!({"title":&c[1],"category":"tv","season":c[2].parse::<u32>().unwrap_or_default(),"episode":c[3].parse::<u32>().unwrap_or_default(),"file":p})
        } else {
            json!({"title":stem,"category":"movie","file":p})
        }
    };
    let op = q["op"].as_str().unwrap_or("");
    if op == "list" {
        let mut paths = BTreeMap::new();
        if folder.exists() {
            for e in fs::read_dir(folder)? {
                let e = e?;
                let p = e.path();
                if e.file_type()?.is_file() && media(&p) {
                    paths.insert(id(&p.to_string_lossy()), p);
                }
            }
        }
        for (k, r) in &saved {
            paths.insert(k.clone(), PathBuf::from(r["file"].as_str().unwrap()));
        }
        let mut rows = vec![];
        for (k, p) in paths {
            let Ok(m) = p.metadata() else { continue };
            if !media(&p) || !m.is_file() || m.len() == 0 {
                continue;
            }
            let mut row = describe(&p);
            row["added"] = json!(now(m.modified()?));
            if let Some(r) = saved.get(&k) {
                merge(&mut row, r)
            }
            row["id"] = json!(k);
            rows.push(row);
        }
        return Ok(json!(rows));
    }
    let p = Path::new(q["file"].as_str().ok_or("missing file")?);
    if !p.is_absolute() || !media(p) {
        return Ok(V::Null);
    }
    let k = id(&p.to_string_lossy());
    let row = saved.entry(k.clone()).or_insert_with(|| describe(p));
    let result = match op {
        "register" => {
            merge(row, &q["metadata"]);
            row["file"] = json!(p);
            json!(k)
        }
        "remember" => {
            let d = q["duration"].as_f64().ok_or("duration")?;
            if d <= 0.0 {
                return Ok(V::Null);
            }
            let pos = q["position"].as_f64().ok_or("position")?.clamp(0., d);
            let intro = row["introSeconds"].as_f64().unwrap_or(0.).clamp(0., d);
            let change = json!({"position":pos,"duration":d,"playedAt":now(SystemTime::now()),"watched":row["watched"]==true||pos>=intro+(d-intro)*0.9});
            merge(row, &change);
            change
        }
        _ => return Err("invalid operation".into()),
    };
    fs::create_dir_all(dir)?;
    let tmp = index.with_extension("json.tmp");
    fs::write(
        &tmp,
        serde_json::to_vec(&json!({"files":saved.into_values().collect::<Vec<_>>() }))?,
    )?;
    fs::rename(tmp, index)?;
    Ok(result)
}
fn main() -> Result<()> {
    let q = serde_json::from_reader(io::stdin())?;
    println!("{}", run(q)?);
    Ok(())
}
