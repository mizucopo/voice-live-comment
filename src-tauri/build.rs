use std::{env, path::PathBuf, process::Command};

fn main() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_apple_speech();
    }
    tauri_build::build()
}

fn xcrun_value(args: &[&str]) -> String {
    let output = Command::new("xcrun")
        .args(args)
        .output()
        .expect("run xcrun");
    assert!(output.status.success(), "xcrun {args:?} failed");
    String::from_utf8(output.stdout)
        .expect("UTF-8 xcrun output")
        .trim()
        .into()
}

fn build_apple_speech() {
    const SOURCE: &str = "src/apple_speech.swift";
    println!("cargo:rerun-if-changed={SOURCE}");
    for name in ["DEVELOPER_DIR", "SDKROOT", "MACOSX_DEPLOYMENT_TARGET"] {
        println!("cargo:rerun-if-env-changed={name}");
    }
    let arch = env::var("CARGO_CFG_TARGET_ARCH").expect("Rust target architecture");
    let (arch, baseline) = if arch == "aarch64" {
        ("arm64", "11.0")
    } else {
        ("x86_64", "10.13")
    };
    let minimum = env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_else(|_| baseline.into());
    // An ARM64 deployment target is at least 11.0, even when Tauri's Intel baseline is lower.
    let minimum = if arch == "arm64" && minimum.starts_with("10.") {
        baseline
    } else {
        &minimum
    };
    let target = format!("{arch}-apple-macosx{minimum}");
    let sdk = xcrun_value(&["--sdk", "macosx", "--show-sdk-path"]);
    let compiler = PathBuf::from(xcrun_value(&["--sdk", "macosx", "--find", "swiftc"]));
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("Cargo output directory"));
    let status = Command::new(&compiler)
        .args([
            "-sdk",
            &sdk,
            "-target",
            &target,
            "-swift-version",
            "6",
            "-O",
        ])
        .args([
            "-emit-library",
            "-static",
            "-module-name",
            "VoiceLiveCommentAppleSpeech",
        ])
        .args(["-module-cache-path"])
        .arg(out.join("swift-module-cache"))
        .args([SOURCE, "-o"])
        .arg(out.join("libvoice_live_comment_apple_speech.a"))
        .status()
        .expect("run swiftc");
    assert!(
        status.success(),
        "building Apple speech requires the macOS 26 SDK or newer"
    );
    let swift_libs = compiler
        .parent()
        .expect("Swift bin directory")
        .join("../lib/swift/macosx");
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-search=native={}", swift_libs.display());
    // New Speech symbols are weak-linked by the Swift availability checks. Weak-link the
    // framework as well so macOS versions without Speech can still launch the app.
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,Speech");
    println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    println!("cargo:rustc-link-lib=static=voice_live_comment_apple_speech");
}
