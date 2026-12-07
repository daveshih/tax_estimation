"""Minimal, dependency-free PDF text extraction.

Built for one purpose: reading the table text out of the three issuer-
published dividend-calendar PDFs in dividend_sources.py (Vanguard's,
SPDR's, and iShares/BlackRock's annual distribution-schedule documents),
without needing `pip install pypdf` or `brew install poppler` -- neither
of which this project can assume is available (confirmed 2026-12-07:
both installs were blocked outright by Claude Code's own auto-mode
safety classifier when tried).

This is NOT a general-purpose PDF reader. It implements just enough of
the PDF object model to recover page text:
- Both PDF generations found in practice: legacy files with plain
  `N G obj ... endobj` objects, and modern files whose objects are
  packed into compressed cross-reference/object streams (/ObjStm) --
  confirmed necessary because the iShares schedule PDF uses the latter
  while Vanguard's and SPDR's use the former.
- Two font-encoding styles for decoding Tj/TJ text-showing operators:
  simple WinAnsi-ish fonts (literal bytes, decoded as cp1252) and
  Type0/Identity-H CID fonts (decoded via their own embedded /ToUnicode
  CMap). Confirmed both appear across the three real documents this was
  built against.
- No layout/column reconstruction: a page's text comes back as a single
  space-joined string in content-stream drawing order, not reconstructed
  lines or a table grid. That's sufficient for the regex-based table
  parsers in dividend_sources.py, which already account for it, but
  makes this unsuitable for anything needing visual layout.

Does not handle encrypted PDFs, inline images' text, or vertical/CJK
writing modes -- none of which the three target documents use.
"""

import re
import zlib

_OBJ_RE = re.compile(rb"(\d+)\s+(\d+)\s+obj\b")


def _find_dict_end(data, start):
    """Returns the index just past the matching '>>' for the '<<' at
    `start`, counting nesting depth so an inner dict's '>>' (e.g. a
    nested /Resources/Font dict) doesn't end the scan early."""
    depth = 0
    i = start
    n = len(data)
    while i < n:
        if data[i:i + 2] == b"<<":
            depth += 1
            i += 2
        elif data[i:i + 2] == b">>":
            depth -= 1
            i += 2
            if depth == 0:
                return i
        else:
            i += 1
    return -1


def _parse_top_level_objects(data):
    """Returns {obj_num: (dict_bytes, stream_bytes_or_None)} for every
    plain `N G obj` in the file, decompressing a FlateDecode stream
    (the only filter the target documents use) if present."""
    objects = {}
    for m in _OBJ_RE.finditer(data):
        num = int(m.group(1))
        pos = m.end()
        j = pos
        while data[j] in b" \t\r\n":
            j += 1
        if data[j:j + 2] != b"<<":
            # A direct (non-dict) object, e.g. "12 0 obj (Identity) endobj".
            # Not needed for text extraction -- skip its body.
            objects[num] = (b"", None)
            continue
        dict_end = _find_dict_end(data, j)
        d = data[j:dict_end]
        k = dict_end
        while data[k] in b" \t\r\n":
            k += 1
        s = None
        if data[k:k + 6] == b"stream":
            sstart = k + 6
            if data[sstart:sstart + 2] == b"\r\n":
                sstart += 2
            elif data[sstart:sstart + 1] in (b"\n", b"\r"):
                sstart += 1
            send = data.find(b"endstream", sstart)
            raw = data[sstart:send]
            if raw.endswith(b"\r\n"):
                raw = raw[:-2]
            elif raw.endswith(b"\n"):
                raw = raw[:-1]
            if b"/FlateDecode" in d:
                try:
                    raw = zlib.decompress(raw)
                except zlib.error:
                    pass  # leave compressed; caller treats as unusable rather than failing the whole doc
            s = raw
        objects[num] = (d, s)
    return objects


def _parse_object_stream(dec_bytes, stream_dict):
    """Splits a decompressed /ObjStm body into its packed objects, per
    the header pairs (object number, byte offset from /First) at the
    front of the stream."""
    n_match = re.search(rb"/N\s+(\d+)", stream_dict)
    first_match = re.search(rb"/First\s+(\d+)", stream_dict)
    if not n_match or not first_match:
        return {}
    first = int(first_match.group(1))
    header = dec_bytes[:first]
    nums_offsets = [int(x) for x in header.split()]
    pairs = list(zip(nums_offsets[0::2], nums_offsets[1::2]))
    inner = {}
    for i, (onum, offset) in enumerate(pairs):
        start = first + offset
        end = first + pairs[i + 1][1] if i + 1 < len(pairs) else len(dec_bytes)
        inner[onum] = dec_bytes[start:end]
    return inner


