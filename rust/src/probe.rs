//! SPDX-License-Identifier: MIT
//! 协议识别 + HTTP(S) 探测（与 Go 内核 DetectProtocol/Probe 语义对齐）。

use reqwest::blocking::Client;
use serde_json::{json, Value};
use std::time::Duration;

fn scheme_of(lower: &str) -> Option<&str> {
    let idx = lower.find("://")?;
    let scheme = &lower[..idx];
    if scheme.is_empty() {
        return None;
    }
    let mut chars = scheme.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '-' || c == '.') {
        return None;
    }
    Some(scheme)
}

fn url_path(lower: &str) -> &str {
    // 取 host 之后、? / # 之前的路径（没有路径返回 ""）
    let after = match lower.find("://") {
        Some(i) => &lower[i + 3..],
        None => return "",
    };
    let slash = match after.find('/') {
        Some(i) => &after[i..],
        None => return "",
    };
    let end = slash.find(['?', '#']).unwrap_or(slash.len());
    &slash[..end]
}

/// 协议识别：返回协议名（与 Go 内核一致；无法识别返回 ""）。
pub fn protocol_of(raw: &str) -> &'static str {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.starts_with("magnet:") {
        return "magnet";
    }
    if lower.starts_with("ed2k://") {
        return "ed2k";
    }
    if lower.starts_with("file://") {
        return "file";
    }
    if let Some(scheme) = scheme_of(&lower) {
        match scheme {
            "http" | "https" => {
                let path = url_path(&lower);
                if path.ends_with(".m3u8") {
                    return "hls";
                }
                if path.ends_with(".mpd") {
                    return "dash";
                }
                if path.ends_with(".torrent") {
                    return "torrent";
                }
                if path.ends_with(".meta4") || path.ends_with(".metalink") {
                    return "metalink";
                }
                return if scheme == "https" { "https" } else { "http" };
            }
            "ftp" => return "ftp",
            "ftps" => return "ftps",
            "sftp" => return "sftp",
            _ => {}
        }
    }
    // 无 scheme 或未知 scheme：按扩展名猜
    let base = lower.split(['?', '#']).next().unwrap_or("");
    if base.ends_with(".torrent") {
        "torrent"
    } else if base.ends_with(".m3u8") {
        "hls"
    } else if base.ends_with(".mpd") {
        "dash"
    } else if base.ends_with(".meta4") || base.ends_with(".metalink") {
        "metalink"
    } else {
        ""
    }
}

pub fn protocol_meta(proto: &str) -> (bool, &'static str) {
    match proto {
        "http" => (true, "HTTP/1.1 + HTTP/2（分片、续传、限速、校验）"),
        "https" => (true, "同 HTTP"),
        "ftp" => (true, "FTP（单连接 + REST 续传）"),
        "ftps" => (true, "FTP over explicit TLS"),
        "sftp" => (true, "SFTP（ssh 密码或 ?key= 私钥）"),
        "metalink" => (true, "Metalink 4（.meta4：镜像 + 校验）"),
        "hls" => (true, "HLS VOD（m3u8，AES-128，分片并发+拼接）"),
        "dash" => (true, "DASH VOD（mpd，SegmentTemplate/SegmentList）"),
        "torrent" => (true, "BitTorrent（.torrent）"),
        "magnet" => (true, "magnet 链接（DHT/tracker）"),
        "ed2k" => (true, "ED2K（eMule 网络：server + KAD）"),
        "file" => (false, "本地文件暂不处理"),
        _ => (false, "未知协议"),
    }
}

fn header_str(headers: &reqwest::header::HeaderMap, name: &str) -> String {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string()
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                    continue;
                }
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

fn filename_from_disposition(disposition: &str) -> String {
    if disposition.is_empty() {
        return String::new();
    }
    // filename*=UTF-8''xxx 优先
    for part in disposition.split(';') {
        let part = part.trim();
        if let Some(rest) = part.strip_prefix("filename*=") {
            let rest = rest.trim().trim_matches('"');
            if let Some(pos) = rest.find("''") {
                return percent_decode(&rest[pos + 2..]);
            }
            return rest.to_string();
        }
    }
    for part in disposition.split(';') {
        let part = part.trim();
        if let Some(rest) = part.strip_prefix("filename=") {
            return rest.trim().trim_matches('"').to_string();
        }
    }
    String::new()
}

fn parse_content_range_total(value: &str) -> Option<u64> {
    // bytes 0-0/12345
    let slash = value.rfind('/')?;
    let total = value[slash + 1..].trim();
    if total == "*" {
        return None;
    }
    total.parse::<u64>().ok()
}

