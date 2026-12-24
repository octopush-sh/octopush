//! What an image file says about itself before anyone decodes it (#1890): its
//! format, by its first bytes and never by its name, and the sizes its header
//! declares. A small file can declare a picture of gigabytes, so Review and
//! the Editor read this first and refuse one past their cap.
//!
//! Nothing here decodes, allocates by a number read from the file, or follows
//! an offset without checking it: every read is a bounds-checked `get`.

/// The image formats Review and the Editor show. SVG isn't one: it is text,
/// and stays a text diff.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Format {
    Png,
    Jpeg,
    Gif,
    Webp,
    Avif,
    Heic,
    Bmp,
    Ico,
    Tiff,
}

impl Format {
    /// The type the webview is told, so it never has to guess one.
    pub fn mime(self) -> &'static str {
        match self {
            Self::Png => "image/png",
            Self::Jpeg => "image/jpeg",
            Self::Gif => "image/gif",
            Self::Webp => "image/webp",
            Self::Avif => "image/avif",
            Self::Heic => "image/heic",
            Self::Bmp => "image/bmp",
            Self::Ico => "image/x-icon",
            Self::Tiff => "image/tiff",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Png => "PNG image",
            Self::Jpeg => "JPEG image",
            Self::Gif => "GIF image",
            Self::Webp => "WebP image",
            Self::Avif => "AVIF image",
            Self::Heic => "HEIC image",
            Self::Bmp => "BMP image",
            Self::Ico => "ICO image",
            Self::Tiff => "TIFF image",
        }
    }
}

const PNG: &[u8] = b"\x89PNG\r\n\x1a\n";

/// The image format of a file's first bytes, or `None` when it isn't one.
pub fn format(b: &[u8]) -> Option<Format> {
    if b.starts_with(PNG) {
        return Some(Format::Png);
    }
    if b.starts_with(b"\xff\xd8\xff") {
        return Some(Format::Jpeg);
    }
    if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        return Some(Format::Gif);
    }
    if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        return Some(Format::Webp);
    }
    if [&b"II*\0"[..], b"MM\0*", b"II+\0", b"MM\0+"].iter().any(|m| b.starts_with(m)) {
        return Some(Format::Tiff);
    }
    // "BM" alone starts plenty of things: the size of the header after it is
    // one of the few a bitmap has.
    if b.starts_with(b"BM") && matches!(le32(b, 14), Some(12 | 16 | 40 | 52 | 56 | 64 | 108 | 124)) {
        return Some(Format::Bmp);
    }
    // `00 00 01 00` is as weak: an icon has at least one, and says where. A
    // short read (only the head of a file) may not reach the picture itself.
    if b.starts_with(b"\0\0\x01\0") && le16(b, 4) > Some(0) && b.get(9) == Some(&0) && le32(b, 18) >= Some(22) {
        return Some(Format::Ico);
    }
    if b.get(4..8) == Some(b"ftyp") {
        let end = be32(b, 0)? as usize;
        let brands = b.get(8..end.min(b.len())).unwrap_or_default();
        // The major brand, then (past the minor version) the compatible ones.
        let has = |any: &[&[u8; 4]]| {
            brands.chunks_exact(4).enumerate().any(|(i, c)| i != 1 && any.iter().any(|a| c == a.as_slice()))
        };
        if has(&[b"avif", b"avis"]) {
            return Some(Format::Avif);
        }
        if has(&[b"heic", b"heix", b"heim", b"heis", b"hevc", b"hevx", b"mif1", b"msf1"]) {
            return Some(Format::Heic);
        }
    }
    None
}

/// Every width and height the header declares, the picture's own first: a
/// GIF's screen and largest frame, an icon's pictures (largest first), a TIFF's
/// pages, a HEIC's or AVIF's item sizes (largest first: the others are its
/// tiles and thumbnail). Empty when none could be read: then nothing says how
/// much memory decoding takes.
pub fn sizes(b: &[u8], format: Format) -> Vec<(u32, u32)> {
    let mut all = match format {
        Format::Png => png(b).into_iter().collect(),
        Format::Jpeg => jpeg(b),
        Format::Gif => gif(b),
        Format::Webp => webp(b),
        Format::Bmp => bmp(b).into_iter().collect(),
        Format::Tiff => tiff(b),
        Format::Ico => largest_first(ico(b)),
        Format::Avif | Format::Heic => largest_first(heif(b)),
    };
    all.retain(|(w, h)| *w > 0 && *h > 0);
    all
}

