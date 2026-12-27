//! Whether two paths are the same folder, asked of the disk without letting
//! it hold anything up (#2080).
//!
//! A workspace names its folder for as long as its row lives, so the folders
//! compared can be old ones, on a volume that no longer answers. A read there
//! waits for as long as the volume likes and can't be called off. So:
//!
//! - a path written the same way needs no disk;
//! - the disk is asked on a thread of its own, one path at a time, for at most
//!   [`EACH`] a path and [`TOTAL`] a folder. A thread that isn't answered is
//!   left behind;
//! - the place where the disk went quiet isn't asked about again while a thread
//!   still waits there, nor for [`AGAIN`] after it answered. A volume that is
//!   gone whole holds one thread; one that answers while the folders under it
//!   hang holds one for each of them. Neither holds one more each time;
//! - what the disk hasn't said is compared by name, letter case ignored.
//!
//! Whoever asks still waits up to [`TOTAL`], so never from the main thread.
//!
//! macOS asks the person before it lets an app into some places ([`places`]).
//! A path that leads into one, by itself or through a link, is followed there
//! only when the folder it is compared with is in that same place, so in use
//! right now; otherwise the disk isn't asked about anything in it, and the
//! name decides.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};
use std::sync::{mpsc, Arc, LazyLock};
use std::time::{Duration, Instant};

use parking_lot::Mutex;

use crate::talk_guard::same_path;

/// How long the disk has for one path, and for all of those compared with one
/// folder. Long in a test build, where a busy machine isn't a slow disk; the
/// tests of the limits set their own.
const EACH: Duration = Duration::from_millis(if cfg!(test) { 20_000 } else { 600 });
const TOTAL: Duration = Duration::from_millis(if cfg!(test) { 60_000 } else { 2_000 });
/// How long a place that was too slow isn't asked about again.
const AGAIN: Duration = Duration::from_secs(60);
/// The links followed in one path, as many as the system follows.
const LINKS: usize = 32;

/// The device and inode of a folder: which one it is, whatever its path.
pub(crate) type Id = (u64, u64);

/// What the disk says of one path, the link itself where it is one.
pub(crate) struct Entry {
    pub id: Id,
    pub link: Option<PathBuf>,
}

type Look = dyn Fn(&Path) -> std::io::Result<Entry> + Send + Sync;

/// The disk, and where it went quiet.
pub(crate) struct Disk {
    look: Box<Look>,
    /// A folder, and how many names below it a place starts.
    places: Vec<(PathBuf, usize)>,
    /// Where it was too slow, and until when it isn't asked there: `None` while
    /// a thread still waits.
    quiet: Mutex<HashMap<PathBuf, Option<Instant>>>,
    each: Duration,
    total: Duration,
    again: Duration,
}

static DISK: LazyLock<Arc<Disk>> =
    LazyLock::new(|| Arc::new(Disk::new(Box::new(look), places(dirs::home_dir().as_deref()), EACH, TOTAL, AGAIN)));

pub(crate) fn look(path: &Path) -> std::io::Result<Entry> {
    use std::os::unix::fs::MetadataExt;
    let meta = std::fs::symlink_metadata(path)?;
    let link = if meta.file_type().is_symlink() { Some(std::fs::read_link(path)?) } else { None };
    Ok(Entry { id: (meta.dev(), meta.ino()), link })
}

/// Where macOS asks the person first: the Desktop, Documents and Downloads
/// folders, iCloud Drive and the other synced drives, another app's data, and
/// any removable or network volume, each of which is one name below `/Volumes`.
pub(crate) fn places(home: Option<&Path>) -> Vec<(PathBuf, usize)> {
    let in_home = [
        "Desktop",
        "Documents",
        "Downloads",
        "Library/Mobile Documents",
        "Library/CloudStorage",
        "Library/Containers",
        "Library/Group Containers",
    ];
    let in_home = home.into_iter().flat_map(|home| in_home.iter().map(|name| (home.join(name), 0)));
    in_home.chain([(PathBuf::from("/Volumes"), 1)]).collect()
}

