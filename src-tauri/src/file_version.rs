//! One version of a file the diff has no lines for (#1890): what it is, how
//! big it is, and the bytes of an image, for Review's file card and the
//! Editor.
//!
//! A version is named by its content. The diff's `index old..new` line gives
//! both sides' git ids; a git side is read from the repository by its id, and
//! the working copy is hashed as it is read and given only when it is the one
//! the diff read. So a card never pairs the text of one diff with the picture
//! of another, whatever the diff compares.
//!
//! Reads only: no object is written, no index refreshed, nothing fetched.

use std::fs::File;
use std::io::Read as _;
use std::path::{Path, PathBuf};

use git2::{ObjectType, Oid, Repository};
use serde::Serialize;

use crate::error::{AppError, AppResult};
use crate::image_header::{self, Format};

/// Past this a file is measured, not read.
pub const MAX_BYTES: u64 = 25 * 1024 * 1024;
/// Past this many pixels an image isn't given to the webview: four bytes each
/// once decoded, so 200 MB. A 48-megapixel photo fits.
const MAX_PIXELS: u64 = 50_000_000;
/// How much of a file past [`MAX_BYTES`] is read to say what it is.
const HEAD_BYTES: u64 = 4096;

/// Which version: `path` in the workspace, as it is on disk (`on_disk`) or as
/// git holds it, with the content `id` the diff names (whole or abbreviated).
/// Without an id, whatever is on disk now.
#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionRef {
    pub path: String,
    pub id: Option<String>,
    pub on_disk: bool,
}

