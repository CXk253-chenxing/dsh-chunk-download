//! SPDX-License-Identifier: MIT
//! 多算法校验（md5 / sha1 / sha256 / sha512）+ 校验值格式解析（与 Go 内核 parseChecksum 对齐）。

use base64::Engine;
use md5::Md5;
use sha1::Sha1;
use sha2::{Digest, Sha256, Sha512};
use std::fs::File;
use std::io::{BufReader, Read};

pub struct Spec {
    pub algo: String,
    pub value: String, // 小写 hex
}

fn infer_algo(len: usize) -> Option<&'static str> {
    match len {
        32 => Some("md5"),
        40 => Some("sha1"),
        64 => Some("sha256"),
        128 => Some("sha512"),
        _ => None,
    }
}

fn valid_algo(algo: &str) -> bool {
    matches!(algo, "md5" | "sha1" | "sha256" | "sha512")
}

/// 解析校验值：裸 hex（按长度推断）/ algo:hex / SRI（algo-base64）。
pub fn parse_spec(raw: &str) -> Result<Option<Spec>, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Ok(None);
    }
    // SRI: sha256-BASE64
    if let Some(i) = s.find('-') {
        let algo = s[..i].to_ascii_lowercase();
        if valid_algo(&algo) {
            if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(s[i + 1..].trim()) {
                return Ok(Some(Spec { algo, value: hex::encode(bytes) }));
            }
        }
    }
    let (mut algo, mut val) = (String::new(), s);
    if let Some(i) = s.find(':') {
        algo = s[..i].trim().to_ascii_lowercase();
        val = &s[i + 1..];
    }
    let val = val.trim().to_ascii_lowercase();
    if algo.is_empty() {
        algo = infer_algo(val.len())
            .ok_or_else(|| format!("cannot infer checksum algorithm from {raw:?}"))?
            .to_string();
    }
    if !valid_algo(&algo) {
        return Err(format!("unsupported checksum algorithm {algo:?}"));
    }
    if val.len() % 2 != 0 || hex::decode(&val).is_err() {
        return Err(format!("invalid checksum value (not hex): {raw:?}"));
    }
    Ok(Some(Spec { algo, value: val }))
}

pub fn hash_file(path: &str, algo: &str) -> Result<String, String> {
    let file = File::open(path).map_err(|e| format!("open {path}: {e}"))?;
    let mut reader = BufReader::with_capacity(1 << 20, file);
    let mut buf = vec![0u8; 1 << 16];
    macro_rules! digest_loop {
        ($ty:ty) => {{
            let mut hasher = <$ty>::new();
            loop {
                let n = reader.read(&mut buf).map_err(|e| format!("read {path}: {e}"))?;
                if n == 0 {
                    break;
                }
                hasher.update(&buf[..n]);
            }
            hex::encode(hasher.finalize())
        }};
    }
    match algo {
        "md5" => Ok(digest_loop!(Md5)),
        "sha1" => Ok(digest_loop!(Sha1)),
        "sha256" => Ok(digest_loop!(Sha256)),
        "sha512" => Ok(digest_loop!(Sha512)),
        other => Err(format!("unsupported checksum algorithm {other:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn parses_formats() {
        let s = parse_spec("").unwrap();
        assert!(s.is_none());
        let s = parse_spec("sha256:ABCD").unwrap().unwrap();
        assert_eq!(s.algo, "sha256");
        assert_eq!(s.value, "abcd");
        let s = parse_spec("0123456789abcdef0123456789abcdef").unwrap().unwrap();
        assert_eq!(s.algo, "md5");
        let s = parse_spec("sha1-2jmj7l5rSw0yVb/vlWAYkK/YBwk=").unwrap().unwrap();
        assert_eq!(s.algo, "sha1");
        assert_eq!(s.value, "da39a3ee5e6b4b0d3255bfef95601890afd80709"); // sha1(empty)
        assert!(parse_spec("sha256:zz").is_err());
        assert!(parse_spec("sha999:00").is_err());
    }

    #[test]
    fn hashes_empty_file() {
        let dir = std::env::temp_dir().join(format!("dsh-dl-rs-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("empty.bin");
        File::create(&path).unwrap().write_all(b"").unwrap();
        let p = path.to_str().unwrap();
        assert_eq!(hash_file(p, "sha256").unwrap(), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(hash_file(p, "md5").unwrap(), "d41d8cd98f00b204e9800998ecf8427e");
        assert_eq!(hash_file(p, "sha1").unwrap(), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
