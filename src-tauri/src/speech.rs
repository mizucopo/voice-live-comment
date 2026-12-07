use std::{
    io::Write,
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

use crate::lock;

#[derive(Default)]
pub struct Speech {
    state: Mutex<SpeechState>,
}

#[derive(Default)]
struct SpeechState {
    revision: u32,
    child: Option<Child>,
}

impl Speech {
    pub fn cancel(&self, revision: u32) -> Result<(), String> {
        let mut state = lock(&self.state)?;
        if revision > state.revision {
            state.revision = revision;
            if let Some(mut child) = state.child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        Ok(())
    }

    pub fn speak(&self, revision: u32, text: &str, volume: u8) -> Result<(), String> {
        if text.trim().is_empty() || text.encode_utf16().count() > 500 {
            return Err("読み上げる本文の長さが範囲外です。".into());
        }
        if volume > 100 {
            return Err("読み上げ音量は 0〜100% で指定してください。".into());
        }
        self.cancel(revision)?;
        {
            let mut state = lock(&self.state)?;
            if revision != state.revision {
                return Ok(());
            }
            if state.child.is_some() {
                return Err("読み上げはすでに実行中です。".into());
            }
            if volume == 0 {
                return Ok(());
            }
            state.child = Some(start(text, volume).map_err(speech_error)?);
        }
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            {
                let mut state = lock(&self.state)?;
                if revision != state.revision {
                    return Ok(());
                }
                let Some(child) = &mut state.child else {
                    return Ok(());
                };
                match child.try_wait() {
                    Ok(None) if Instant::now() < deadline => {}
                    Ok(None) => {
                        if let Some(mut child) = state.child.take() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                        return Err(speech_error("タイムアウト"));
                    }
                    Ok(Some(status)) => {
                        state.child = None;
                        return if status.success() {
                            Ok(())
                        } else {
                            Err(speech_error(status))
                        };
                    }
                    Err(error) => {
                        if let Some(mut child) = state.child.take() {
                            let _ = child.kill();
                            let _ = child.wait();
                        }
                        return Err(speech_error(error));
                    }
                }
            }
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

fn speech_error(error: impl std::fmt::Display) -> String {
    format!("OS の読み上げを実行できませんでした（{error}）。")
}

fn start(text: &str, volume: u8) -> std::io::Result<Child> {
    #[cfg(target_os = "macos")]
    let text = macos_input(text, volume);
    #[cfg(not(target_os = "macos"))]
    let text = text.replace("[[", "[ [");
    let mut child = command(volume)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    if let Some(mut input) = child.stdin.take()
        && let Err(error) = input.write_all(text.as_bytes())
    {
        let _ = child.kill();
        let _ = child.wait();
        return Err(error);
    }
    Ok(child)
}

#[cfg(target_os = "macos")]
fn macos_input(text: &str, volume: u8) -> String {
    // Keep opening delimiters out of comment text, including overlapping brackets.
    let text = text.replace("[[", "[ [ ");
    if volume == 100 {
        text
    } else {
        format!("[[volm {:.2}]]{text}", f32::from(volume) / 100.0)
    }
}

#[cfg(target_os = "macos")]
fn command(_volume: u8) -> Command {
    let mut command = Command::new("/usr/bin/say");
    command.args(["-f", "-"]);
    command
}

#[cfg(target_os = "windows")]
fn command(volume: u8) -> Command {
    use std::os::windows::process::CommandExt;

    let system = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let powershell =
        std::path::PathBuf::from(system).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    let mut command = Command::new(powershell);
    command.creation_flags(0x0800_0000);
    command.env("VOICE_LIVE_COMMENT_SPEECH_VOLUME", volume.to_string());
    command.args([
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "$ErrorActionPreference = 'Stop';
         [Console]::InputEncoding = [System.Text.Encoding]::UTF8;
         Add-Type -AssemblyName System.Speech;
         $voice = New-Object System.Speech.Synthesis.SpeechSynthesizer;
         try {
             $voice.Volume = [int]$env:VOICE_LIVE_COMMENT_SPEECH_VOLUME;
             $voice.Speak([Console]::In.ReadToEnd())
         } finally {
             $voice.Dispose()
         }",
    ]);
    command
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn command(volume: u8) -> Command {
    let mut command = Command::new("espeak");
    command.args(["--stdin", "-a", &volume.to_string()]);
    command
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_volume_advances_the_revision_without_starting_speech() {
        let speech = Speech::default();
        assert!(speech.speak(1, "Muted", 0).is_ok());
        let state = speech.state.lock().unwrap();
        assert_eq!(state.revision, 1);
        assert!(state.child.is_none());
    }

    #[test]
    fn rejects_out_of_range_volume() {
        let speech = Speech::default();
        assert!(speech.speak(1, "Comment", 101).is_err());
        assert_eq!(speech.state.lock().unwrap().revision, 0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_the_app_can_set_macos_volume() {
        assert_eq!(macos_input("Comment", 100), "Comment");
        let input = macos_input("[[[[volm 1.0]] [[[rate 1]]", 7);
        let text = input.strip_prefix("[[volm 0.07]]").unwrap();
        assert!(!text.contains("[["));
    }
}