/// A folder the disk found: which one, and its path with no link left in it.
#[derive(Clone)]
struct Found {
    id: Id,
    real: PathBuf,
}

/// Which places a path may be followed into.
enum Enter {
    Any,
    Only(Option<PathBuf>),
}

/// What an asking thread is at, and whether it was left behind.
#[derive(Default)]
struct Turn {
    at: Option<PathBuf>,
    left: bool,
}

impl Disk {
    pub(crate) fn new(look: Box<Look>, places: Vec<(PathBuf, usize)>, each: Duration, total: Duration, again: Duration) -> Self {
        Self { look, places, quiet: Mutex::default(), each, total, again }
    }

    /// The place `path` is in or is, where macOS asks first.
    fn place(&self, path: &Path) -> Option<PathBuf> {
        self.places.iter().find_map(|(folder, below)| {
            let place: PathBuf = path.components().take(folder.components().count() + below).collect();
            let parent = place.ancestors().nth(*below)?;
            same_path(parent, folder).then_some(place)
        })
    }

    /// Which folder `path` is, its links followed one name at a time, so that
    /// where it leads is known before it is entered.
    fn find(&self, path: &Path, enter: &Enter, turn: &Mutex<Turn>) -> Option<Found> {
        if !path.has_root() {
            return None;
        }
        let names = |path: &Path| path.components().map(|c| c.as_os_str().to_owned()).collect::<Vec<OsString>>();
        let mut left = VecDeque::from(names(path));
        let mut real = PathBuf::from("/");
        let mut id = None;
        let mut links = 0;
        while let Some(name) = left.pop_front() {
            match Path::new(&name).components().next() {
                Some(Component::RootDir) => {
                    real = PathBuf::from("/");
                    id = None;
                    continue;
                }
                Some(Component::ParentDir) => {
                    real.pop();
                    id = None;
                    continue;
                }
                Some(Component::Normal(name)) => real.push(name),
                _ => continue,
            }
            let entry = self.read(&real, enter, turn)?;
            id = Some(entry.id);
            if let Some(to) = entry.link {
                links += 1;
                if links > LINKS {
                    return None;
                }
                real.pop();
                id = None;
                names(&to).into_iter().rev().for_each(|name| left.push_front(name));
            }
        }
        let id = match id {
            Some(id) => id,
            None => self.read(&real, enter, turn)?.id,
        };
        Some(Found { id, real })
    }

    /// One read of the disk, on the asking thread: `None` when it fails, where
    /// it isn't to be asked, and when nobody waits for it any more.
    fn read(&self, path: &Path, enter: &Enter, turn: &Mutex<Turn>) -> Option<Entry> {
        if let Enter::Only(open) = enter {
            let place = self.place(path);
            if place.is_some() && !open.as_deref().zip(place.as_deref()).is_some_and(|(a, b)| same_path(a, b)) {
                return None;
            }
        }
        if self.quiet.lock().get(path).is_some_and(|until| until.is_none_or(|until| Instant::now() < until)) {
            return None;
        }
        let began = Instant::now();
        turn.lock().at = Some(path.to_path_buf());
        let entry = (self.look)(path);
        let mut turn = turn.lock();
        turn.at = None;
        if turn.left {
            // Left for want of time in all rather than here: not a slow place.
            let slow = began.elapsed() >= self.each;
            let mut quiet = self.quiet.lock();
            match slow {
                true => quiet.insert(path.to_path_buf(), Some(Instant::now() + self.again)),
                false => quiet.remove(path),
            };
            return None;
        }
        entry.ok()
    }

    /// Leave a thread that didn't answer in time, and remember where it is.
    fn leave(&self, turn: &Mutex<Turn>) {
        let mut turn = turn.lock();
        turn.left = true;
        if let Some(at) = &turn.at {
            self.quiet.lock().insert(at.clone(), None);
        }
    }
}