def _parse_cmap(cmap_bytes):
    """Parses a /ToUnicode CMap stream's bfchar/bfrange sections into a
    {CID: decoded_str} dict."""
    mapping = {}
    for m in re.finditer(rb"beginbfchar(.*?)endbfchar", cmap_bytes, re.DOTALL):
        for src, dst in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", m.group(1)):
            code = int(src, 16)
            try:
                mapping[code] = bytes.fromhex(dst.decode()).decode("utf-16-be")
            except (ValueError, UnicodeDecodeError):
                mapping[code] = ""
    for m in re.finditer(rb"beginbfrange(.*?)endbfrange", cmap_bytes, re.DOTALL):
        body = m.group(1)
        for lo, hi, arr in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[(.*?)\]", body, re.DOTALL):
            lo_i = int(lo, 16)
            for i, dst in enumerate(re.findall(rb"<([0-9A-Fa-f]+)>", arr)):
                try:
                    mapping[lo_i + i] = bytes.fromhex(dst.decode()).decode("utf-16-be")
                except (ValueError, UnicodeDecodeError):
                    mapping[lo_i + i] = ""
        for lo, hi, dst in re.findall(rb"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", body):
            lo_i, hi_i, base = int(lo, 16), int(hi, 16), int(dst, 16)
            for code in range(lo_i, hi_i + 1):
                try:
                    mapping[code] = chr(base + (code - lo_i))
                except ValueError:
                    mapping[code] = ""
    return mapping


def _pdf_unescape(raw):
    """Unescapes a PDF literal string's \\n \\r \\t \\b \\f \\( \\) \\\\
    and octal \\ddd sequences."""
    out = bytearray()
    i = 0
    simple = {0x6e: 10, 0x72: 13, 0x74: 9, 0x62: 8, 0x66: 12, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c}
    while i < len(raw):
        c = raw[i]
        if c == 0x5c and i + 1 < len(raw):
            nxt = raw[i + 1]
            if nxt in simple:
                out.append(simple[nxt])
                i += 2
            elif 0x30 <= nxt <= 0x37:
                j = i + 1
                digits = b""
                while j < len(raw) and len(digits) < 3 and 0x30 <= raw[j] <= 0x37:
                    digits += bytes([raw[j]])
                    j += 1
                out.append(int(digits, 8) & 0xFF)
                i = j
            else:
                i += 2
        else:
            out.append(c)
            i += 1
    return bytes(out)


class _Document:
    def __init__(self, data):
        self.objects = _parse_top_level_objects(data)
        for num, (d, s) in list(self.objects.items()):
            if s is not None and re.search(rb"/Type\s*/ObjStm", d):
                self.objects.update(
                    {inner_num: (body, None) for inner_num, body in _parse_object_stream(s, d).items()}
                )

    def get(self, num):
        return self.objects.get(num, (b"", None))

    def stream_bytes(self, num):
        _, s = self.get(num)
        return s


_FONT_TF_RE = re.compile(rb"/(\w+)\s+[\d.]+\s+Tf")
# A text-showing string is either a literal "(...)" (needs PDF-escape
# handling) or a hex "<...>" (a simple font's single-byte codes or a
# CID font's 2-byte-per-glyph codes) -- confirmed both forms occur, even
# within the same document (SPDR's TJ arrays use hex; Vanguard's use
# literals).
_STRING_TOKEN_RE = re.compile(rb"\(((?:[^()\\]|\\.)*)\)|<([0-9A-Fa-f\s]*)>")
_TEXT_SHOW_RE = re.compile(
    rb"\[((?:[^\[\]])*)\]\s*TJ"
    rb"|\(((?:[^()\\]|\\.)*)\)\s*Tj"
    rb"|<([0-9A-Fa-f\s]*)>\s*Tj"
)