/// HTTP(S) 探测：Range: bytes=0-0，返回大小 / Range 支持 / ETag / Last-Modified / 文件名。
pub fn probe_http(
    url: &str,
    headers: &[(String, String)],
    user_agent: Option<&str>,
) -> Result<Value, String> {
    let client = Client::builder()
        .timeout(Duration::from_secs(30))
        .connect_timeout(Duration::from_secs(15))
        .user_agent(user_agent.unwrap_or("dsh-dl-rs/0.1"))
        .build()
        .map_err(|e| format!("http client: {e}"))?;
    let mut req = client.get(url).header("Range", "bytes=0-0").header("Accept-Encoding", "identity");
    for (k, v) in headers {
        req = req.header(k, v);
    }
    let resp = req.send().map_err(|e| format!("{e}"))?;
    let status = resp.status();
    let final_url = resp.url().to_string();
    let hdrs = resp.headers().clone();
    let mut out = json!({
        "etag": header_str(&hdrs, "etag"),
        "lastModified": header_str(&hdrs, "last-modified"),
        "fileName": filename_from_disposition(&header_str(&hdrs, "content-disposition")),
        "finalUrl": final_url,
    });
    let obj = out.as_object_mut().unwrap();
    match status.as_u16() {
        206 => {
            let total = parse_content_range_total(&header_str(&hdrs, "content-range")).unwrap_or(0);
            obj.insert("supportsRange".into(), json!(true));
            obj.insert("total".into(), json!(total));
        }
        200 => {
            let total = header_str(&hdrs, "content-length").parse::<u64>().unwrap_or(0);
            obj.insert("supportsRange".into(), json!(false));
            obj.insert("total".into(), json!(total));
        }
        416 => {
            obj.insert("supportsRange".into(), json!(false));
            obj.insert("total".into(), json!(0));
        }
        _ => return Err(format!("http status {}", status.as_u16())),
    }
    Ok(out)
}

/// probe 子命令：返回 (json, exit_ok)。
pub fn run_probe(url: &str, headers: &[(String, String)], user_agent: Option<&str>) -> (Value, bool) {
    let proto = protocol_of(url);
    let (implemented, note) = protocol_meta(proto);
    let mut out = json!({
        "url": url,
        "protocol": proto,
        "implemented": implemented,
        "note": note,
        "probedBy": "rust",
    });
    if !implemented {
        // 未实现的协议（file:// 等）返回非 0，避免 ok=true 的语义误导
        return (out, false);
    }
    let is_http = proto == "http" || proto == "https";
    if !is_http {
        // 其它协议只识别，不做网络探测（与 Go detect 的元数据格式保持一致即可）
        return (out, true);
    }
    match probe_http(url, headers, user_agent) {
        Ok(info) => {
            if let (Some(dst), Some(src)) = (out.as_object_mut(), info.as_object()) {
                for (k, v) in src {
                    dst.insert(k.clone(), v.clone());
                }
            }
            (out, true)
        }
        Err(err) => {
            if let Some(obj) = out.as_object_mut() {
                obj.insert("error".into(), json!(err));
            }
            (out, false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_protocols() {
        assert_eq!(protocol_of("https://x/a.m3u8"), "hls");
        assert_eq!(protocol_of("https://x/a.mpd?x=1"), "dash");
        assert_eq!(protocol_of("https://x/a.torrent"), "torrent");
        assert_eq!(protocol_of("https://x/a.meta4"), "metalink");
        assert_eq!(protocol_of("https://x/f.bin"), "https");
        assert_eq!(protocol_of("http://x/f.bin"), "http");
        assert_eq!(protocol_of("ftp://x/f"), "ftp");
        assert_eq!(protocol_of("sftp://x/f"), "sftp");
        assert_eq!(protocol_of("magnet:?xt=urn:btih:abc"), "magnet");
        assert_eq!(protocol_of("ed2k://|file|a|1|0123456789ABCDEF0123456789ABCDEF|/"), "ed2k");
        assert_eq!(protocol_of("file:///tmp/a"), "file");
        assert_eq!(protocol_of("https://x/a.bin"), "https");
        assert_eq!(protocol_of("something.m3u8"), "hls");
        assert_eq!(protocol_of("https://x/y?q=a.m3u8"), "https");
    }

    #[test]
    fn parses_disposition() {
        assert_eq!(filename_from_disposition("attachment; filename=\"a b.bin\""), "a b.bin");
        assert_eq!(filename_from_disposition("attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.bin"), "中文.bin");
        assert_eq!(filename_from_disposition(""), "");
    }

    #[test]
    fn probes_local_http_server() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = stream.read(&mut buf);
            let body = "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/12345\r\nETag: \"abc\"\r\nLast-Modified: Mon, 01 Jan 2024 00:00:00 GMT\r\nContent-Disposition: attachment; filename=\"hello.bin\"\r\nContent-Length: 1\r\nConnection: close\r\n\r\nx";
            let _ = stream.write_all(body.as_bytes());
        });
        let url = format!("http://{}/x/file.bin", addr);
        let (out, ok) = run_probe(&url, &[], None);
        assert!(ok, "probe failed: {out}");
        assert_eq!(out["protocol"], "http");
        assert_eq!(out["total"], 12345);
        assert_eq!(out["supportsRange"], true);
        assert_eq!(out["etag"], "\"abc\"");
        assert_eq!(out["fileName"], "hello.bin");
        handle.join().unwrap();
    }
}