fn largest_first(mut all: Vec<(u32, u32)>) -> Vec<(u32, u32)> {
    all.sort_by_key(|(w, h)| std::cmp::Reverse(u64::from(*w) * u64::from(*h)));
    all
}

fn bytes<const N: usize>(b: &[u8], at: usize) -> Option<[u8; N]> {
    b.get(at..at.checked_add(N)?)?.try_into().ok()
}
fn be16(b: &[u8], at: usize) -> Option<u32> {
    bytes(b, at).map(u16::from_be_bytes).map(u32::from)
}
fn le16(b: &[u8], at: usize) -> Option<u32> {
    bytes(b, at).map(u16::from_le_bytes).map(u32::from)
}
fn be32(b: &[u8], at: usize) -> Option<u32> {
    bytes(b, at).map(u32::from_be_bytes)
}
fn le32(b: &[u8], at: usize) -> Option<u32> {
    bytes(b, at).map(u32::from_le_bytes)
}
fn le24(b: &[u8], at: usize) -> Option<u32> {
    bytes(b, at).map(|[a, b, c]| u32::from_le_bytes([a, b, c, 0]))
}

fn png(b: &[u8]) -> Option<(u32, u32)> {
    // IHDR comes first, except in Apple's own flavour, which puts CgBI before.
    let ihdr = if b.get(12..16) == Some(b"CgBI") { 8 + 12 + be32(b, 8)? as usize } else { 8 };
    (b.get(ihdr.checked_add(4)?..ihdr.checked_add(8)?) == Some(b"IHDR")).then_some(())?;
    Some((be32(b, ihdr + 8)?, be32(b, ihdr + 12)?))
}

/// The frame headers before the first scan.
fn jpeg(b: &[u8]) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    let mut at = 2;
    while b.get(at) == Some(&0xff) {
        let Some(&marker) = b.get(at + 1) else { break };
        match marker {
            0xff => at += 1,                       // padding
            0x01 | 0xd0..=0xd8 => at += 2,         // no payload
            0xd9 | 0xda => break,                  // the end, or the picture
            _ => {
                if matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
                    if let (Some(h), Some(w)) = (be16(b, at + 5), be16(b, at + 7)) {
                        out.push((w, h));
                    }
                }
                let Some(len) = be16(b, at + 2).filter(|l| *l >= 2) else { break };
                at += 2 + len as usize;
            }
        }
    }
    out
}

fn gif(b: &[u8]) -> Vec<(u32, u32)> {
    /// How many bytes a colour table takes, from the flags that declare it.
    fn table(flags: u8) -> usize {
        if flags & 0x80 == 0 { 0 } else { 3 << ((flags & 7) + 1) }
    }
    /// Past a run of sub-blocks (a length byte each, zero ends it).
    fn past_blocks(b: &[u8], mut at: usize) -> usize {
        while let Some(&n) = b.get(at) {
            at += 1 + n as usize;
            if n == 0 {
                break;
            }
        }
        at
    }
    let (Some(w), Some(h), Some(&flags)) = (le16(b, 6), le16(b, 8), b.get(10)) else { return Vec::new() };
    // The frames' sizes come down to the largest: a file can hold millions.
    let mut far = (0, 0);
    let mut at = 13 + table(flags);
    loop {
        match b.get(at) {
            Some(0x21) => at = past_blocks(b, at + 2),
            // A frame may reach past the screen: its far corner counts.
            Some(0x2c) => {
                let field = |i: usize| le16(b, at + 1 + 2 * i);
                let (Some(x), Some(y), Some(w), Some(h), Some(&flags)) =
                    (field(0), field(1), field(2), field(3), b.get(at + 9))
                else {
                    break;
                };
                let area = |(w, h): (u32, u32)| u64::from(w) * u64::from(h);
                if area((x + w, y + h)) > area(far) {
                    far = (x + w, y + h);
                }
                at = past_blocks(b, at + 10 + table(flags) + 1);
            }
            _ => break,
        }
    }
    vec![(w, h), far]
}