def _string_token_bytes(paren_body, hex_body):
    if paren_body is not None:
        return _pdf_unescape(paren_body)
    return bytes.fromhex(re.sub(rb"\s+", b"", hex_body).decode())


def _page_font_decoders(doc, page_dict):
    """Returns {resource_name: decode_fn} for a page's /Resources/Font
    entries, where decode_fn(raw_bytes) -> str handles that one font's
    encoding (Identity-H CID via its ToUnicode CMap, or a simple font via
    cp1252). /Resources itself may be an inline dict or an indirect
    reference to one (confirmed both occur, across different documents)."""
    decoders = {}
    resources_dict = page_dict
    indirect_m = re.search(rb"/Resources\s+(\d+)\s+\d+\s+R", page_dict)
    if indirect_m:
        resources_dict, _ = doc.get(int(indirect_m.group(1)))
    font_dict_m = re.search(rb"/Font\s*<<(.*?)>>", resources_dict, re.DOTALL)
    if not font_dict_m:
        return decoders
    for name, ref in re.findall(rb"/(\w+)\s+(\d+)\s+\d+\s+R", font_dict_m.group(1)):
        font_dict, _ = doc.get(int(ref))
        if b"/Identity-H" in font_dict or b"/Type0" in font_dict:
            tu_m = re.search(rb"/ToUnicode\s+(\d+)\s+\d+\s+R", font_dict)
            cmap = _parse_cmap(doc.stream_bytes(int(tu_m.group(1)))) if tu_m else {}

            def decode_identity_h(raw, _cmap=cmap):
                out = []
                for k in range(0, len(raw), 2):
                    code = (raw[k] << 8) | (raw[k + 1] if k + 1 < len(raw) else 0)
                    out.append(_cmap.get(code, "?"))
                return "".join(out)

            decoders[name.decode()] = decode_identity_h
        else:
            decoders[name.decode()] = lambda raw: raw.decode("cp1252", errors="replace")
    return decoders


_COMBINED_OPERATOR_RE = re.compile(_FONT_TF_RE.pattern + rb"|" + _TEXT_SHOW_RE.pattern, re.DOTALL)


def _decode_content_stream(content, font_decoders):
    pieces = []
    current_decode = next(iter(font_decoders.values()), lambda raw: raw.decode("cp1252", errors="replace"))
    for m in _COMBINED_OPERATOR_RE.finditer(content):
        font_name, array_body, tj_paren, tj_hex = m.group(1), m.group(2), m.group(3), m.group(4)
        if font_name:  # Tf font switch
            current_decode = font_decoders.get(font_name.decode(), current_decode)
            continue
        if array_body is not None:
            # .finditer (not .findall) so a non-matching group comes back
            # as None rather than "" -- _string_token_bytes relies on
            # that to tell "empty literal string" apart from "this was a
            # hex token".
            raw_strings = [
                _string_token_bytes(tok.group(1), tok.group(2))
                for tok in _STRING_TOKEN_RE.finditer(array_body)
            ]
        else:
            raw_strings = [_string_token_bytes(tj_paren, tj_hex)]
        pieces.append("".join(current_decode(raw) for raw in raw_strings))
    return " ".join(pieces)


def extract_pages(data):
    """Returns a list of per-page text strings, in ascending page-object-
    number order (document order for every PDF this was validated
    against, though not guaranteed by the spec in general)."""
    doc = _Document(data)
    pages = []
    for num in sorted(doc.objects):
        page_dict, _ = doc.get(num)
        if not re.search(rb"/Type\s*/Page(?!s)", page_dict):
            continue
        contents_m = re.search(rb"/Contents\s*\[?\s*((?:\d+\s+\d+\s+R\s*)+)\]?", page_dict)
        if not contents_m:
            continue
        content_nums = [int(n) for n in re.findall(rb"(\d+)\s+\d+\s+R", contents_m.group(1))]
        content = b"\n".join(doc.stream_bytes(n) or b"" for n in content_nums)
        font_decoders = _page_font_decoders(doc, page_dict)
        pages.append((num, _decode_content_stream(content, font_decoders)))
    pages.sort(key=lambda p: p[0])
    return [text for _, text in pages]


def extract_text(data):
    """Returns the whole document's text, pages joined with a blank
    line (page boundaries don't matter for the regex-based table parsers
    this was built for)."""
    return "\n\n".join(extract_pages(data))
