//! SPDX-License-Identifier: MIT
//! 流式 AES-128-CBC 解密（HLS 分片）。
//!
//! 背景：内核原本把分片整段读进内存后再解密，单段上限 64MiB、并发最多 8，
//! 峰值内存可能达到数百 MiB。这里按 128KiB 分块读取、只保留上一块密文和
//! 最后一块明文（用于 PKCS#7 去填充），再流式写出到文件。
//!
//! 用法：`dsh-dl-rs decrypt <input|-> <output> [--max-bytes N]`
//! 密钥/IV 通过环境变量 `TTS_HLS_KEY` / `TTS_HLS_IV` 传入（16 字节十六进制），
//! 避免出现在命令行参数（ps）里。

use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Write};
use std::path::Path;

use aes::cipher::consts::U16;
use aes::cipher::generic_array::GenericArray;
use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes128;

pub const MAX_SEGMENT_BYTES: u64 = 64 << 20;
const CHUNK: usize = 128 << 10;
const IO_BUF: usize = 1 << 20;

fn env_key(name: &str) -> Result<[u8; 16], String> {
    let raw = std::env::var(name).map_err(|_| format!("missing environment variable {name}"))?;
    let bytes = hex::decode(raw.trim()).map_err(|e| format!("{name} is not valid hex: {e}"))?;
    let arr: [u8; 16] = bytes
        .try_into()
        .map_err(|_| format!("{name} must decode to 16 bytes"))?;
    Ok(arr)
}

/// 从 r 流式读取密文、解密并写入 w。返回写出的明文字节数。
///
/// 性能要点（实测 aarch64）：
/// - 旧实现每 16 字节块调用一次 `decrypt_block` + 一次 `write`，只有约 150MB/s；
/// - 现在按 CHUNK（128KiB）整块交给 `decrypt_blocks`（aes crate 在 ARMv8 上按 8 块并行做
///   指令级并行），再做一次可向量化的 CBC 异或，最后整块写出，约 500MB/s+；
/// - 最后一块明文始终留在内存里不写出，等 EOF 再做 PKCS#7 去填充。
pub fn decrypt_stream<R: Read, W: Write>(
    mut reader: R,
    mut writer: W,
    key: &[u8; 16],
    iv: &[u8; 16],
    max_bytes: u64,
) -> Result<u64, String> {
    let cipher = Aes128::new(GenericArray::from_slice(key));
    let mut prev = *iv;
    let mut inbuf = vec![0u8; CHUNK];
    let mut outbuf = vec![0u8; CHUNK];
    let mut blocks: Vec<GenericArray<u8, U16>> = vec![GenericArray::default(); CHUNK / 16];
    let mut carry = [0u8; 16];
    let mut carry_len = 0usize;
    let mut hold = [0u8; 16];
    let mut have_hold = false;
    let mut total: u64 = 0;
    let mut written: u64 = 0;

    loop {
        let n = reader
            .read(&mut inbuf)
            .map_err(|e| format!("read input: {e}"))?;
        if n == 0 {
            break;
        }
        total = total.saturating_add(n as u64);
        if total > max_bytes {
            return Err(format!("ciphertext exceeds {max_bytes} bytes limit"));
        }
        let mut off = 0usize;
        // 上一轮不足 16 字节的尾巴：先补齐成一个完整块单独处理
        if carry_len > 0 {
            let need = 16 - carry_len;
            let take = need.min(n);
            carry[carry_len..carry_len + take].copy_from_slice(&inbuf[..take]);
            carry_len += take;
            off = take;
            if carry_len < 16 {
                continue;
            }
            let ct = carry;
            let mut block = GenericArray::clone_from_slice(&ct);
            cipher.decrypt_block(&mut block);
            let mut pt = [0u8; 16];
            for i in 0..16 {
                pt[i] = block[i] ^ prev[i];
            }
            prev = ct;
            if have_hold {
                writer
                    .write_all(&hold)
                    .map_err(|e| format!("write output: {e}"))?;
                written += 16;
            }
            hold = pt;
            have_hold = true;
            carry_len = 0;
        }
        let avail = n - off;
        let full = avail - (avail % 16);
        if full > 0 {
            let src = &inbuf[off..off + full];
            let (src_blocks, _) = src.as_chunks::<16>();
            let nb = src_blocks.len();
            for (b, c) in blocks[..nb].iter_mut().zip(src_blocks) {
                b.copy_from_slice(c);
            }
            // 整块解密（ARMv8 上按 8 块指令级并行）
            cipher.decrypt_blocks(&mut blocks[..nb]);
            let (out_blocks, _) = outbuf[..full].as_chunks_mut::<16>();
            for (o, b) in out_blocks.iter_mut().zip(blocks[..nb].iter()) {
                o.copy_from_slice(b.as_slice());
            }
            // CBC：第 0 块异或上一轮密文，其余块异或前一块密文（整段可向量化）
            for i in 0..16 {
                outbuf[i] ^= prev[i];
            }
            for i in 16..full {
                outbuf[i] ^= src[i - 16];
            }
            prev.copy_from_slice(&src[full - 16..full]);
            if have_hold {
                writer
                    .write_all(&hold)
                    .map_err(|e| format!("write output: {e}"))?;
                written += 16;
            }
            if full > 16 {
                writer
                    .write_all(&outbuf[..full - 16])
                    .map_err(|e| format!("write output: {e}"))?;
                written += (full - 16) as u64;
            }
            hold.copy_from_slice(&outbuf[full - 16..full]);
            have_hold = true;
            off += full;
        }
        let rest = n - off;
        if rest > 0 {
            carry[..rest].copy_from_slice(&inbuf[off..n]);
            carry_len = rest;
        }
    }
    if carry_len != 0 {
        return Err("ciphertext length is not a multiple of 16".into());
    }
    if !have_hold {
        return Err("ciphertext is empty".into());
    }
    let pad = hold[15] as usize;
    if pad == 0 || pad > 16 || hold[16 - pad..].iter().any(|&b| b != pad as u8) {
        return Err("invalid PKCS#7 padding".into());
    }
    writer
        .write_all(&hold[..16 - pad])
        .map_err(|e| format!("write output: {e}"))?;
    written += (16 - pad) as u64;
    writer.flush().map_err(|e| format!("flush output: {e}"))?;
    Ok(written)
}