fn webp(b: &[u8]) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    let mut at = 12;
    while let (Some(kind), Some(len)) = (bytes::<4>(b, at), le32(b, at + 4)) {
        let d = at + 8;
        let size = match &kind {
            b"VP8X" => le24(b, d + 4).zip(le24(b, d + 7)).map(|(w, h)| (w + 1, h + 1)),
            b"ANMF" => le24(b, d + 6).zip(le24(b, d + 9)).map(|(w, h)| (w + 1, h + 1)),
            b"VP8 " => le16(b, d + 6).zip(le16(b, d + 8)).map(|(w, h)| (w & 0x3fff, h & 0x3fff)),
            b"VP8L" => le32(b, d + 1).map(|n| ((n & 0x3fff) + 1, ((n >> 14) & 0x3fff) + 1)),
            _ => None,
        };
        out.extend(size);
        // Chunks are padded to an even length.
        let Some(next) = d.checked_add(len as usize).and_then(|n| n.checked_add(len as usize & 1)) else { break };
        at = next;
    }
    out
}

fn bmp(b: &[u8]) -> Option<(u32, u32)> {
    if le32(b, 14)? == 12 {
        return le16(b, 18).zip(le16(b, 20));
    }
    // Signed: a negative height is a picture stored top-down.
    let side = |at| bytes(b, at).map(|n| i32::from_le_bytes(n).unsigned_abs());
    side(18).zip(side(22))
}

/// The pictures an icon holds, by each one's own header: the directory's byte
/// for a side can't say more than 256, and need not be true.
fn ico(b: &[u8]) -> Vec<(u32, u32)> {
    let count = le16(b, 4).unwrap_or(0) as usize;
    (0..count)
        .map_while(|i| le32(b, 6 + 16 * i + 12))
        .filter_map(|at| {
            let picture = b.get(at as usize..)?;
            if picture.starts_with(PNG) {
                return png(picture);
            }
            // A bitmap header whose height counts the picture and its mask.
            (le32(picture, 0)? >= 40).then_some(())?;
            Some((le32(picture, 4)?, le32(picture, 8)? / 2))
        })
        .collect()
}

fn tiff(b: &[u8]) -> Vec<(u32, u32)> {
    /// More pages than anyone lays out, and a stop for a chain that loops.
    const MAX_PAGES: usize = 64;
    let little = b.starts_with(b"II");
    let u16_at = |at| if little { le16(b, at) } else { be16(b, at) };
    let u32_at = |at| if little { le32(b, at) } else { be32(b, at) };
    let mut out = Vec::new();
    // BigTIFF (43) has another layout: not read, so it isn't shown.
    if u16_at(2) != Some(42) {
        return out;
    }
    let mut next = u32_at(4);
    while let Some(page) = next.filter(|p| *p != 0 && out.len() < MAX_PAGES) {
        let page = page as usize;
        let Some(entries) = u16_at(page) else { break };
        let field = |tag: u32| {
            (0..entries as usize).map(|i| page + 2 + 12 * i).find(|at| u16_at(*at) == Some(tag)).and_then(|at| {
                match u16_at(at + 2)? {
                    3 => u16_at(at + 8),
                    4 => u32_at(at + 8),
                    _ => None,
                }
            })
        };
        let (Some(w), Some(h)) = (field(256), field(257)) else { break };
        out.push((w, h));
        next = u32_at(page + 2 + 12 * entries as usize);
    }
    out
}

