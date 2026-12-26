//! SPDX-License-Identifier: MIT
//! dsh-dl-rs —— dsh-chunk-download 的 Rust 工具（协议探测 / 多算法校验 / DASH 流式 mux）。
//! 与 Go 内核 `dsh-dl` 配套：插件通过 `chunk_download_probe` / `chunk_download_verify` 调用。
//!
//!   dsh-dl-rs probe <url> [--header K:V]... [--header-stdin] [--user-agent UA]
//!     --header-stdin: 从 stdin 读取 `Key: Value` 行作为请求头（避免凭据出现在 ps 的命令行参数里）
//!   dsh-dl-rs checksum <file> [--algo sha256|md5|sha1|sha512] [--json]
//!   dsh-dl-rs verify <file> --checksum <spec> [--json]
//!   dsh-dl-rs mux <video> <audio> <out>   # 流式合并 DASH fMP4（H.264+AAC）
//!   dsh-dl-rs decrypt <input|-> <output> [--max-bytes N]  # 流式 AES-128-CBC 解密 HLS 分片
//!   dsh-dl-rs version

mod checksum;
mod decrypt;
mod mux;
mod probe;

use std::process::ExitCode;

fn usage() -> ExitCode {
    eprintln!("usage: dsh-dl-rs <probe|checksum|verify|mux|decrypt|version> ...");
    ExitCode::from(2)
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first().map(String::as_str) else {
        return usage();
    };
    match cmd {
        "probe" => cmd_probe(&args[1..]),
        "checksum" => cmd_checksum(&args[1..]),
        "verify" => cmd_verify(&args[1..]),
        "mux" => match mux::cmd_mux(&args[1..]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => { eprintln!("mux: {e}"); ExitCode::from(1) }
        },
        "decrypt" => match decrypt::cmd_decrypt(&args[1..]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => { eprintln!("decrypt: {e}"); ExitCode::from(1) }
        },
        "version" | "--version" | "-V" => {
            println!("dsh-dl-rs {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        _ => usage(),
    }
}

fn cmd_probe(args: &[String]) -> ExitCode {
    let mut url: Option<String> = None;
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut ua: Option<String> = None;
    let mut header_stdin = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--header-stdin" => {
                header_stdin = true;
            }
            "--header" => {
                i += 1;
                if let Some(kv) = args.get(i).and_then(|v| v.split_once(':')) {
                    headers.push((kv.0.trim().to_string(), kv.1.trim().to_string()));
                }
            }
            "--user-agent" => {
                i += 1;
                ua = args.get(i).cloned();
            }
            other if !other.starts_with('-') && url.is_none() => url = Some(other.to_string()),
            other => {
                eprintln!("unknown argument: {other}");
                return ExitCode::from(2);
            }
        }
        i += 1;
    }
    if header_stdin {
        use std::io::BufRead;
        let stdin = std::io::stdin();
        for line in stdin.lock().lines().map_while(Result::ok) {
            if let Some((k, v)) = line.split_once(':') {
                let k = k.trim();
                let v = v.trim();
                if !k.is_empty() && !v.is_empty() && headers.len() < 128 {
                    headers.push((k.to_string(), v.to_string()));
                }
            }
        }
    }
    let Some(url) = url else {
        eprintln!("probe: missing url");
        return ExitCode::from(2);
    };
    let (out, ok) = probe::run_probe(&url, &headers, ua.as_deref());
    println!("{}", serde_json::to_string_pretty(&out).unwrap_or_else(|_| "{}".into()));
    if ok { ExitCode::SUCCESS } else { ExitCode::from(1) }
}

fn cmd_checksum(args: &[String]) -> ExitCode {
    let mut file: Option<String> = None;
    let mut algo = String::from("sha256");
    let mut json = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--algo" => {
                i += 1;
                algo = args.get(i).cloned().unwrap_or_default().to_ascii_lowercase();
            }
            "--json" => json = true,
            other if !other.starts_with('-') && file.is_none() => file = Some(other.to_string()),
            other => {
                eprintln!("unknown argument: {other}");
                return ExitCode::from(2);
            }
        }
        i += 1;
    }
    let Some(file) = file else {
        eprintln!("checksum: missing file");
        return ExitCode::from(2);
    };
    match checksum::hash_file(&file, &algo) {
        Ok(value) => {
            if json {
                let out = serde_json::json!({ "path": file, "algo": algo, "value": value });
                println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            } else {
                println!("{value}");
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(1)
        }
    }
}

fn cmd_verify(args: &[String]) -> ExitCode {
    let mut file: Option<String> = None;
    let mut spec_raw: Option<String> = None;
    let mut json = false;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--checksum" => {
                i += 1;
                spec_raw = args.get(i).cloned();
            }
            "--json" => json = true,
            other if !other.starts_with('-') && file.is_none() => file = Some(other.to_string()),
            other => {
                eprintln!("unknown argument: {other}");
                return ExitCode::from(2);
            }
        }
        i += 1;
    }
    let (Some(file), Some(spec_raw)) = (file, spec_raw) else {
        eprintln!("verify: usage: verify <file> --checksum <spec>");
        return ExitCode::from(2);
    };
    let spec = match checksum::parse_spec(&spec_raw) {
        Ok(Some(s)) => s,
        Ok(None) => {
            eprintln!("verify: empty checksum");
            return ExitCode::from(2);
        }
        Err(err) => {
            eprintln!("verify: {err}");
            return ExitCode::from(2);
        }
    };
    match checksum::hash_file(&file, &spec.algo) {
        Ok(actual) => {
            let ok = actual == spec.value;
            let out = serde_json::json!({
                "ok": ok,
                "path": file,
                "algo": spec.algo,
                "expected": spec.value,
                "actual": actual,
                "checkedBy": "rust",
            });
            if json {
                println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
            } else if ok {
                println!("OK {} {} {actual}", spec.algo, file);
            } else {
                println!("MISMATCH {} {file}\n  expected {}\n  actual   {actual}", spec.algo, spec.value);
            }
            if ok { ExitCode::SUCCESS } else { ExitCode::from(2) }
        }
        Err(err) => {
            eprintln!("{err}");
            ExitCode::from(1)
        }
    }
}