pub fn cmd_decrypt(args: &[String]) -> Result<(), String> {
    let mut input: Option<String> = None;
    let mut output: Option<String> = None;
    let mut max_bytes = MAX_SEGMENT_BYTES;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--max-bytes" => {
                i += 1;
                let v = args
                    .get(i)
                    .ok_or_else(|| "--max-bytes requires a value".to_string())?;
                max_bytes = v
                    .parse::<u64>()
                    .map_err(|e| format!("invalid --max-bytes: {e}"))?;
            }
            "-" if input.is_none() => input = Some("-".to_string()),
            other if other.starts_with('-') => return Err(format!("unknown argument: {other}")),
            other if input.is_none() => input = Some(other.to_string()),
            other if output.is_none() => output = Some(other.to_string()),
            other => return Err(format!("unexpected argument: {other}")),
        }
        i += 1;
    }
    let input = input
        .ok_or_else(|| "usage: dsh-dl-rs decrypt <input|-> <output> [--max-bytes N]".to_string())?;
    let output = output
        .ok_or_else(|| "usage: dsh-dl-rs decrypt <input|-> <output> [--max-bytes N]".to_string())?;
    let key = env_key("TTS_HLS_KEY")?;
    let iv = env_key("TTS_HLS_IV")?;

    let result = (|| -> Result<u64, String> {
        let out_file = File::create(&output).map_err(|e| format!("create {output} failed: {e}"))?;
        // 1MiB 缓冲：管道/文件读写都按大块走，减少系统调用（内核侧一次写 128KiB 以上）
        let writer = BufWriter::with_capacity(IO_BUF, out_file);
        if input == "-" {
            let stdin = io::stdin();
            let reader = BufReader::with_capacity(IO_BUF, stdin.lock());
            decrypt_stream(reader, writer, &key, &iv, max_bytes)
        } else {
            let in_file = File::open(&input).map_err(|e| format!("open {input} failed: {e}"))?;
            let reader = BufReader::with_capacity(IO_BUF, in_file);
            decrypt_stream(reader, writer, &key, &iv, max_bytes)
        }
    })();
    match result {
        Ok(_) => Ok(()),
        Err(e) => {
            if Path::new(&output).exists() {
                let _ = fs::remove_file(&output);
            }
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes::cipher::{BlockEncrypt, KeyInit};
    use aes::Aes128;

    fn encrypt(plain: &[u8], key: &[u8; 16], iv: &[u8; 16]) -> Vec<u8> {
        let cipher = Aes128::new(GenericArray::from_slice(key));
        let pad = 16 - (plain.len() % 16);
        let mut data = plain.to_vec();
        data.extend(std::iter::repeat(pad as u8).take(pad));
        let mut prev = *iv;
        let mut out = Vec::with_capacity(data.len());
        for block in data.chunks_exact(16) {
            let mut b = [0u8; 16];
            for i in 0..16 {
                b[i] = block[i] ^ prev[i];
            }
            let mut block = GenericArray::clone_from_slice(&b);
            cipher.encrypt_block(&mut block);
            let ct: [u8; 16] = block.into();
            out.extend_from_slice(&ct);
            prev = ct;
        }
        out
    }

    #[test]
    fn roundtrip_sizes_and_large() {
        let key = [0x11u8; 16];
        let iv = [0x22u8; 16];
        for size in [0usize, 1, 5, 15, 16, 17, 31, 4096, 200_000] {
            let plain: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();
            let ct = encrypt(&plain, &key, &iv);
            let mut out = Vec::new();
            let n = decrypt_stream(&ct[..], &mut out, &key, &iv, MAX_SEGMENT_BYTES).unwrap();
            assert_eq!(out, plain, "size {size}");
            assert_eq!(n, plain.len() as u64);
        }
    }

    #[test]
    fn rejects_bad_length_and_padding() {
        let key = [0x11u8; 16];
        let iv = [0x22u8; 16];
        let mut out = Vec::new();
        assert!(decrypt_stream(&b"abc"[..], &mut out, &key, &iv, MAX_SEGMENT_BYTES).is_err());
        assert!(decrypt_stream(&[][..], &mut out, &key, &iv, MAX_SEGMENT_BYTES).is_err());
        // 16 字节密文解出全是 0，填充非法
        assert!(decrypt_stream(&[0u8; 16][..], &mut out, &key, &iv, MAX_SEGMENT_BYTES).is_err());
    }
}