/// The `ispe` (spatial extent) properties of a HEIF container, AVIF's too:
/// `meta` › `iprp` › `ipco` › `ispe`.
fn heif(b: &[u8]) -> Vec<(u32, u32)> {
    /// The bodies of the boxes named `kind` at one level.
    fn inside<'a>(mut b: &'a [u8], kind: &'a [u8; 4]) -> impl Iterator<Item = &'a [u8]> {
        std::iter::from_fn(move || loop {
            let (len, name) = (be32(b, 0)? as usize, bytes::<4>(b, 4)?);
            let (head, len) = match len {
                0 => (8, b.len()), // to the end
                1 => (16, usize::try_from(u64::from_be_bytes(bytes(b, 8)?)).ok()?),
                n => (8, n),
            };
            let body = b.get(head..len)?;
            b = &b[len..];
            if name == *kind {
                return Some(body);
            }
        })
    }
    inside(b, b"meta")
        .filter_map(|meta| meta.get(4..)) // a version and flags first
        .flat_map(|meta| inside(meta, b"iprp"))
        .flat_map(|props| inside(props, b"ipco"))
        .flat_map(|props| inside(props, b"ispe"))
        .filter_map(|size| be32(size, 4).zip(be32(size, 8)))
        .collect()
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// A PNG's signature and IHDR: enough of one for its header.
    pub(crate) fn png(w: u32, h: u32) -> Vec<u8> {
        [PNG, &13u32.to_be_bytes(), b"IHDR", &w.to_be_bytes(), &h.to_be_bytes(), &[8, 6, 0, 0, 0, 0, 0, 0, 0]].concat()
    }
    fn le(n: u32) -> [u8; 4] {
        n.to_le_bytes()
    }
    fn boxed(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        [&(body.len() as u32 + 8).to_be_bytes()[..], kind, body].concat()
    }
    fn heif(brand: &[u8; 4], all: &[(u32, u32)]) -> Vec<u8> {
        let ispe = |(w, h): &(u32, u32)| boxed(b"ispe", &[&[0; 4][..], &w.to_be_bytes(), &h.to_be_bytes()].concat());
        let ipco = boxed(b"ipco", &all.iter().flat_map(ispe).collect::<Vec<_>>());
        let meta = boxed(b"meta", &[&[0; 4][..], &boxed(b"hdlr", &[0; 8]), &boxed(b"iprp", &ipco)].concat());
        [boxed(b"ftyp", &[&brand[..], &[0; 4], b"mif1"].concat()), meta].concat()
    }
    fn webp(chunks: &[(&[u8; 4], Vec<u8>)]) -> Vec<u8> {
        let body: Vec<u8> = chunks.iter().flat_map(|(k, d)| {
            [&k[..], &le(d.len() as u32), d, &vec![0; d.len() % 2]].concat()
        }).collect();
        [b"RIFF", &le(body.len() as u32 + 4)[..], b"WEBP", &body].concat()
    }
    fn tiff(pages: &[(u32, u32)], little: bool) -> Vec<u8> {
        let u16b = |n: u16| if little { n.to_le_bytes() } else { n.to_be_bytes() };
        let u32b = |n: u32| if little { n.to_le_bytes() } else { n.to_be_bytes() };
        let mut b = [if little { &b"II"[..] } else { b"MM" }, &u16b(42), &u32b(8)].concat();
        for (i, (w, h)) in pages.iter().enumerate() {
            let next = if i + 1 < pages.len() { b.len() as u32 + 30 } else { 0 };
            b.extend([&u16b(2)[..], &u16b(256), &u16b(4), &u32b(1), &u32b(*w)].concat());
            b.extend([&u16b(257)[..], &u16b(3), &u32b(1), &u16b(*h as u16), &[0, 0], &u32b(next)].concat());
        }
        b
    }

    fn read(b: &[u8]) -> (Format, Vec<(u32, u32)>) {
        let f = format(b).expect("an image");
        (f, sizes(b, f))
    }

    #[test]
    fn each_format_is_known_by_its_bytes_and_says_its_size() {
        assert_eq!(read(&png(1200, 800)), (Format::Png, vec![(1200, 800)]));
        let apple = [PNG, &4u32.to_be_bytes(), b"CgBI", &[0; 8], &png(60, 40)[8..]].concat();
        assert_eq!(read(&apple), (Format::Png, vec![(60, 40)]));

        // An APP1 segment (EXIF, with a thumbnail's own frame in it) before the frame.
        let jpeg = b"\xff\xd8\xff\xe1\0\x0c\xff\xc0\0\x11\x08\0\x01\0\x01\xff\xff\xc2\0\x11\x08\x03\x20\x04\xb0\xff\xda";
        assert_eq!(read(jpeg), (Format::Jpeg, vec![(1200, 800)]));

        let gif = b"GIF89a\x40\0\x20\0\x80\0\0rgbrgb\x21\xf9\x04\0\0\0\0\0\x2c\0\0\0\0\x40\0\x20\0\0\x02\x01\0\0\x3b";
        assert_eq!(read(gif), (Format::Gif, vec![(64, 32), (64, 32)]));

        let lossy = webp(&[(b"VP8 ", [&[0, 0, 0, 0x9d, 1, 0x2a][..], &[0x40, 1, 0xf0, 0]].concat())]);
        assert_eq!(read(&lossy), (Format::Webp, vec![(320, 240)]));
        let lossless = webp(&[(b"VP8L", [&[0x2f][..], &le(319 | (239 << 14))].concat())]);
        assert_eq!(read(&lossless), (Format::Webp, vec![(320, 240)]));

        let bmp = [&b"BM"[..], &[0; 12], &le(40), &le(320), &(-240i32).to_le_bytes(), &[0; 4]].concat();
        assert_eq!(read(&bmp), (Format::Bmp, vec![(320, 240)]));

        assert_eq!(read(&tiff(&[(640, 480), (32, 24)], true)), (Format::Tiff, vec![(640, 480), (32, 24)]));
        assert_eq!(read(&tiff(&[(640, 480)], false)), (Format::Tiff, vec![(640, 480)]));

        // A photo's tiles and thumbnail say their sizes too: the photo's leads.
        assert_eq!(read(&heif(b"heic", &[(512, 512), (4032, 3024), (320, 240)])).1[0], (4032, 3024));
        assert_eq!(read(&heif(b"heic", &[(8, 8)])).0, Format::Heic);
        assert_eq!(read(&heif(b"avif", &[(800, 600)])), (Format::Avif, vec![(800, 600)]));
    }

    /// The places a small file can hide a huge picture behind a small one.
    #[test]
    fn every_size_a_decoder_would_meet_is_read() {
        let huge = (60_000, 50_000);
        // An icon whose directory says 16 × 16, and whose picture doesn't.
        let ico = [&b"\0\0\x01\0\x01\0\x10\x10\0\0\x01\0\x20\0"[..], &le(33), &le(22), &png(huge.0, huge.1)].concat();
        assert_eq!(read(&ico), (Format::Ico, vec![huge]));
        let bitmap = [&b"\0\0\x01\0\x01\0\x10\x10\0\0\x01\0\x20\0"[..], &le(40), &le(22), &le(40), &le(48), &le(96)].concat();
        assert_eq!(read(&bitmap), (Format::Ico, vec![(48, 48)]));
        // A GIF frame past its screen.
        let gif = b"GIF89a\x01\0\x01\0\0\0\0\x2c\0\0\0\0\x60\xea\x50\xc3\0\x02\0\x3b";
        assert_eq!(read(gif).1, [(1, 1), huge]);
        // A WebP canvas over a small frame.
        let canvas = webp(&[
            (b"VP8X", [&[0; 4][..], &le(59_999)[..3], &le(49_999)[..3]].concat()),
            (b"VP8L", [&[0x2f][..], &le(0)].concat()),
        ]);
        assert_eq!(read(&canvas).1, [huge, (1, 1)]);
        assert_eq!(read(&tiff(&[(1, 1), huge], true)).1, [(1, 1), huge]);
    }

    /// Files made to be slow to read, as large as the cap lets through: the time
    /// a reader takes follows the file's size, never its square.
    #[test]
    fn the_largest_file_made_to_be_slow_is_read_at_once() {
        const LEN: usize = 25 * 1024 * 1024;
        let filled = |head: &[u8], part: &dyn Fn(u32) -> Vec<u8>| {
            let mut b = head.to_vec();
            for n in 0.. {
                let part = part(n);
                if b.len() + part.len() > LEN {
                    return b;
                }
                b.extend(part);
            }
            b
        };
        let two = |n: u32| (n as u16).to_le_bytes();
        // Frames none of which holds another: wider each time, and less tall.
        let gif = filled(b"GIF89a\x01\0\x01\0\0\0\0", &|n| {
            [&[0x2c, 0, 0, 0, 0][..], &two(n % 65_536), &two(65_535 - n % 65_536), &[0, 2, 0]].concat()
        });
        let animated = filled(b"RIFF\0\0\0\0WEBP", &|n| [&b"ANMF"[..], &le(16), &[0; 6], &le(n)[..3], &[1, 0, 0], &[0; 4]].concat());
        let frames = filled(b"\xff\xd8\xff\xe0\0\x02", &|n| [&[0xff, 0xc0, 0, 9, 8][..], &two(n), &two(n), &[1, 0]].concat());
        let icons = [&b"\0\0\x01\0\xff\xff"[..], &[&[0; 8][..], &le(33), &le(1_048_566)].concat().repeat(65_535), &png(8, 8)].concat();
        let sizes_of = |all: usize| heif(b"heic", &vec![(8, 8); all]);
        for (b, f) in [
            (gif, Format::Gif),
            (animated, Format::Webp),
            (frames, Format::Jpeg),
            (icons, Format::Ico),
            (sizes_of(LEN / 20), Format::Heic),
        ] {
            assert_eq!(format(&b), Some(f));
            let started = std::time::Instant::now();
            assert!(sizes(&b, f).len() > 1, "{f:?}");
            assert!(started.elapsed().as_secs() < 5, "{f:?} took {:?}", started.elapsed());
        }
    }

    #[test]
    fn a_name_or_a_few_bytes_in_common_dont_make_an_image() {
        for not in [
            &b""[..],
            b"BM is how this sentence starts, and it is long enough",
            b"\0\0\x01\0\0\0",
            b"\0\0\x01\xba\x21\0\x01\0\x01\x80\0\0\0\0\0\0\0\0\0\0\0\0",
            b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
            b"RIFF\0\0\0\0WAVEfmt ",
            b"\0\0\0\x18ftypisom\0\0\x02\0isommp41",
            b"PK\x03\x04",
        ] {
            assert_eq!(format(not), None, "{:?}", String::from_utf8_lossy(not));
        }
    }

    /// Cut anywhere, or with any one byte turned to 0xff: a size or none, and
    /// never a panic or a loop.
    #[test]
    fn a_broken_header_is_read_without_a_panic() {
        let samples = [
            png(8, 8),
            b"\xff\xd8\xff\xe1\0\x04ab\xff\xc2\0\x11\x08\x03\x20\x04\xb0\xff\xda".to_vec(),
            b"GIF89a\x40\0\x20\0\x80\0\0rgbrgb\x21\xf9\x04\0\0\0\0\0\x2c\0\0\0\0\x40\0\x20\0\0\x02\x01\0\0\x3b".to_vec(),
            webp(&[(b"VP8X", vec![0; 10]), (b"ANMF", vec![0; 16]), (b"VP8 ", vec![0; 10])]),
            [&b"BM"[..], &[0; 12], &le(12), &[1, 0, 1, 0]].concat(),
            [&b"\0\0\x01\0\x01\0\x10\x10\0\0\x01\0\x20\0"[..], &le(33), &le(22), &png(8, 8)].concat(),
            tiff(&[(1, 1), (2, 2)], true),
            heif(b"heic", &[(8, 8)]),
        ];
        for whole in &samples {
            for cut in 0..whole.len() {
                let _ = format(&whole[..cut]).map(|f| sizes(&whole[..cut], f));
            }
            for at in 0..whole.len() {
                let mut turned = whole.clone();
                turned[at] = 0xff;
                let _ = format(&turned).map(|f| sizes(&turned, f));
            }
        }
        // A page chain that points back at itself ends.
        let mut looped = tiff(&[(1, 1)], true);
        looped[34..38].copy_from_slice(&le(8));
        assert_eq!(sizes(&looped, Format::Tiff).len(), 64);
        // No frame header, or none before the scan: no size, so no preview.
        assert!(sizes(b"\xff\xd8\xff\xda", Format::Jpeg).is_empty());
        assert!(sizes(&png(0, 8), Format::Png).is_empty());
    }
}
