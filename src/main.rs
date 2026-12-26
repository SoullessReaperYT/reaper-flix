#![windows_subsystem = "windows"]
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{Cursor, Read, Seek, SeekFrom},
    path::Path,
    process::Command,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn unpack(source: &Path, dest: &Path) -> Result<()> {
    let mut f = fs::File::open(source)?;
    let size = env!("BUNDLE_LEN").parse::<i64>()?;
    f.seek(SeekFrom::End(-size))?;
    let mut bytes = Vec::with_capacity(size as usize);
    f.read_to_end(&mut bytes)?;
    if format!("{:x}", Sha256::digest(&bytes)) != env!("BUNDLE_HASH") {
        return Err("The application file is damaged. Please copy it again.".into());
    }
    let temp = dest.with_extension(format!("{}.tmp", std::process::id()));
    fs::create_dir(&temp)?;
    let result = (|| -> Result<()> {
        zip::ZipArchive::new(Cursor::new(bytes))?.extract(&temp)?;
        if let Err(e) = fs::rename(&temp, dest) {
            if !dest.join("ReaperFlix.exe").is_file() {
                return Err(e.into());
            }
        }
        Ok(())
    })();
    if temp.exists() {
        let _ = fs::remove_dir_all(temp);
    }
    result
}
fn run() -> Result<()> {
    let exe = env::current_exe()?;
    let home = exe.parent().ok_or("No application directory")?;
    let root = std::path::PathBuf::from(env::var_os("LOCALAPPDATA").ok_or("Missing LOCALAPPDATA")?)
        .join("ReaperFlix")
        .join("runtime");
    fs::create_dir_all(&root)?;
    let dest = root.join(&env!("BUNDLE_HASH")[..20]);
    let gui = dest.join("ReaperFlix.exe");
    if !gui.is_file() {
        unpack(&exe, &dest)?;
    }
    let status = Command::new(gui)
        .current_dir(&dest)
        .env_remove("ELECTRON_RUN_AS_NODE")
        .env_remove("NODE_OPTIONS")
        .env("PORTABLE_EXECUTABLE_DIR", home)
        .status()?;
    if !status.success() {
        return Err(format!("Reaper Flix closed with {status}").into());
    }
    Ok(())
}
#[cfg(windows)]
fn alert(message: String) {
    #[link(name = "user32")]
    extern "system" {
        fn MessageBoxW(hwnd: usize, msg: *const u16, title: *const u16, flags: u32) -> i32;
    }
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<_>>();
    unsafe {
        MessageBoxW(0, wide(&message).as_ptr(), wide("Reaper Flix").as_ptr(), 16);
    }
}
#[cfg(not(windows))]
fn alert(message: String) {
    eprintln!("{message}");
    std::process::exit(1)
}
fn main() {
    if let Err(e) = run() {
        alert(format!("Could not run Reaper Flix.\n\n{e}"))
    }
}
#[test]
fn check_windows_bundle() {
    let t = std::path::PathBuf::from(env::var_os("T").unwrap());
    let dir = t.join(format!("check-{}", std::process::id()));
    unpack(&t.join("Reaper Flix.exe"), &dir).unwrap();
    for f in [
        "ReaperFlix.exe",
        "resources/app/library.exe",
        "resources/app/main.js",
        "resources/app/node_modules/htmlparser2/package.json",
        "resources/intro/intro.mp4",
        "resources/ffmpeg/ffmpeg.exe",
    ] {
        assert!(dir.join(f).is_file(), "{f}");
    }
}
