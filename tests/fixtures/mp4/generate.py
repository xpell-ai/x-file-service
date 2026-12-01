"""Regenerate the synthetic MP4 unit-test fixtures using local x264 and Python."""

from pathlib import Path
import re
import struct
import subprocess
import tempfile


def box(name, content):
    return struct.pack(">I4s", 8 + len(content), name.encode("ascii")) + content


def integers(*values):
    return struct.pack(f">{len(values)}I", *values)


def encoded_pictures(width, height):
    luma = width * height
    pictures = b"".join(bytes([gray]) * luma + bytes([128]) * (luma // 2) for gray in (64, 120, 180))
    with tempfile.TemporaryDirectory() as directory:
        target = Path(directory) / "fixture.264"
        subprocess.run([
            "x264", "--log-level", "error", "--demuxer", "raw", "--input-csp", "i420",
            "--input-res", f"{width}x{height}", "--fps", "24", "--profile", "baseline",
            "--bframes", "0", "--keyint", "1", "--aud", "--output", str(target), "-"
        ], input=pictures, check=True)
        return re.split(rb"\x00\x00\x00?\x01", target.read_bytes())[1:]


def write_mp4(filename, width, height, delta):
    nal_units = encoded_pictures(width, height)
    sps = next(nal for nal in nal_units if nal[0] & 31 == 7)
    pps = next(nal for nal in nal_units if nal[0] & 31 == 8)
    samples = [integers(len(nal)) + nal for nal in nal_units if nal[0] & 31 == 5]
    assert len(samples) == 3

    configuration = b"\x01" + sps[1:4] + b"\xff\xe1" + struct.pack(">H", len(sps)) + sps
    configuration += b"\x01" + struct.pack(">H", len(pps)) + pps
    video_entry = bytes(6) + b"\x00\x01" + bytes(16) + struct.pack(">HH", width, height)
    video_entry += integers(0x480000, 0x480000, 0) + b"\x00\x01" + bytes(32) + b"\x00\x18\xff\xff"
    description = box("stsd", integers(0, 1) + box("avc1", video_entry + box("avcC", configuration)))
    file_type = box("ftyp", b"isom" + integers(0) + b"isomavc1")
    time_to_sample = box("stts", integers(0, 1, len(samples), delta))
    sample_size = box("stsz", integers(0, 0, len(samples), *(len(sample) for sample in samples)))
    chunk_offset = box("stco", integers(0, 1, len(file_type) + 8))
    sample_to_chunk = box("stsc", integers(0, 1, 1, len(samples), 1))
    table = box("stbl", description + time_to_sample + sample_size + chunk_offset + sample_to_chunk)
    data_ref = box("dinf", box("dref", integers(0, 1) + box("url ", integers(1))))
    info = box("minf", box("vmhd", integers(1, 0, 0)) + data_ref + table)

    duration = len(samples) * delta
    clock = box("mdhd", integers(0, 0, 0, 24, duration, 0x55c40000))
    handler = box("hdlr", bytes(8) + b"vide" + bytes(13))
    matrix = integers(1 << 16, 0, 0, 0, 1 << 16, 0, 0, 0, 1 << 30)
    track_header = box("tkhd", integers(3, 0, 0, 1, 0, duration) + bytes(16) + matrix +
                       integers(width << 16, height << 16))
    track = box("trak", track_header + box("mdia", clock + handler + info))
    movie_header = box("mvhd", integers(0, 0, 0, 24, duration, 1 << 16, 1 << 24) +
                       bytes(8) + matrix + bytes(24) + integers(2))
    Path(__file__).with_name(filename).write_bytes(file_type + box("mdat", b"".join(samples)) +
                                                  box("moov", movie_header + track))


if __name__ == "__main__":
    write_mp4("supported.mp4", 160, 96, 1)
    write_mp4("wide.mp4", 1936, 96, 1)
    write_mp4("long.mp4", 160, 96, 24 * 41)