/// Whether the webview gets the image.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Preview {
    Image,
    /// An image past [`MAX_BYTES`].
    TooLarge,
    /// An image whose header declares more than [`MAX_PIXELS`].
    TooManyPixels,
    /// An image whose header doesn't say its size.
    Unreadable,
    /// Not an image, or the LFS pointer to one.
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileVersion {
    /// The content's whole git id; empty for a file too large to hash.
    pub id: String,
    /// In bytes. An LFS pointer's is the size of the file it stands for.
    pub size: u64,
    /// What it is, by its bytes: "PNG image", "ZIP archive", "PYC file".
    pub kind: String,
    /// It is a Git LFS pointer, not the file itself.
    pub lfs: bool,
    pub preview: Preview,
    /// The image's type for the webview, and its width and height.
    pub mime: Option<&'static str>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

/// A version's content, or only its head and size when it is past the cap.
struct Content {
    id: String,
    size: u64,
    bytes: Vec<u8>,
    whole: bool,
}

impl Content {
    /// Whether it is the content git names `id`: as it is, or with the line
    /// endings `* text` or `* eol=lf` has git store, which it does to an
    /// image too (`\r\n` is in every PNG's signature).
    fn is(&self, id: &str) -> AppResult<bool> {
        let id = id.to_ascii_lowercase();
        if self.id.starts_with(&id) {
            return Ok(true);
        }
        let mut stored = Vec::with_capacity(self.bytes.len());
        for (i, b) in self.bytes.iter().enumerate() {
            if *b != b'\r' || self.bytes.get(i + 1) != Some(&b'\n') {
                stored.push(*b);
            }
        }
        Ok(stored.len() < self.bytes.len() && blob_id(&stored)?.starts_with(&id))
    }
}

fn blob_id(bytes: &[u8]) -> AppResult<String> {
    Ok(Oid::hash_object(ObjectType::Blob, bytes).map_err(git("hash"))?.to_string())
}

/// What the version is, or `None` when it is gone: the file changed (or left)
/// after the diff was read, so the next read of the diff names another.
pub fn describe(workspace: &Path, version: &VersionRef) -> AppResult<Option<FileVersion>> {
    Ok(read(workspace, version)?.map(|c| about(&c, &version.path)))
}

/// The bytes of an image [`describe`] said the webview may have.
pub fn image_bytes(workspace: &Path, version: &VersionRef) -> AppResult<Vec<u8>> {
    let Some(content) = read(workspace, version)? else {
        return Err(AppError::Other("the file changed since the diff was read".into()));
    };
    match about(&content, &version.path).preview {
        Preview::Image => Ok(content.bytes),
        refused => Err(AppError::Other(format!("not an image to preview ({refused:?})"))),
    }
}

fn read(workspace: &Path, version: &VersionRef) -> AppResult<Option<Content>> {
    let want = version.id.as_deref();
    if want.is_some_and(|id| !(4..=40).contains(&id.len()) || !id.bytes().all(|b| b.is_ascii_hexdigit())) {
        return Err(AppError::Other("not a git object id".into()));
    }
    let disk = if version.on_disk { from_disk(workspace, &version.path)? } else { None };
    match (disk, want) {
        (Some(d), None) => Ok(Some(d)),
        (Some(d), Some(id)) if d.whole && d.is(id)? => Ok(Some(d)),
        // Too large to hash: git's own copy of that id, if it has one, is
        // surely the version asked for; the file on disk is the next best.
        (Some(d), Some(id)) if !d.whole => Ok(from_git(workspace, &version.path, id)?.or(Some(d))),
        (_, Some(id)) => from_git(workspace, &version.path, id),
        (None, None) => Ok(None),
    }
}

/// `path` as it is in the workspace. A link is its target's name, as git
/// stores it: it is never followed, wherever it leads.
fn from_disk(workspace: &Path, path: &str) -> AppResult<Option<Content>> {
    let Some(file) = locate(workspace, path)? else { return Ok(None) };
    let io = |e: std::io::Error| AppError::Other(format!("{path}: {e}"));
    let meta = match std::fs::symlink_metadata(&file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        meta => meta.map_err(io)?,
    };
    if meta.is_symlink() {
        let bytes = std::fs::read_link(&file).map_err(io)?.into_os_string().into_encoded_bytes();
        return Ok(Some(Content { id: blob_id(&bytes)?, size: bytes.len() as u64, bytes, whole: true }));
    }
    let (open, size) = open_inside(workspace, &file)?;
    let whole = size <= MAX_BYTES;
    let mut bytes = Vec::new();
    open.take(if whole { MAX_BYTES + 1 } else { HEAD_BYTES }).read_to_end(&mut bytes).map_err(io)?;
    // It can have grown since it was opened.
    if !whole || bytes.len() as u64 > MAX_BYTES {
        bytes.truncate(HEAD_BYTES as usize);
        return Ok(Some(Content { id: String::new(), size: size.max(MAX_BYTES + 1), bytes, whole: false }));
    }
    Ok(Some(Content { id: blob_id(&bytes)?, size: bytes.len() as u64, bytes, whole: true }))
}

/// `file`, which [`locate`] resolved, opened to read, with its size. Its name
/// isn't followed if it is a link by now, and what was opened must still be in
/// the workspace, so a link or a folder swapped in since gives nothing. A
/// pipe or a device is refused, never waited on.
fn open_inside(workspace: &Path, file: &Path) -> AppResult<(File, u64)> {
    use std::os::unix::fs::OpenOptionsExt;
    let io = |e: std::io::Error| AppError::Other(format!("{}: {e}", file.display()));
    let open = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(file)
        .map_err(io)?;
    let real = crate::chat_engine::opened_path(&open).map_err(io)?;
    if !real.starts_with(workspace.canonicalize().map_err(io)?) {
        return Err(AppError::Other("refusing to read a file outside the workspace".into()));
    }
    let meta = open.metadata().map_err(io)?;
    match crate::fs_safe::refusal(file, &meta.file_type()) {
        Some(why) => Err(AppError::Other(why)),
        None => Ok((open, meta.len())),
    }
}

/// `path` with the links on its way resolved, refused when that is outside
/// the workspace; `None` when its folder is gone.
fn locate(workspace: &Path, path: &str) -> AppResult<Option<PathBuf>> {
    match crate::commands::contained_path(&workspace.to_string_lossy(), path) {
        Ok(p) => Ok(Some(p)),
        Err(_) if workspace.join(path).parent().is_some_and(|dir| !dir.exists()) => Ok(None),
        Err(e) => Err(e),
    }
}

/// The blob of that id in the workspace's own repository.
fn from_git(workspace: &Path, path: &str, id: &str) -> AppResult<Option<Content>> {
    let repo = crate::git_ops::open_repo(workspace)?;
    let odb = repo.odb().map_err(git("objects"))?;
    let short = Oid::from_str(id).map_err(git("object id"))?;
    let oid = match odb.exists_prefix(short, id.len()) {
        Ok(oid) => oid,
        Err(e) if e.code() == git2::ErrorCode::NotFound => return Ok(None),
        Err(e) if e.code() == git2::ErrorCode::Ambiguous => match current(&repo, path, id) {
            Some(oid) => oid,
            None => return Ok(None),
        },
        Err(e) => return Err(git("object id")(e)),
    };
    let (size, kind) = odb.read_header(oid).map_err(git("object"))?;
    if kind != ObjectType::Blob {
        return Ok(None);
    }
    let whole = size as u64 <= MAX_BYTES;
    let bytes = if whole { odb.read(oid).map_err(git("object"))?.data().to_vec() } else { Vec::new() };
    Ok(Some(Content { id: oid.to_string(), size: size as u64, bytes, whole }))
}

/// Which object an abbreviation several share means: the one `path` has in
/// the index or in HEAD, where it starts so.
fn current(repo: &Repository, path: &str, id: &str) -> Option<Oid> {
    let index = repo.index().ok().and_then(|i| i.get_path(Path::new(path), 0)).map(|e| e.id);
    let head = || Some(repo.head().ok()?.peel_to_tree().ok()?.get_path(Path::new(path)).ok()?.id());
    let named = |oid: &Oid| oid.to_string().starts_with(&id.to_ascii_lowercase());
    index.filter(named).or_else(|| head().filter(named))
}

fn git(what: &'static str) -> impl Fn(git2::Error) -> AppError {
    move |e| AppError::Other(format!("{what}: {e}"))
}

fn about(c: &Content, path: &str) -> FileVersion {
    let ext = Path::new(path).extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    let mut v = FileVersion {
        id: c.id.clone(),
        size: c.size,
        kind: String::new(),
        lfs: false,
        preview: Preview::None,
        mime: None,
        width: None,
        height: None,
    };
    if let Some(size) = lfs_pointer(&c.bytes) {
        (v.lfs, v.size, v.kind) = (true, size, by_name(&ext));
        return v;
    }
    // Git gives nothing of a blob past the cap: its name is all there is.
    if c.bytes.is_empty() {
        v.kind = if c.size == 0 { "Empty file".into() } else { by_name(&ext) };
        let image = IMAGES.iter().any(|(e, _)| *e == ext);
        v.preview = if c.size > 0 && image { Preview::TooLarge } else { Preview::None };
        return v;
    }
    let Some(format) = image_header::format(&c.bytes) else {
        v.kind = by_bytes(&c.bytes, &ext);
        return v;
    };
    v.kind = format.label().into();
    if !c.whole {
        v.preview = Preview::TooLarge;
        return v;
    }
    let sizes = image_header::sizes(&c.bytes, format);
    v.preview = match sizes.first() {
        None => Preview::Unreadable,
        Some(_) if sizes.iter().any(|(w, h)| u64::from(*w) * u64::from(*h) > MAX_PIXELS) => Preview::TooManyPixels,
        Some(_) => Preview::Image,
    };
    v.mime = Some(format.mime());
    (v.width, v.height) = sizes.first().copied().unzip();
    v
}

/// The size a Git LFS pointer declares for the file it stands for.
fn lfs_pointer(b: &[u8]) -> Option<u64> {
    let text = std::str::from_utf8(b.get(..b.len().min(1024))?).ok()?;
    let mut lines = text.strip_prefix("version https://git-lfs.github.com/spec/")?.lines();
    lines.any(|l| l.starts_with("oid ")).then_some(())?;
    lines.find_map(|l| l.strip_prefix("size "))?.trim().parse().ok()
}

const IMAGES: &[(&str, Format)] = &[
    ("png", Format::Png),
    ("jpg", Format::Jpeg),
    ("jpeg", Format::Jpeg),
    ("gif", Format::Gif),
    ("webp", Format::Webp),
    ("avif", Format::Avif),
    ("heic", Format::Heic),
    ("heif", Format::Heic),
    ("bmp", Format::Bmp),
    ("ico", Format::Ico),
    ("tif", Format::Tiff),
    ("tiff", Format::Tiff),
];

/// Where a kind's magic number is, what it is, and the kind.
const MAGIC: &[(usize, &[u8], &str)] = &[
    (0, b"%PDF-", "PDF document"),
    (0, b"PK\x03\x04", "ZIP archive"),
    (0, b"PK\x05\x06", "ZIP archive"),
    (0, b"\x1f\x8b", "Gzip archive"),
    (0, b"BZh", "Bzip2 archive"),
    (0, b"\xfd7zXZ\0", "XZ archive"),
    (0, b"\x28\xb5\x2f\xfd", "Zstandard archive"),
    (0, b"7z\xbc\xaf\x27\x1c", "7-Zip archive"),
    (0, b"Rar!\x1a\x07", "RAR archive"),
    (257, b"ustar", "Tar archive"),
    (0, b"SQLite format 3\0", "SQLite database"),
    (0, b"wOFF", "WOFF font"),
    (0, b"wOF2", "WOFF2 font"),
    (0, b"\0\x01\0\0\0", "TrueType font"),
    (0, b"OTTO", "OpenType font"),
    (0, b"ttcf", "Font collection"),
    (0, b"\x7fELF", "ELF binary"),
    (0, b"\xcf\xfa\xed\xfe", "Mach-O binary"),
    (0, b"\xca\xfe\xba\xbe", "Mach-O binary"),
    (0, b"MZ", "Windows binary"),
    (0, b"\0asm", "WebAssembly module"),
    (0, b"ID3", "MP3 audio"),
    (0, b"fLaC", "FLAC audio"),
    (0, b"OggS", "Ogg media"),
    (8, b"WAVE", "WAV audio"),
    (8, b"AVI ", "AVI video"),
    (4, b"ftypqt", "QuickTime video"),
    (4, b"ftypM4A", "M4A audio"),
    (4, b"ftyp", "MP4 video"),
    (0, b"\x1a\x45\xdf\xa3", "Matroska or WebM video"),
    (0, b"8BPS", "Photoshop document"),
    (0, b"icns", "Mac icon"),
    (0, b"bplist00", "Binary property list"),
    (0, b"\xff\xfe", "UTF-16 text"),
    (0, b"\xfe\xff", "UTF-16 text"),
];

/// Files that are another kind's container, known by their name.
const INSIDE: &[(&str, &str, &str)] = &[
    ("ZIP archive", "docx", "Word document"),
    ("ZIP archive", "xlsx", "Excel workbook"),
    ("ZIP archive", "pptx", "PowerPoint presentation"),
    ("ZIP archive", "jar", "Java archive"),
    ("ZIP archive", "war", "Java web archive"),
    ("ZIP archive", "apk", "Android package"),
    ("ZIP archive", "epub", "EPUB book"),
    ("Mach-O binary", "class", "Java class"),
];

/// What bytes that aren't an image are.
fn by_bytes(b: &[u8], ext: &str) -> String {
    let magic = MAGIC.iter().find(|(at, m, _)| b.get(*at..).is_some_and(|b| b.starts_with(m)));
    if let Some((_, _, kind)) = magic {
        return INSIDE.iter().find(|(of, e, _)| of == kind && *e == ext).map_or(*kind, |(_, _, k)| k).into();
    }
    // The name says an image and the bytes don't: the bytes are right.
    if let Some((_, format)) = IMAGES.iter().find(|(e, _)| *e == ext) {
        return format!("Binary file, not a {}", format.label());
    }
    // Its attributes say so (`*.lock -diff`): git shows no lines of it.
    if !b.contains(&0) && std::str::from_utf8(b).is_ok() {
        return "Text that git treats as binary".into();
    }
    by_name(ext)
}

/// What a file whose own bytes aren't here is, by its extension.
fn by_name(ext: &str) -> String {
    if let Some((_, format)) = IMAGES.iter().find(|(e, _)| *e == ext) {
        return format.label().into();
    }
    if let Some((_, _, kind)) = INSIDE.iter().find(|(_, e, _)| *e == ext) {
        return (*kind).into();
    }
    if ext.is_empty() { "Binary file".into() } else { format!("{} file", ext.to_uppercase()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::image_header::tests::png;
    use std::process::Command;

    fn sh(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }
    fn write(dir: &Path, path: &str, bytes: &[u8]) {
        std::fs::create_dir_all(dir.join(path).parent().unwrap()).unwrap();
        std::fs::write(dir.join(path), bytes).unwrap();
    }
    /// A repository with `files` committed, inside a folder that isn't it.
    fn repo(files: &[(&str, &[u8])]) -> (tempfile::TempDir, PathBuf) {
        let tmp = tempfile::TempDir::new().unwrap();
        let dir = tmp.path().join("ws");
        std::fs::create_dir(&dir).unwrap();
        sh(&dir, &["init", "-q", "-b", "main"]);
        for (path, bytes) in files {
            write(&dir, path, bytes);
        }
        sh(&dir, &["add", "-A"]);
        sh(&dir, &["commit", "-qm", "one", "--allow-empty"]);
        (tmp, dir)
    }
    /// The two ids on `path`'s `index` line in the text of a diff, zeros as `None`.
    fn ids(diff: &str, path: &str) -> (Option<String>, Option<String>) {
        let section = diff.split("diff --git ").find(|s| s.lines().next().is_some_and(|l| l.ends_with(&format!("b/{path}"))));
        let line = section.expect("a card").lines().find_map(|l| l.strip_prefix("index ")).expect("an index line");
        let (old, new) = line.split(' ').next().unwrap().split_once("..").unwrap();
        let id = |s: &str| (s.bytes().any(|b| b != b'0')).then(|| s.to_string());
        (id(old), id(new))
    }
    fn at(path: &str, id: Option<String>, on_disk: bool) -> VersionRef {
        VersionRef { path: path.into(), id, on_disk }
    }
    /// Both sides of a binary's card in the working tree's diff.
    fn card(dir: &Path, path: &str) -> (Option<FileVersion>, Option<FileVersion>) {
        let (old, new) = ids(&crate::git_ops::get_diff_text(dir, false).unwrap(), path);
        (
            old.and_then(|id| describe(dir, &at(path, Some(id), false)).unwrap()),
            new.and_then(|id| describe(dir, &at(path, Some(id), true)).unwrap()),
        )
    }
    fn size(v: &Option<FileVersion>) -> (Option<u32>, Option<u32>, u64) {
        let v = v.as_ref().expect("a version");
        (v.width, v.height, v.size)
    }

    #[test]
    fn a_changed_an_added_and_a_deleted_image_give_their_own_two_sides() {
        let (_tmp, dir) = repo(&[("a.png", &png(10, 20)), ("gone.png", &png(5, 5))]);
        write(&dir, "a.png", &[png(30, 40), vec![1, 2]].concat());
        write(&dir, "new/b.png", &png(7, 8));
        std::fs::remove_file(dir.join("gone.png")).unwrap();

        let (old, new) = card(&dir, "a.png");
        let base = png(10, 20).len() as u64;
        assert_eq!((size(&old), size(&new)), ((Some(10), Some(20), base), (Some(30), Some(40), base + 2)));
        let new = new.unwrap();
        assert_eq!((new.kind.as_str(), new.preview, new.mime), ("PNG image", Preview::Image, Some("image/png")));
        // The bytes, asked for by the content the description named.
        let bytes = image_bytes(&dir, &at("a.png", Some(new.id), true)).unwrap();
        assert_eq!(bytes, std::fs::read(dir.join("a.png")).unwrap());

        let (old, new) = card(&dir, "new/b.png");
        assert_eq!((old, size(&new)), (None, (Some(7), Some(8), base)));
        let (old, new) = card(&dir, "gone.png");
        assert_eq!((size(&old), new), ((Some(5), Some(5), base), None));
    }

    /// `*.png binary` is common, and libgit2 then prints no id for the new
    /// side: the card would have nothing to name it by.
    #[test]
    fn a_file_the_attributes_call_binary_is_named_too() {
        let (_tmp, dir) = repo(&[(".gitattributes", b"*.png binary\n*.lock -diff\n"), ("a.png", &png(1, 2)), ("x.lock", b"one\n")]);
        write(&dir, "a.png", &png(3, 4));
        write(&dir, "n.png", &png(5, 6));
        write(&dir, "x.lock", b"two\n");
        let (old, new) = card(&dir, "a.png");
        assert_eq!((size(&old).0, size(&new).0), (Some(1), Some(3)));
        let (old, new) = card(&dir, "n.png");
        assert_eq!((old, size(&new).0), (None, Some(5)));
        assert!(crate::git_ops::get_diff_text(&dir, false).unwrap().contains("b/n.png\nnew file mode 100644\nindex 0000000.."));
        assert_eq!(card(&dir, "x.lock").1.unwrap().kind, "Text that git treats as binary");
        let lines = crate::git_ops::get_diff_text(&dir, false).unwrap();
        assert!(lines.contains("diff --git a/a.png b/a.png\nindex "), "{lines}");
    }

    /// The same, for a file whose size moved, which libgit2 knows is changed
    /// without reading it, so it says nothing of its new side.
    #[test]
    fn a_file_the_attributes_call_binary_is_named_again_each_time_it_changes() {
        let (_tmp, dir) = repo(&[(".gitattributes", b"*.png binary\n"), ("a.png", &png(1, 2))]);
        let named = || {
            let diff = crate::git_ops::get_diff_text(&dir, false).unwrap();
            let (old, new) = ids(&diff, "a.png");
            (old.expect("the old side"), new.expect("the new side"))
        };
        let was = sh(&dir, &["rev-parse", ":a.png"]);
        let mut seen = Vec::new();
        for (n, tail) in [(3, 10), (4, 20), (5, 20)] {
            write(&dir, "a.png", &[png(n, n), vec![0; tail]].concat());
            // The last one has the size of the one before: only its time tells.
            let file = std::fs::File::options().write(true).open(dir.join("a.png")).unwrap();
            file.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(u64::from(n))).unwrap();
            let (old, new) = named();
            assert!(was.starts_with(&old) && sh(&dir, &["hash-object", "a.png"]).starts_with(&new), "{old} {new}");
            assert_eq!(size(&card(&dir, "a.png").1).0, Some(n));
            seen.push(new);
        }
        seen.dedup();
        assert_eq!(seen.len(), 3);
        assert_eq!(named().1, seen[2], "unchanged, it keeps its name");
    }

    #[test]
    fn a_file_that_changed_since_the_diff_was_read_is_not_shown_as_it() {
        let (_tmp, dir) = repo(&[("a.png", &png(1, 1))]);
        write(&dir, "a.png", &png(2, 2));
        let (_, new) = ids(&crate::git_ops::get_diff_text(&dir, false).unwrap(), "a.png");
        write(&dir, "a.png", &png(3, 3));
        assert_eq!(describe(&dir, &at("a.png", new.clone(), true)).unwrap(), None);
        assert!(image_bytes(&dir, &at("a.png", new.clone(), true)).is_err());
        std::fs::remove_file(dir.join("a.png")).unwrap();
        assert_eq!(describe(&dir, &at("a.png", new, true)).unwrap(), None);
    }

    /// Staged, the diff compares the index with the disk, not HEAD.
    #[test]
    fn the_old_side_is_the_one_the_diff_reads_the_index_first() {
        let (_tmp, dir) = repo(&[("a.png", &png(1, 1))]);
        write(&dir, "a.png", &png(2, 2));
        sh(&dir, &["add", "a.png"]);
        write(&dir, "a.png", &png(3, 3));
        let (old, new) = card(&dir, "a.png");
        assert_eq!((size(&old).0, size(&new).0), (Some(2), Some(3)));
    }

    #[test]
    fn since_base_shows_the_committed_versions_across_a_rename_whatever_the_disk_holds() {
        let body = |n: u8| [png(10, u32::from(n)), vec![7; 4000]].concat();
        let (_tmp, dir) = repo(&[("old.png", &body(1))]);
        sh(&dir, &["checkout", "-qb", "work"]);
        std::fs::remove_file(dir.join("old.png")).unwrap();
        write(&dir, "new.png", &body(2));
        sh(&dir, &["add", "-A"]);
        sh(&dir, &["commit", "-qm", "two"]);
        write(&dir, "new.png", &body(9));
        let diff = crate::git_ops::committed_diff(&dir, Some("main"), false).unwrap().diff;
        assert!(diff.contains("rename from old.png"), "{diff}");
        let (old, new) = ids(&diff, "new.png");
        let height = |path: &str, id| describe(&dir, &at(path, id, false)).unwrap().unwrap().height;
        assert_eq!((height("old.png", old), height("new.png", new)), (Some(1), Some(2)));
    }

    /// Moved or made executable, a binary keeps its content, and the diff names
    /// neither side. These are the headers `binaryChange.test.ts` reads.
    #[test]
    fn a_binary_with_the_same_content_has_no_index_line() {
        let (_tmp, dir) = repo(&[("old.png", &png(1, 1)), ("run.bin", &[0; 40])]);
        sh(&dir, &["checkout", "-qb", "work"]);
        sh(&dir, &["mv", "old.png", "new.png"]);
        sh(&dir, &["commit", "-qm", "moved"]);
        assert_eq!(
            crate::git_ops::committed_diff(&dir, Some("main"), false).unwrap().diff,
            "diff --git a/old.png b/new.png\nsimilarity index 100%\nrename from old.png\nrename to new.png\n\
             Binary files a/old.png and b/new.png differ\n"
        );
        let run = dir.join("run.bin");
        std::fs::set_permissions(&run, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        assert_eq!(
            crate::git_ops::get_diff_text(&dir, false).unwrap(),
            "diff --git a/run.bin b/run.bin\nold mode 100644\nnew mode 100755\nBinary files a/run.bin and b/run.bin differ\n"
        );
    }

    /// `* text` has git store an image with its line endings changed. The file
    /// on disk is still the one the diff read.
    #[test]
    fn an_image_git_stores_with_other_line_endings_is_the_one_on_disk() {
        for attributes in [&b"* text\n"[..], b"* eol=lf\n"] {
            let (_tmp, dir) = repo(&[(".gitattributes", attributes)]);
            write(&dir, "a.png", &png(3, 4));
            let (_, new) = card(&dir, "a.png");
            let new = new.expect("the file on disk");
            assert_eq!((new.width, new.preview), (Some(3), Preview::Image));
            assert_eq!(image_bytes(&dir, &at("a.png", Some(new.id), true)).unwrap(), png(3, 4));
            // Once staged, git's copy is not a PNG any more: that is said too.
            sh(&dir, &["add", "a.png"]);
            write(&dir, "a.png", &png(5, 6));
            let (old, new) = card(&dir, "a.png");
            assert_eq!((old.unwrap().kind.as_str(), new.unwrap().width), ("Binary file, not a PNG image", Some(5)));
        }
    }

    #[test]
    fn a_conflicted_image_has_no_pair_to_show() {
        let (_tmp, dir) = repo(&[("a.png", &png(1, 1))]);
        sh(&dir, &["checkout", "-qb", "other"]);
        write(&dir, "a.png", &png(2, 2));
        sh(&dir, &["commit", "-qam", "theirs"]);
        sh(&dir, &["checkout", "-q", "main"]);
        write(&dir, "a.png", &png(3, 3));
        sh(&dir, &["commit", "-qam", "ours"]);
        let merge = Command::new("git").args(["merge", "other"]).current_dir(&dir).output().unwrap();
        assert!(!merge.status.success());
        let diff = crate::git_ops::get_diff_text(&dir, false).unwrap();
        // The words the card knows a conflict by.
        assert_eq!(diff.lines().collect::<Vec<_>>(), ["diff --git a/a.png b/a.png", "old mode 0", "new mode 100644"]);
    }

    #[test]
    fn a_pointer_to_a_file_in_lfs_says_the_size_of_the_file() {
        let pointer = b"version https://git-lfs.github.com/spec/v1\noid sha256:4d7a2146\nsize 1300000\n";
        let (_tmp, dir) = repo(&[("a.png", pointer), ("b.psd", pointer)]);
        write(&dir, "a.png", &png(3, 3));
        let (old, new) = card(&dir, "a.png");
        let old = old.unwrap();
        assert_eq!((old.lfs, old.size, old.kind.as_str(), old.preview), (true, 1_300_000, "PNG image", Preview::None));
        assert!(!new.unwrap().lfs);
        assert_eq!(describe(&dir, &at("b.psd", None, true)).unwrap().unwrap().kind, "PSD file");
        assert_eq!(lfs_pointer(b"version https://git-lfs.github.com/spec/v1\nnot one"), None);
    }

    #[test]
    fn nothing_outside_the_workspace_is_read() {
        let (tmp, dir) = repo(&[("a.png", &png(1, 1))]);
        write(tmp.path(), "outside/secret.png", &png(6, 6));
        let link = |from: &str, to: &str| std::os::unix::fs::symlink(tmp.path().join(to), dir.join(from)).unwrap();
        link("folder", "outside");
        link("shot.png", "outside/secret.png");
        let outside = tmp.path().join("outside/secret.png").to_string_lossy().into_owned();
        for path in ["../outside/secret.png", "folder/secret.png", outside.as_str(), ".git/config"] {
            let e = describe(&dir, &at(path, None, true)).unwrap_err().to_string();
            assert!(e.contains("refusing to touch"), "{path}: {e}");
            assert!(image_bytes(&dir, &at(path, None, true)).is_err(), "{path}");
        }
        // The link itself is its target's name, as git has it: never the file.
        let shot = describe(&dir, &at("shot.png", None, true)).unwrap().unwrap();
        assert_eq!((shot.preview, shot.width), (Preview::None, None));
        // An id names an object of this repository, a blob, or nothing.
        let commit = sh(&dir, &["rev-parse", "HEAD"]);
        assert_eq!(describe(&dir, &at("a.png", Some(commit), false)).unwrap(), None);
        assert_eq!(describe(&dir, &at("a.png", Some("1234567".into()), false)).unwrap(), None);
        for id in ["HEAD", "abc", "--all", "main:a.png"] {
            assert!(describe(&dir, &at("a.png", Some(id.into()), false)).is_err(), "{id}");
        }
    }

    /// What a swap between the check and the open would leave to open.
    #[test]
    fn a_link_swapped_in_after_the_check_opens_nothing() {
        let (tmp, dir) = repo(&[("a.png", &png(1, 1))]);
        write(tmp.path(), "outside/a.png", &png(6, 6));
        assert_eq!(open_inside(&dir, &dir.join("a.png")).unwrap().1, png(1, 1).len() as u64);
        let link = |from: &str, to: &str| std::os::unix::fs::symlink(tmp.path().join(to), dir.join(from)).unwrap();
        link("leaf.png", "outside/a.png");
        link("folder", "outside");
        assert!(open_inside(&dir, &dir.join("leaf.png")).is_err());
        let e = open_inside(&dir, &dir.join("folder/a.png")).unwrap_err().to_string();
        assert!(e.contains("outside the workspace"), "{e}");
        crate::fs_safe::tests::mkfifo(&dir.join("pipe.png"));
        let pipe = dir.join("pipe.png");
        let e = crate::fs_safe::tests::within_a_second(move || open_inside(&dir, &pipe)).unwrap_err().to_string();
        assert!(e.contains("named pipe"), "{e}");
    }

    #[test]
    fn too_large_or_too_many_pixels_is_said_and_never_given() {
        let (_tmp, dir) = repo(&[]);
        let refused = |path: &str| {
            let v = describe(&dir, &at(path, None, true)).unwrap().unwrap();
            assert!(image_bytes(&dir, &at(path, None, true)).is_err(), "{path}");
            v
        };
        write(&dir, "bomb.png", &png(60_000, 60_000));
        let bomb = refused("bomb.png");
        assert_eq!((bomb.preview, bomb.width, bomb.size < 100), (Preview::TooManyPixels, Some(60_000), true));
        write(&dir, "cut.jpg", b"\xff\xd8\xff\xda");
        assert_eq!(refused("cut.jpg").preview, Preview::Unreadable);

        // Past the cap, on disk and then from git: the size, and no more.
        let file = std::fs::File::create(dir.join("big.png")).unwrap();
        std::io::Write::write_all(&mut &file, &png(9, 9)).unwrap();
        file.set_len(MAX_BYTES + 1).unwrap();
        let big = refused("big.png");
        assert_eq!((big.preview, big.size, big.width), (Preview::TooLarge, MAX_BYTES + 1, None));
        sh(&dir, &["add", "big.png"]);
        let id = Some(sh(&dir, &["rev-parse", ":big.png"]));
        let big = describe(&dir, &at("big.png", id.clone(), false)).unwrap().unwrap();
        assert_eq!((big.preview, big.size), (Preview::TooLarge, MAX_BYTES + 1));
        // Another large file on disk doesn't pass for the one git has.
        file.set_len(MAX_BYTES + 9).unwrap();
        assert_eq!(describe(&dir, &at("big.png", id, true)).unwrap().unwrap().size, MAX_BYTES + 1);
    }

    #[test]
    fn a_kind_is_told_by_the_bytes_then_by_the_name() {
        let kind = |name: &str, bytes: &[u8]| {
            about(&Content { id: String::new(), size: bytes.len() as u64, bytes: bytes.to_vec(), whole: true }, name)
        };
        for (name, bytes, want) in [
            ("a.zip", &b"PK\x03\x04\0"[..], "ZIP archive"),
            ("a.docx", b"PK\x03\x04\0", "Word document"),
            ("a.pdf", b"%PDF-1.7\0", "PDF document"),
            ("A.class", b"\xca\xfe\xba\xbe\0", "Java class"),
            ("lib", b"\xca\xfe\xba\xbe\0", "Mach-O binary"),
            ("a.pyc", b"\x01\0\xff", "PYC file"),
            ("blob", b"\x01\0\xff", "Binary file"),
            ("empty.bin", b"", "Empty file"),
            ("notes.lock", b"plain words", "Text that git treats as binary"),
            ("logo.svg", b"<svg/>", "Text that git treats as binary"),
        ] {
            let v = kind(name, bytes);
            assert_eq!((v.kind.as_str(), v.preview), (want, Preview::None), "{name}");
        }
        // An extension that lies, both ways.
        let not = kind("photo.png", b"PK\x03\x04\0");
        assert_eq!((not.kind.as_str(), not.preview), ("ZIP archive", Preview::None));
        assert_eq!(kind("photo.png", b"\x01\0\xff").kind, "Binary file, not a PNG image");
        let is = kind("data.bin", &png(4, 4));
        assert_eq!((is.kind.as_str(), is.preview, is.mime), ("PNG image", Preview::Image, Some("image/png")));
    }

    /// A binary has no hunk to accept or reject: the Changes rail's buttons
    /// and Accept all act on the whole file, and still do.
    #[test]
    fn a_binary_is_staged_unstaged_and_discarded_whole() {
        use crate::commands::{discard_file, stage_all_changes, stage_file, unstage_file};
        use tauri::async_runtime::block_on;
        let (_tmp, dir) = repo(&[("a.png", &png(1, 1))]);
        let (ws, a) = (dir.to_string_lossy().into_owned(), || "a.png".to_string());
        let shown = || crate::git_ops::get_diff_text(&dir, false).unwrap().contains("a.png");
        write(&dir, "a.png", &png(2, 2));
        block_on(stage_file(ws.clone(), a())).unwrap();
        assert!(!shown());
        block_on(unstage_file(ws.clone(), a())).unwrap();
        assert!(shown());
        block_on(discard_file(ws.clone(), a())).unwrap();
        assert_eq!(std::fs::read(dir.join("a.png")).unwrap(), png(1, 1));
        write(&dir, "a.png", &png(3, 3));
        block_on(stage_all_changes(ws)).unwrap();
        assert!(!shown());
    }

    /// A new file too large to hash for its id is still a new file.
    #[test]
    fn a_new_file_with_no_id_is_described_as_it_is_on_disk() {
        let (_tmp, dir) = repo(&[(".gitattributes", b"*.bin binary\n")]);
        std::fs::File::create(dir.join("huge.bin")).unwrap().set_len(512 * 1024 * 1024 + 1).unwrap();
        let diff = crate::git_ops::get_diff_text(&dir, false).unwrap();
        assert!(diff.contains("b/huge.bin\nnew file mode 100644\nBinary files"), "{diff}");
        let huge = describe(&dir, &at("huge.bin", None, true)).unwrap().unwrap();
        assert_eq!((huge.size, huge.preview), (512 * 1024 * 1024 + 1, Preview::None));
    }

    /// A sandboxed or read-only workspace is read the same, and left as it was.
    #[test]
    fn reading_writes_nothing() {
        let (_tmp, dir) = repo(&[("a.png", &png(1, 1))]);
        write(&dir, "a.png", &png(2, 2));
        let listing = || sh(&dir, &["count-objects", "-v"]) + &format!("{:?}", std::fs::metadata(dir.join(".git/index")).unwrap().modified());
        let before = listing();
        let (_, new) = card(&dir, "a.png");
        image_bytes(&dir, &at("a.png", Some(new.unwrap().id), true)).unwrap();
        assert_eq!(listing(), before);
    }
}