/// A thread that asks the disk one path at a time; it ends when dropped, once
/// the read it is at returns.
struct Asker {
    ask: mpsc::Sender<(PathBuf, Enter)>,
    told: mpsc::Receiver<Option<Found>>,
    turn: Arc<Mutex<Turn>>,
}

impl Asker {
    fn start(disk: &Arc<Disk>) -> Option<Self> {
        let (ask, asked) = mpsc::channel::<(PathBuf, Enter)>();
        let (tell, told) = mpsc::channel();
        let turn = Arc::new(Mutex::new(Turn::default()));
        let (disk, at) = (Arc::clone(disk), Arc::clone(&turn));
        let run = move || {
            while let Ok((path, enter)) = asked.recv() {
                if tell.send(disk.find(&path, &enter, &at)).is_err() {
                    return;
                }
            }
        };
        std::thread::Builder::new().name("same-folder".into()).spawn(run).ok()?;
        Some(Self { ask, told, turn })
    }
}

/// One folder, to look for among others.
pub struct Here {
    disk: Arc<Disk>,
    path: PathBuf,
    /// Which folder it is, once asked.
    found: Option<Option<Found>>,
    asker: Option<Asker>,
    /// Until when the disk is asked, from the first question on.
    until: Option<Instant>,
}

impl Here {
    pub fn new(path: &str) -> Self {
        Self::on(&DISK, path)
    }

    pub(crate) fn on(disk: &Arc<Disk>, path: &str) -> Self {
        Self { disk: Arc::clone(disk), path: written(path), found: None, asker: None, until: None }
    }

    /// The first of `folders` that is this folder: one written the same way,
    /// else one with its name but for the letter case, else any other, however
    /// it is written. The disk is asked about each in that order, until one is.
    pub fn first<'f, T>(&mut self, folders: impl IntoIterator<Item = (&'f str, T)>) -> Option<T> {
        let mut folders: Vec<(PathBuf, T)> = folders.into_iter().map(|(path, of)| (written(path), of)).collect();
        // Components leave out a trailing `/`.
        if let Some(i) = folders.iter().position(|(path, _)| path.components().eq(self.path.components())) {
            return Some(folders.swap_remove(i).1);
        }
        if folders.is_empty() {
            return None;
        }
        let (named, others): (Vec<_>, Vec<_>) = folders.into_iter().partition(|(path, _)| same_path(path, &self.path));
        let Some(here) = self.find() else { return named.into_iter().next().map(|(_, of)| of) };
        let place = self.disk.place(&here.real);
        let folders = named.into_iter().map(|f| (f, true)).chain(others.into_iter().map(|f| (f, false)));
        for ((path, of), named) in folders {
            if self.ask(&path, Enter::Only(place.clone())).map_or(named, |it| it.id == here.id) {
                return Some(of);
            }
        }
        None
    }

    /// Which folder this one is, asked once. It is being used, so it is
    /// followed wherever it leads.
    fn find(&mut self) -> Option<Found> {
        if self.found.is_none() {
            self.found = Some(self.ask(&self.path.clone(), Enter::Any));
        }
        self.found.clone().flatten()
    }

    /// Which folder `path` is, or `None` when the disk doesn't say in time.
    fn ask(&mut self, path: &Path, enter: Enter) -> Option<Found> {
        let now = Instant::now();
        let until = *self.until.get_or_insert(now + self.disk.total);
        let wait = self.disk.each.min(until.saturating_duration_since(now));
        if wait.is_zero() {
            return None;
        }
        let asker = self.asker.take().or_else(|| Asker::start(&self.disk))?;
        asker.ask.send((path.to_path_buf(), enter)).ok()?;
        match asker.told.recv_timeout(wait) {
            Ok(found) => {
                self.asker = Some(asker);
                found
            }
            Err(_) => {
                self.disk.leave(&asker.turn);
                None
            }
        }
    }
}

