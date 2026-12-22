"""Inspect a Studio PSD: python tools/verify-psd.py FILE.psd [--compare]."""

import argparse
import json
import struct
import sys


def expect(condition, message):
    if not condition:
        raise ValueError(message)


def read(stream, size):
    data = stream.read(size)
    expect(len(data) == size, "truncated PSD")
    return data


def fields(stream, fmt):
    return struct.unpack(">" + fmt, read(stream, struct.calcsize(">" + fmt)))


def section_end(stream):
    size, = fields(stream, "I")
    return stream.tell() + size


def inspect(stream):
    stream.seek(0, 2)
    file_length = stream.tell()
    stream.seek(0)
    magic, version, reserved, channels, height, width, depth, mode = fields(stream, "4sH6sHIIHH")
    expect(magic == b"8BPS" and version == 1 and not any(reserved), "not a PSD v1 document")
    expect((channels, depth, mode) == (4, 8, 3), "expected RGB/8 with composite alpha")
    expect(0 < width <= 30000 and 0 < height <= 30000, "invalid document dimensions")
    stream.seek(section_end(stream))  # color mode data
    stream.seek(section_end(stream))  # image resources
    mask_end = section_end(stream)
    info_end = section_end(stream)
    count, = fields(stream, "h")
    expect(count < 0 and stream.tell() <= info_end <= mask_end <= file_length, "missing layer records or composite alpha")

    layers = []
    for _ in range(-count):
        top, left, bottom, right, n = fields(stream, "iiiiH")
        expect(right > left and bottom > top and n == 4, "invalid layer bounds or channels")
        info = [fields(stream, "hI") for _ in range(n)]
        expect({channel for channel, _ in info} == {-1, 0, 1, 2}, "missing RGB or alpha layer channel")
        blend, opacity, clipping, flags, reserved = fields(stream, "8sBBBB")
        expect(blend == b"8BIMnorm" and opacity == 255 and clipping == 0 and reserved == 0, "unexpected blending options")
        extra_end = section_end(stream)
        expect(stream.tell() <= extra_end <= info_end, "invalid layer extra data length")
        stream.seek(section_end(stream))  # layer mask
        stream.seek(section_end(stream))  # blending ranges
        legacy_length, = fields(stream, "B")
        read(stream, legacy_length + (-(legacy_length + 1) % 4))
        name = None
        while stream.tell() < extra_end:
            signature, key, size = fields(stream, "4s4sI")
            end = stream.tell() + size + (size % 2)
            expect(signature == b"8BIM" and end <= extra_end, "invalid layer tag")
            if key == b"luni":
                units, = fields(stream, "I")
                expect(4 + 2 * units == size, "invalid Unicode layer name")
                name = read(stream, units * 2).decode("utf-16-be", errors="replace")
            stream.seek(end)
        expect(name and stream.tell() == extra_end, "missing Unicode layer name")
        layers.append({"name": name, "hidden": bool(flags & 2), "bbox": [left, top, right, bottom], "info": info})

    for layer in layers:
        left, top, right, bottom = layer["bbox"]
        area = (right - left) * (bottom - top)
        layer["planes"] = {}
        for channel, size in layer.pop("info"):
            compression, = fields(stream, "H")
            expect(compression == 0 and size == 2 + area, "unexpected raw channel size")
            layer["planes"][channel] = (stream.tell(), area)
            stream.seek(area, 1)
    expect(info_end - stream.tell() in (0, 1), "invalid layer data length")
    stream.seek(info_end)
    expect(section_end(stream) <= mask_end, "invalid global layer mask")
    stream.seek(mask_end)
    compression, = fields(stream, "H")
    expect(compression == 0 and file_length - stream.tell() == 4 * width * height, "invalid raw composite length")
    return (width, height), layers


def pillow_check(stream, size, layers, compare):
    try:
        from PIL import Image, ImageChops
    except ImportError:
        expect(not compare, "--compare needs Pillow")
        return None, None

    stream.seek(0)
    # Pillow independently decodes the merged raster. Read layer records above
    # instead of relying on Pillow's incomplete Unicode and layer-tile support.
    preview = Image.open(stream)
    preview.load()
    expect(preview.format == "PSD" and preview.size == size and preview.mode == "RGBA", "Pillow composite did not decode as RGBA PSD")
    if not compare:
        return True, None

    canvas = Image.new("RGBA", size)
    for layer in layers:  # PSD order: bottom to top
        if layer["hidden"]:
            continue
        left, top, right, bottom = layer["bbox"]
        data = []
        for channel in (0, 1, 2, -1):
            offset, length = layer["planes"][channel]
            stream.seek(offset)
            data.append(Image.frombytes("L", (right - left, bottom - top), read(stream, length)))
        canvas.alpha_composite(Image.merge("RGBA", data), dest=(left, top))

    # PSD merged RGB is white-matted. Compare in stored color space to avoid
    # amplifying rounding in nearly transparent pixels. Canvas/Pillow round independently.
    expected = Image.new("RGBA", size, "white")
    expected.alpha_composite(canvas)
    expected.putalpha(canvas.getchannel("A"))
    delta = [hi for _, hi in ImageChops.difference(preview, expected).getextrema()]
    expect(max(delta) <= 8, f"recomposition differs from the PSD preview (max RGBA differences: {delta})")
    return True, delta


def main():
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("file", type=argparse.FileType("rb"), help="Studio PSD path; '-' reads binary stdin")
    args.add_argument("--compare", action="store_true", help="recompose visible layers with Pillow and compare the embedded preview")
    options = args.parse_args()
    stream = options.file
    if options.file is sys.stdin.buffer or not stream.seekable():
        from io import BytesIO

        stream = BytesIO(stream.read())
    try:
        with stream:
            size, layers = inspect(stream)
            decoded, delta = pillow_check(stream, size, layers, options.compare)
        for layer in layers:
            del layer["planes"]
        if hasattr(sys.stdout, "reconfigure"):
            sys.stdout.reconfigure(encoding="utf-8")
        print(json.dumps({"size": size, "layers_bottom_to_top": layers, "pillow_preview_ok": decoded, "max_composite_rgba_delta": delta}, ensure_ascii=False, indent=2))
    except (ValueError, OSError, struct.error) as error:
        args.exit(1, f"PSD verification failed: {error}\n")


if __name__ == "__main__":
    main()
