//! 流式 DASH fMP4 合并（audio + video）。
//!
//! 背景：Go 侧的纯 Go muxer（mp4ff.DecodeFile）会把整条输入文件读进内存；
//! 两个大文件同时解析会占用大量内存。这里用 Rust 的 mp4 crate 只保存
//! moof/sample 元数据，按 sample 逐个读取并写入输出（每个 sample 在内存中
//! 只存在一份），显著降低峰值内存。

use std::fs::{self, File};
use std::io::{BufReader, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use mp4::{
    AacConfig, AudioObjectType, BoxHeader, BoxType, Bytes, Mp4Config, Mp4Reader, Mp4Sample,
    Mp4Writer, MediaConfig, MoofBox, ReadBox, TrackConfig, TrackType,
};

struct InputTrack {
    track_id: u32,
    config: TrackConfig,
    default_duration: u32,
    default_size: u32,
    default_flags: u32,
}

fn file_size(path: &Path) -> Result<u64, String> {
    fs::metadata(path)
        .map(|m| m.len())
        .map_err(|e| format!("stat {} failed: {e}", path.display()))
}

fn open_reader(path: &Path) -> Result<Mp4Reader<BufReader<File>>, String> {
    let file = File::open(path).map_err(|e| format!("open {} failed: {e}", path.display()))?;
    let size = file_size(path)?;
    let reader = BufReader::new(file);
    Mp4Reader::read_header(reader, size).map_err(|e| format!("parse {} failed: {e}", path.display()))
}

fn find_input_track(path: &Path, want: TrackType) -> Result<InputTrack, String> {
    let reader = open_reader(path)?;
    let tracks = reader.tracks();
    let mut found: Option<(u32, &mp4::Mp4Track)> = None;
    for (id, track) in tracks.iter() {
        if let Ok(tt) = track.track_type() {
            if tt == want {
                found = Some((*id, track));
                break;
            }
        }
    }
    let (track_id, track) = found.ok_or_else(|| format!("{}: no {:?} track", path.display(), want))?;

    let config = match want {
        TrackType::Video => {
            let avc1 = track
                .trak
                .mdia
                .minf
                .stbl
                .stsd
                .avc1
                .as_ref()
                .ok_or_else(|| format!("{}: video is not H.264 (avc1)", path.display()))?;
            let sps = avc1
                .avcc
                .sequence_parameter_sets
                .first()
                .ok_or_else(|| format!("{}: missing SPS", path.display()))?;
            let pps = avc1
                .avcc
                .picture_parameter_sets
                .first()
                .ok_or_else(|| format!("{}: missing PPS", path.display()))?;
            TrackConfig {
                track_type: TrackType::Video,
                timescale: track.timescale(),
                language: track.language().to_string(),
                media_conf: MediaConfig::AvcConfig(mp4::AvcConfig {
                    width: avc1.width,
                    height: avc1.height,
                    seq_param_set: sps.bytes.clone(),
                    pic_param_set: pps.bytes.clone(),
                }),
            }
        }
        TrackType::Audio => {
            let freq = track
                .sample_freq_index()
                .map_err(|e| format!("{}: unsupported audio sample rate: {e}", path.display()))?;
            let chan = track
                .channel_config()
                .map_err(|e| format!("{}: unsupported audio channel config: {e}", path.display()))?;
            TrackConfig {
                track_type: TrackType::Audio,
                timescale: track.timescale(),
                language: track.language().to_string(),
                media_conf: MediaConfig::AacConfig(AacConfig {
                    bitrate: 0,
                    profile: AudioObjectType::AacLowComplexity,
                    freq_index: freq,
                    chan_conf: chan,
                }),
            }
        }
        _ => return Err("unsupported track type".into()),
    };

    let (mut default_duration, mut default_size, mut default_flags) = (0u32, 0u32, 0u32);
    if let Some(mvex) = reader.moov.mvex.as_ref() {
        let trex = &mvex.trex;
        if trex.track_id == track_id || trex.track_id == 0 {
            default_duration = trex.default_sample_duration;
            default_size = trex.default_sample_size;
            default_flags = trex.default_sample_flags;
        }
    }
    Ok(InputTrack {
        track_id,
        config,
        default_duration,
        default_size,
        default_flags,
    })
}

/// 读取某个 input track 的所有 sample，按出现顺序写入 writer 的 output_track_id。
/// 只保留当前 sample 的字节，内存峰值约为单个 sample 大小 + 元数据。
fn stream_track(
    path: &Path,
    input: &InputTrack,
    out_track_id: u32,
    writer: &mut Mp4Writer<BufWriter<File>>,
) -> Result<(), String> {
    let mut file = File::open(path).map_err(|e| format!("open {} failed: {e}", path.display()))?;
    let file_len = file_size(path)?;
    let mut current_time: u64 = 0;
    let mut samples_written: u64 = 0;

    loop {
        let pos = file.stream_position().map_err(|e| e.to_string())?;
        if pos >= file_len {
            break;
        }
        let header = BoxHeader::read(&mut file).map_err(|e| format!("{}: box header: {e}", path.display()))?;
        let box_end = pos
            .checked_add(header.size)
            .ok_or_else(|| format!("{}: box size overflow", path.display()))?;
        match header.name {
            BoxType::MdatBox => {
                // 跳过顶层 mdat（我们按 moof/traf 的绝对偏移读取 sample）
                file.seek(SeekFrom::Start(box_end)).map_err(|e| e.to_string())?;
            }
            BoxType::MoofBox => {
                let moof = MoofBox::read_box(&mut file, header.size)
                    .map_err(|e| format!("{}: parse moof: {e}", path.display()))?;
                // 找紧随其后的 mdat 数据起点（只在 trun 没给 data_offset 时兜底），并记住 moof 之后要跳到的位置
                let mut mdat_data_start: Option<u64> = None;
                let mut after_moof = file.stream_position().map_err(|e| e.to_string())?;
                while after_moof < file_len {
                    let box_start = file.stream_position().map_err(|e| e.to_string())?;
                    let peek = BoxHeader::read(&mut file).map_err(|e| e.to_string())?;
                    let data_pos = file.stream_position().map_err(|e| e.to_string())?;
                    let box_end = box_start
                        .checked_add(peek.size)
                        .ok_or_else(|| "box size overflow".to_string())?;
                    if box_end > file_len || box_end < data_pos {
                        return Err(format!("{}: invalid box size at {}", path.display(), box_start));
                    }
                    if peek.name == BoxType::MdatBox {
                        mdat_data_start = Some(data_pos);
                        after_moof = box_end;
                        break;
                    }
                    if peek.name == BoxType::MoofBox {
                        // 没有 mdat（例如空的 moof）：回到下一个 moof，让外层继续解析
                        after_moof = box_start;
                        break;
                    }
                    // 其它 box（styp/emsg/free 等）：跳过继续找 mdat
                    file.seek(SeekFrom::Start(box_end)).map_err(|e| e.to_string())?;
                    after_moof = box_end;
                }

                let moof_start = pos;
                let mut moof_samples: Vec<(u64, u32, u64, u32, i32, bool)> = Vec::new();
                for traf in moof.trafs.iter() {
                    if traf.tfhd.track_id != input.track_id {
                        continue;
                    }
                    let trun = match traf.trun.as_ref() {
                        Some(t) => t,
                        None => continue,
                    };
                    let base = traf.tfhd.base_data_offset.unwrap_or(moof_start);
                    let data_offset = trun
                        .data_offset
                        .map(|off| {
                            if off >= 0 {
                                Ok(base.saturating_add(off as u64))
                            } else {
                                base.checked_sub(off.unsigned_abs() as u64)
                                    .ok_or_else(|| format!("{}: negative data_offset", path.display()))
                            }
                        })
                        .transpose()?;
                    let mut next_offset = data_offset.unwrap_or_else(|| mdat_data_start.unwrap_or(base));
                    let count = trun.sample_count as usize;
                    let mut base_time: u64 = traf
                        .tfdt
                        .as_ref()
                        .map(|t| t.base_media_decode_time as u64)
                        .unwrap_or(current_time);
                    for i in 0..count {
                        let size = trun
                            .sample_sizes
                            .get(i)
                            .copied()
                            .or(traf.tfhd.default_sample_size)
                            .or(if input.default_size > 0 { Some(input.default_size) } else { None })
                            .ok_or_else(|| format!("{}: missing sample size", path.display()))?;
                        let dur = trun
                            .sample_durations
                            .get(i)
                            .copied()
                            .or(traf.tfhd.default_sample_duration)
                            .or(if input.default_duration > 0 { Some(input.default_duration) } else { None })
                            .unwrap_or(0);
                        let flags = trun
                            .sample_flags
                            .get(i)
                            .copied()
                            .or(if i == 0 { trun.first_sample_flags } else { None })
                            .or(traf.tfhd.default_sample_flags)
                            .or(if input.default_flags > 0 { Some(input.default_flags) } else { None })
                            .unwrap_or(0);
                        let is_sync = (flags & 0x0001_0000) == 0 || input.config.track_type == TrackType::Audio;
                        let cts = trun.sample_cts.get(i).copied().unwrap_or(0) as i32;
                        moof_samples.push((next_offset, size, base_time, dur, cts, is_sync));
                        next_offset = next_offset
                            .checked_add(size as u64)
                            .ok_or_else(|| "sample offset overflow".to_string())?;
                        base_time = base_time.saturating_add(dur as u64);
                    }
                    current_time = base_time;
                }
                // 当前 moof 的 sample 按读取顺序写入（不把 mdat 数据留在内存）
                for (off, size, start_time, dur, cts, is_sync) in moof_samples {
                    if size == 0 || size as usize > 64 << 20 {
                        return Err(format!("{}: invalid sample size {}", path.display(), size));
                    }
                    file.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
                    let mut buf = vec![0u8; size as usize];
                    file.read_exact(&mut buf).map_err(|e| format!("{}: read sample: {e}", path.display()))?;
                    let sample = Mp4Sample {
                        start_time,
                        duration: dur,
                        rendering_offset: cts,
                        is_sync,
                        bytes: Bytes::from(buf),
                    };
                    writer
                        .write_sample(out_track_id, &sample)
                        .map_err(|e| format!("write sample: {e}"))?;
                    samples_written += 1;
                }
                // 跳过 file seek 后半段：上面逐 sample seek 后位置不固定，这里直接跳到 moof 后的位置继续
                // 但 mdat 已经被我们 seek 读取过；下一轮从 moof 之后的 mdat 结束位置继续。
                file.seek(SeekFrom::Start(after_moof)).map_err(|e| e.to_string())?;
            }
            _ => {
                file.seek(SeekFrom::Start(box_end)).map_err(|e| e.to_string())?;
            }
        }
    }
    if samples_written == 0 {
        return Err(format!("{}: no samples found for track {}", path.display(), input.track_id));
    }
    Ok(())
}

fn tmp_path(out: &Path) -> PathBuf {
    let mut s = out.as_os_str().to_os_string();
    s.push(".tmp");
    PathBuf::from(s)
}

/// 合并 video + audio 两条 fragmented MP4 轨道为单个 progressive MP4。
/// 只支持 H.264 视频 + AAC 音频（其它编码返回错误，由调用方回退 Go/ffmpeg）。
pub fn mux_dash(video: &str, audio: &str, out: &str) -> Result<(), String> {
    let vpath = Path::new(video);
    let apath = Path::new(audio);
    let opath = Path::new(out);
    let mut input_v = find_input_track(vpath, TrackType::Video)?;
    let mut input_a = find_input_track(apath, TrackType::Audio)?;
    // 调换不必要：video 先写 track1，audio 写 track2
    let _ = &mut input_v;
    let _ = &mut input_a;

    let tmp = tmp_path(opath);
    let _ = fs::remove_file(&tmp);
    let out_file = File::create(&tmp).map_err(|e| format!("create {} failed: {e}", tmp.display()))?;
    let writer_buf = BufWriter::new(out_file);
    let cfg = Mp4Config {
        major_brand: "isom".parse().map_err(|e: mp4::Error| e.to_string())?,
        minor_version: 512,
        compatible_brands: vec![
            "isom".parse().map_err(|e: mp4::Error| e.to_string())?,
            "iso2".parse().map_err(|e: mp4::Error| e.to_string())?,
            "avc1".parse().map_err(|e: mp4::Error| e.to_string())?,
            "mp41".parse().map_err(|e: mp4::Error| e.to_string())?,
        ],
        timescale: 1000,
    };
    let mut writer = Mp4Writer::write_start(writer_buf, &cfg).map_err(|e| format!("write_start: {e}"))?;
    writer
        .add_track(&input_v.config)
        .map_err(|e| format!("add video track: {e}"))?;
    writer
        .add_track(&input_a.config)
        .map_err(|e| format!("add audio track: {e}"))?;

    let result = (|| -> Result<(), String> {
        stream_track(vpath, &input_v, 1, &mut writer)?;
        stream_track(apath, &input_a, 2, &mut writer)?;
        writer.write_end().map_err(|e| format!("write_end: {e}"))?;
        let mut inner = writer.into_writer();
        inner.flush().map_err(|e| format!("flush: {e}"))?;
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_file(&tmp);
        return Err(err);
    }
    if opath.exists() {
        let _ = fs::remove_file(opath);
    }
    fs::rename(&tmp, opath).map_err(|e| format!("rename {} -> {}: {e}", tmp.display(), opath.display()))?;
    Ok(())
}

pub fn cmd_mux(args: &[String]) -> Result<(), String> {
    if args.len() != 3 {
        return Err("usage: dsh-dl-rs mux <video> <audio> <out>".into());
    }
    mux_dash(&args[0], &args[1], &args[2])
}
