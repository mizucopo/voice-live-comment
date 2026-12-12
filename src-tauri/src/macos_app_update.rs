use objc2::{rc::autoreleasepool, runtime::AnyObject};
use objc2_foundation::{NSDictionary, NSString, NSURL, NSURLQuarantinePropertiesKey};
use std::{
    error::Error,
    ffi::{CString, OsStr},
    fs, io,
    os::unix::process::CommandExt,
    path::{Component, Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::AppHandle;
use tauri_plugin_updater::{Update, UpdaterExt};
use tempfile::TempDir;

#[link(name = "CoreServices", kind = "framework")]
unsafe extern "C" {
    static kLSQuarantineAgentNameKey: &'static NSString;
    static kLSQuarantineDataURLKey: &'static NSString;
    static kLSQuarantineTypeKey: &'static NSString;
    static kLSQuarantineTypeWebDownload: &'static NSString;
}

pub fn install(app: &AppHandle, update: &Update, bytes: &[u8]) -> Result<PathBuf, Box<dyn Error>> {
    let executable = fs::canonicalize(std::env::current_exe()?)?;
    let macos = executable.parent().ok_or("missing executable directory")?;
    let bundle = macos
        .parent()
        .and_then(Path::parent)
        .filter(|path| path.extension() == Some(OsStr::new("app")))
        .filter(|_| macos.ends_with("Contents/MacOS"))
        .ok_or("executable is not in an application bundle")?;

    // Use Tauri's normal signed installer in a private sibling directory. The installed
    // path only sees the replacement after its quarantine information is in place.
    let staging = tempfile::Builder::new()
        .prefix(".voice-live-comment-update-")
        .tempdir_in(bundle.parent().ok_or("missing application directory")?)
        .map_err(staging_error)?;
    let replacement = staging.path().join("update.app");
    fs::create_dir(&replacement)?;
    let updater = app
        .updater_builder()
        .executable_path(replacement.join("Contents/MacOS/update"))
        .build()?;
    let staged_update = updater
        .restore_update(update.raw_json.clone())?
        .ok_or("staged update is no longer newer")?;
    staged_update.install(bytes)?;

    verify_bundle(&replacement, &app.config().identifier, &update.version)?;
    quarantine_bundle(&replacement, update.download_url.as_str())?;
    install_staged_bundle(staging, &replacement, bundle, update.download_url.as_str())?;
    Ok(bundle.to_path_buf())
}

fn staging_error(error: io::Error) -> io::Error {
    if error.kind() == io::ErrorKind::ReadOnlyFilesystem {
        return io::Error::new(
            error.kind(),
            "アプリの起動元が読み取り専用です。アプリを終了し、Homebrew 版は「brew upgrade --cask voice-live-comment」で、ZIP 版は GitHub Releases から手動で更新してください。",
        );
    }
    error
}

fn install_staged_bundle(
    staging: TempDir,
    staged: &Path,
    installed: &Path,
    download_url: &str,
) -> io::Result<()> {
    if can_preserve_bundle(staged, installed) && quarantine_bundle(installed, download_url).is_ok()
    {
        let staged_contents = staged.join("Contents");
        let installed_contents = installed.join("Contents");
        if exchange_paths(&staged_contents, &installed_contents).is_ok() {
            if gatekeeper_accepts(installed) {
                return Ok(());
            }
            if let Err(error) = exchange_paths(&staged_contents, &installed_contents) {
                let backup = staging.keep();
                return Err(io::Error::other(format!(
                    "could not restore the previous app contents: {error}; backup retained at {}",
                    backup.display()
                )));
            }
        }
    }
    exchange_paths(staged, installed)
}

fn can_preserve_bundle(staged: &Path, installed: &Path) -> bool {
    if !has_only_contents(staged)
        || !has_only_contents(installed)
        || !has_valid_code_signature(installed).unwrap_or(false)
    {
        return false;
    }
    let Some((old_team, requirement)) = developer_id_signature(installed) else {
        return false;
    };
    let Some((new_team, _)) = developer_id_signature(staged) else {
        return false;
    };
    old_team == new_team
        && Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(format!("-R={requirement}"))
            .arg("--")
            .arg(staged)
            .output()
            .is_ok_and(|result| result.status.success())
        && gatekeeper_accepts(staged)
        // Refreshing quarantine on the installed bundle must remain safe if the exchange fails.
        && gatekeeper_accepts(installed)
}

fn has_only_contents(bundle: &Path) -> bool {
    if !fs::symlink_metadata(bundle).is_ok_and(|metadata| metadata.is_dir()) {
        return false;
    }
    let Ok(mut entries) = fs::read_dir(bundle) else {
        return false;
    };
    matches!(entries.next(), Some(Ok(entry))
        if entry.file_name() == "Contents" && entry.file_type().is_ok_and(|kind| kind.is_dir()))
        && entries.next().is_none()
}

fn developer_id_signature(bundle: &Path) -> Option<(String, String)> {
    let output = Command::new("/usr/bin/codesign")
        .args(["--display", "--verbose=4", "--requirements", "-", "--"])
        .arg(bundle)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let details = std::str::from_utf8(&output.stderr).ok()?;
    if !details
        .lines()
        .any(|line| line.starts_with("Authority=Developer ID Application:"))
    {
        return None;
    }
    let team = details
        .lines()
        .find_map(|line| line.strip_prefix("TeamIdentifier="))
        .filter(|team| !team.is_empty() && *team != "not set")?;
    let requirements = std::str::from_utf8(&output.stdout).ok()?;
    let requirement = requirements
        .lines()
        .find_map(|line| line.strip_prefix("designated => "))?;
    Some((team.to_owned(), requirement.to_owned()))
}

fn gatekeeper_accepts(bundle: &Path) -> bool {
    // Check distribution independently of any approval already associated with the installed path.
    // On systems without these assessment tools, use the quarantined whole-bundle update.
    Command::new("/usr/sbin/spctl")
        .arg("--status")
        .env("LC_ALL", "C")
        .output()
        .is_ok_and(|result| result.status.success() && result.stdout == b"assessments enabled\n")
        && Command::new("/usr/bin/syspolicy_check")
            .arg("distribution")
            .arg(bundle)
            .output()
            .is_ok_and(|result| result.status.success())
        && Command::new("/usr/sbin/spctl")
            .args([
                "--assess",
                "--type",
                "execute",
                "--ignore-cache",
                "--no-cache",
            ])
            .arg(bundle)
            .output()
            .is_ok_and(|result| result.status.success())
}

fn verify_bundle(path: &Path, identifier: &str, version: &str) -> Result<(), Box<dyn Error>> {
    let contents = path.join("Contents");
    let executable_dir = contents.join("MacOS");
    if !fs::symlink_metadata(&contents)?.is_dir()
        || !fs::symlink_metadata(&executable_dir)?.is_dir()
    {
        return Err("invalid application layout".into());
    }
    let info = contents.join("Info.plist");
    if !fs::symlink_metadata(&info)?.is_file() {
        return Err("missing application metadata".into());
    }
    let metadata = plist::Value::from_file(info)?;
    let metadata = metadata
        .as_dictionary()
        .ok_or("invalid application metadata")?;
    let string = |key| metadata.get(key).and_then(plist::Value::as_string);
    if string("CFBundleIdentifier") != Some(identifier)
        || string("CFBundleShortVersionString") != Some(version)
    {
        return Err("bundle identifier or version does not match the update".into());
    }
    let executable = Path::new(string("CFBundleExecutable").ok_or("missing bundle executable")?);
    let mut components = executable.components();
    if !matches!(components.next(), Some(Component::Normal(_)))
        || components.next().is_some()
        || !fs::symlink_metadata(executable_dir.join(executable))?.is_file()
    {
        return Err("invalid bundle executable".into());
    }
    if !has_valid_code_signature(path)? {
        return Err("updated bundle has an invalid macOS code signature".into());
    }
    Ok(())
}

fn has_valid_code_signature(path: &Path) -> io::Result<bool> {
    Ok(Command::new("/usr/bin/codesign")
        .args(["--verify", "--deep", "--strict", "--"])
        .arg(path)
        .output()?
        .status
        .success())
}

fn quarantine_bundle(path: &Path, download_url: &str) -> io::Result<()> {
    let bundle_path = path.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    autoreleasepool(|_| {
        let bundle = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(bundle_path), true);
        let source = NSURL::URLWithString(&NSString::from_str(download_url))
            .ok_or(io::ErrorKind::InvalidInput)?;
        let name = NSString::from_str("Voice Live Comment");
        // SAFETY: These are immutable CoreServices NSString constants. The values are
        // a download agent name, source NSURL and web-download type as required by the API.
        unsafe {
            let properties = NSDictionary::<NSString, AnyObject>::from_slices(
                &[
                    kLSQuarantineAgentNameKey,
                    kLSQuarantineDataURLKey,
                    kLSQuarantineTypeKey,
                ],
                &[&name, &source, kLSQuarantineTypeWebDownload],
            );
            bundle.setResourceValue_forKey_error(Some(&properties), NSURLQuarantinePropertiesKey)
        }
        .map_err(|error| io::Error::other(error.to_string()))
    })?;
    let path = CString::new(path.as_os_str().as_encoded_bytes())?;
    // SAFETY: The strings are NUL-terminated. A null buffer with length zero queries the size.
    let size = unsafe {
        libc::getxattr(
            path.as_ptr(),
            c"com.apple.quarantine".as_ptr(),
            std::ptr::null_mut(),
            0,
            0,
            libc::XATTR_NOFOLLOW,
        )
    };
    match size {
        1.. => Ok(()),
        0 => Err(io::Error::other("empty quarantine information")),
        _ => Err(io::Error::last_os_error()),
    }
}

fn exchange_paths(staged: &Path, installed: &Path) -> io::Result<()> {
    let staged = CString::new(staged.as_os_str().as_encoded_bytes())?;
    let installed = CString::new(installed.as_os_str().as_encoded_bytes())?;
    // SAFETY: Both arguments are valid NUL-terminated paths and remain alive for the call.
    if unsafe { libc::renamex_np(staged.as_ptr(), installed.as_ptr(), libc::RENAME_SWAP) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn schedule_relaunch(bundle: &Path) -> io::Result<()> {
    // Wait for normal app shutdown to release the single-instance lock. LaunchServices
    // owns the only startup attempt, including any Gatekeeper prompt.
    Command::new("/bin/sh")
        .args([
            "-c",
            r#"remaining=300
while kill -0 "$1" 2>/dev/null; do
    [ "$remaining" -gt 0 ] || exit 1
    remaining=$((remaining - 1))
    /bin/sleep 0.1
done
exec /usr/bin/open -n -g "$2""#,
            "voice-live-comment-relaunch",
        ])
        .arg(std::process::id().to_string())
        .arg(bundle)
        .process_group(0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{MetadataExt, symlink};

    #[test]
    fn only_read_only_staging_failures_suggest_a_manual_update() {
        let error = staging_error(io::Error::from_raw_os_error(libc::EROFS));
        assert!(error.to_string().contains("手動で更新"));

        let full = staging_error(io::Error::from_raw_os_error(libc::ENOSPC));
        assert_eq!(full.raw_os_error(), Some(libc::ENOSPC));
    }

    #[test]
    fn atomically_exchanges_the_quarantined_bundle_and_rollback_copy() {
        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("installed.app");
        let new = directory.path().join("staged.app");
        fs::create_dir(&old).unwrap();
        fs::create_dir(&new).unwrap();
        fs::write(old.join("version"), "3.14.0").unwrap();
        fs::write(new.join("version"), "3.15.0").unwrap();
        quarantine_bundle(&new, "https://example.invalid/update.app.tar.gz").unwrap();

        exchange_paths(&new, &old).unwrap();
        assert_eq!(fs::read_to_string(old.join("version")).unwrap(), "3.15.0");
        assert_eq!(fs::read_to_string(new.join("version")).unwrap(), "3.14.0");
        assert!(
            Command::new("/usr/bin/xattr")
                .args(["-p", "com.apple.quarantine"])
                .arg(old)
                .output()
                .unwrap()
                .status
                .success()
        );
    }

    #[test]
    fn failed_exchange_keeps_the_current_bundle() {
        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("installed.app");
        fs::create_dir(&old).unwrap();
        assert!(exchange_paths(&directory.path().join("missing.app"), &old).is_err());
        assert!(old.is_dir());
    }

    #[test]
    fn exchanging_contents_keeps_the_outer_bundle() {
        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("installed.app");
        let new = directory.path().join("staged.app");
        for bundle in [&old, &new] {
            fs::create_dir_all(bundle.join("Contents")).unwrap();
            assert!(has_only_contents(bundle));
        }
        fs::write(old.join("Contents/version"), "3.18.0").unwrap();
        fs::write(new.join("Contents/version"), "3.18.1").unwrap();
        let old_inode = fs::metadata(&old).unwrap().ino();

        exchange_paths(&new.join("Contents"), &old.join("Contents")).unwrap();

        assert_eq!(fs::metadata(&old).unwrap().ino(), old_inode);
        assert_eq!(
            fs::read_to_string(old.join("Contents/version")).unwrap(),
            "3.18.1"
        );
        assert_eq!(
            fs::read_to_string(new.join("Contents/version")).unwrap(),
            "3.18.0"
        );
    }

    #[test]
    fn refuses_contents_only_updates_for_unexpected_layout_or_untrusted_signatures() {
        let directory = tempfile::tempdir().unwrap();
        let old = directory.path().join("installed.app");
        let new = directory.path().join("staged.app");
        fs::create_dir_all(old.join("Contents")).unwrap();
        fs::create_dir_all(new.join("Contents")).unwrap();
        assert!(!can_preserve_bundle(&new, &old));

        fs::write(old.join("unexpected"), "old data").unwrap();
        assert!(!has_only_contents(&old));

        let linked = directory.path().join("linked.app");
        fs::create_dir(&linked).unwrap();
        symlink(old.join("Contents"), linked.join("Contents")).unwrap();
        assert!(!has_only_contents(&linked));
    }
}