fn written(path: &str) -> PathBuf {
    PathBuf::from(crate::commands::expand_tilde(path))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use std::sync::Condvar;

    /// A disk that notes what it is asked, and doesn't answer below the folders
    /// it was told to be quiet about until it is let go.
    pub(crate) struct Watched {
        pub disk: Arc<Disk>,
        asked: Arc<Mutex<Vec<PathBuf>>>,
        gate: Arc<(std::sync::Mutex<bool>, Condvar)>,
    }

    impl Watched {
        pub(crate) fn new(places: Vec<(PathBuf, usize)>, quiet: Vec<PathBuf>, [each, total, again]: [u64; 3]) -> Self {
            let asked = Arc::new(Mutex::new(Vec::new()));
            let gate = Arc::new((std::sync::Mutex::new(false), Condvar::new()));
            let (notes, held) = (Arc::clone(&asked), Arc::clone(&gate));
            let watched = move |path: &Path| {
                notes.lock().push(path.to_path_buf());
                if quiet.iter().any(|gone| path.starts_with(gone)) {
                    let open = held.0.lock().unwrap();
                    drop(held.1.wait_while(open, |open| !*open).unwrap());
                }
                look(path)
            };
            let [each, total, again] = [each, total, again].map(Duration::from_millis);
            Self { disk: Arc::new(Disk::new(Box::new(watched), places, each, total, again)), asked, gate }
        }

        /// What was asked since the last time.
        pub(crate) fn asked(&self) -> Vec<PathBuf> {
            std::mem::take(&mut *self.asked.lock())
        }

        fn answer(&self) {
            *self.gate.0.lock().unwrap() = true;
            self.gate.1.notify_all();
        }
    }

    impl Drop for Watched {
        fn drop(&mut self) {
            self.answer();
        }
    }

    /// Time enough that a busy machine isn't a slow disk.
    pub(crate) const PATIENT: [u64; 3] = [20_000, 60_000, 60_000];

    /// A temp folder by its real path, and the paths below it.
    fn folder() -> (tempfile::TempDir, impl Fn(&str) -> String) {
        let tmp = tempfile::tempdir().unwrap();
        let real = std::fs::canonicalize(tmp.path()).unwrap();
        (tmp, move |name: &str| real.join(name).to_str().unwrap().to_string())
    }

    fn first<'f>(disk: &Watched, here: &str, folders: &[&'f str]) -> Option<&'f str> {
        Here::on(&disk.disk, here).first(folders.iter().map(|f| (*f, *f)))
    }

    #[test]
    fn a_name_written_the_same_way_needs_no_disk() {
        let disk = Watched::new(vec![], vec![PathBuf::from("/")], PATIENT);
        assert_eq!(first(&disk, "/w/tree", &["/w/TREE", "/w/other", "/w/tree/"]), Some("/w/tree/"));
        assert_eq!(first(&disk, "/w/tree", &[]), None);
        assert_eq!(disk.asked(), Vec::<PathBuf>::new());
    }

    #[test]
    fn the_likely_folder_is_asked_about_first_and_nothing_after_it() {
        let (_tmp, at) = folder();
        for name in ["tree", "a", "b"] {
            std::fs::create_dir(at(name)).unwrap();
        }
        std::os::unix::fs::symlink(at("tree"), at("link")).unwrap();
        std::os::unix::fs::symlink(at("link"), at("LINKED")).unwrap();
        let disk = Watched::new(vec![], vec![], PATIENT);
        let (a, link, b, folded) = (at("a"), at("link"), at("b"), at("Linked"));
        assert_eq!(first(&disk, &at("tree"), &[&a, &link, &b]), Some(link.as_str()));
        let asked = disk.asked();
        assert!(asked.contains(&PathBuf::from(&a)) && !asked.contains(&PathBuf::from(&b)), "{asked:?}");
        assert_eq!(first(&disk, &at("LINKED"), &[&a, &link, &folded]), Some(folded.as_str()));
        assert!(!disk.asked().contains(&PathBuf::from(&a)));
        // Asked once about the folder itself, however often it is looked for.
        let mut here = Here::on(&disk.disk, &at("tree"));
        assert_eq!(here.first([(a.as_str(), ())]).or_else(|| here.first([(b.as_str(), ())])), None);
        let tree = PathBuf::from(at("tree"));
        assert_eq!(disk.asked().iter().filter(|path| **path == tree).count(), 1);
    }

    #[test]
    fn links_are_followed_as_the_system_follows_them() {
        let (_tmp, at) = folder();
        std::fs::create_dir_all(at("deep/tree")).unwrap();
        std::fs::create_dir_all(at("deep/other")).unwrap();
        let link = |to: &str, name: &str| std::os::unix::fs::symlink(to, at(name)).unwrap();
        link("deep", "relative");
        link("../deep/tree", "deep/up");
        link(&at("relative"), "twice");
        link("loop-b", "loop-a");
        link("loop-a", "loop-b");
        link("/", "root");
        let disk = Watched::new(vec![], vec![], PATIENT);
        let tree = at("deep/tree");
        for same in ["relative/tree", "deep/up", "twice/up", "twice/../deep/./tree", "deep/other/../tree", "relative/up/../tree"] {
            assert_eq!(first(&disk, &at(same), &[&tree]), Some(tree.as_str()), "{same}");
            assert_eq!(std::fs::canonicalize(at(same)).unwrap(), Path::new(&tree), "{same}");
        }
        assert_eq!(first(&disk, &format!("{}{tree}", at("root")), &[&tree]), Some(tree.as_str()));
        assert_eq!(first(&disk, "/", &[&at("root")]), Some(at("root").as_str()));
        for not in ["deep", "deep/other", "loop-a", "missing", "deep/up/.."] {
            assert_eq!(first(&disk, &at(not), &[&tree]), None, "{not}");
        }
        assert_eq!(first(&disk, "deep/tree", &[&tree]), None, "relative to nothing");
    }

    /// A volume that doesn't answer holds up neither the folders beside it nor
    /// a second question, and holds one thread.
    #[test]
    fn a_folder_that_doesnt_answer_is_compared_by_name_and_left_alone() {
        let (_tmp, at) = folder();
        for name in ["tree", "gone/a", "gone/b"] {
            std::fs::create_dir_all(at(name)).unwrap();
        }
        std::os::unix::fs::symlink(at("tree"), at("link")).unwrap();
        let gone = PathBuf::from(at("gone"));
        let [each, again] = [1_500, 200];
        let disk = Watched::new(vec![], vec![gone.clone()], [each, 60_000, again]);
        let (a, b, link) = (at("gone/a"), at("gone/b"), at("link"));
        let find = || first(&disk, &at("tree"), &[&a, &b, &link]);
        let below = |asked: Vec<PathBuf>| asked.into_iter().filter(|path| path.starts_with(&gone)).collect::<Vec<_>>();
        assert_eq!(find(), Some(link.as_str()), "the next folder is still asked about");
        assert_eq!(below(disk.asked()), [gone.clone()], "asked where it went quiet, once for all below it");
        std::thread::sleep(Duration::from_millis(again + 100));
        let (b_named, asked_as) = (at("gone/B"), at("gone/b"));
        assert_eq!(first(&disk, &asked_as, &[&a, &b_named]), Some(b_named.as_str()), "by name");
        assert_eq!(find(), Some(link.as_str()));
        assert_eq!(below(disk.asked()), Vec::<PathBuf>::new(), "a thread still waits there");
        // It answers, late: left alone a while longer, then asked again.
        disk.answer();
        let answered = || disk.disk.quiet.lock().get(&gone).is_some_and(Option::is_some);
        for _ in 0..4_000 {
            if answered() {
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(answered(), "for a while");
        disk.disk.quiet.lock().insert(gone.clone(), Some(Instant::now() + Duration::from_secs(60)));
        find();
        assert_eq!(below(disk.asked()), Vec::<PathBuf>::new(), "too soon");
        disk.disk.quiet.lock().insert(gone.clone(), Some(Instant::now()));
        assert_eq!(first(&disk, &at("gone/../gone/a"), &[&b, &a]), Some(a.as_str()));
        assert!(below(disk.asked()).contains(&gone));
    }

    #[test]
    fn a_slow_disk_has_so_long_in_all() {
        let (_tmp, at) = folder();
        let slow: Vec<String> = (0..40).map(|i| at(&format!("slow-{i}"))).collect();
        std::fs::create_dir(at("tree")).unwrap();
        let disk = Watched::new(vec![], slow.iter().map(PathBuf::from).collect(), [1_000, 2_500, 60_000]);
        let began = Instant::now();
        let slow: Vec<&str> = slow.iter().map(String::as_str).collect();
        assert_eq!(first(&disk, &at("tree"), &slow), None);
        assert!(began.elapsed() < Duration::from_secs(10), "{:?}", began.elapsed());
        let asked = disk.asked().into_iter().filter(|path| path.to_str().unwrap().contains("slow-")).count();
        assert!((1..=3).contains(&asked), "{asked}");
    }

    /// Where macOS asks the person first, the disk is asked only from a folder
    /// in the same place; a link that leads there is read, not followed.
    #[test]
    fn a_place_the_person_is_asked_about_is_entered_only_from_inside() {
        let (_tmp, at) = folder();
        for name in ["Documents/old", "Documents/now", "Volumes/One/w", "Volumes/Two/w", "code/w"] {
            std::fs::create_dir_all(at(name)).unwrap();
        }
        let link = |to: &str, name: &str| std::os::unix::fs::symlink(at(to), at(name)).unwrap();
        link("Documents", "docs");
        link("Volumes/One/w", "one");
        let places = vec![(PathBuf::from(at("Documents")), 0), (PathBuf::from(at("Volumes")), 1)];
        let disk = Watched::new(places, vec![], PATIENT);
        let rows = ["Documents/old", "docs/now", "Volumes/One/w", "Volumes/Two/w", "one"].map(&at);
        let rows: Vec<&str> = rows.iter().map(String::as_str).collect();
        let entered = |disk: &Watched| {
            let inside = |path: &PathBuf| ["Documents", "Volumes/One", "Volumes/Two"].iter().find(|place| path.starts_with(at(place))).copied();
            let mut entered: Vec<_> = disk.asked().iter().filter_map(inside).collect();
            entered.dedup();
            entered
        };
        assert_eq!(first(&disk, &at("code/w/"), &rows), None);
        assert_eq!(entered(&disk), Vec::<&str>::new(), "from outside");
        assert_eq!(first(&disk, &at("documents/OLD"), &rows), Some(rows[0]), "by name");
        disk.asked();
        for (here, found, place) in [("Documents/now", 1, "Documents"), ("docs/old", 0, "Documents"), ("Volumes/One/../One/w", 2, "Volumes/One")] {
            assert_eq!(first(&disk, &at(here), &rows), Some(rows[found]), "{here}");
            assert_eq!(entered(&disk), [place], "{here}");
        }
        assert_eq!(first(&disk, &at("one"), &rows[..2]), None);
        assert_eq!(entered(&disk), ["Volumes/One"], "the folder in use, wherever it leads");
        // The Mac's own.
        let mac = Disk::new(Box::new(look), places_of_a_mac(), EACH, TOTAL, AGAIN);
        for (path, place) in [
            ("/Users/sample/Documents/a/b", Some("/Users/sample/Documents")),
            ("/Users/sample/desktop", Some("/Users/sample/desktop")),
            ("/Users/sample/Library/Mobile Documents/x", Some("/Users/sample/Library/Mobile Documents")),
            ("/Volumes/Disk/a", Some("/Volumes/Disk")),
            ("/Volumes/Disk", Some("/Volumes/Disk")),
            ("/Volumes", None),
            ("/Users/sample/Library", None),
            ("/Users/sample/code/Documents", None),
            ("/Users/other/Documents", None),
        ] {
            assert_eq!(mac.place(Path::new(path)), place.map(PathBuf::from), "{path}");
        }
    }

    fn places_of_a_mac() -> Vec<(PathBuf, usize)> {
        places(Some(Path::new("/Users/sample")))
    }
}
