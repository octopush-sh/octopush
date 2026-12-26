//! What a project holds, for the two dialogs that say it before they act
//! (#1950): "Make it a project", which moves nothing, and "Delete from
//! disk…", which can't be undone. What isn't read here isn't said there, so
//! this reads what `commands::delete_project` removes: the folder, or only the
//! link to it; the folders Octopush made for its missions, wherever they are;
//! and any other project whose files are in the way.

use crate::error::{AppError, AppResult};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

/// What is at a project's path now.
#[derive(serde::Serialize, Debug, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Place {
    /// Its folder.
    Here,
    /// A link: deleting the project removes the link, never where it leads.
    Link,
    /// Nothing: a folder deleted or moved by hand, a disk not connected.
    Gone,
}

#[derive(serde::Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectContents {
    /// Its folder, `~` for home.
    pub folder: String,
    pub place: Place,
    /// Where a [`Place::Link`] leads.
    pub leads_to: Option<String>,
    /// Some of it can't be read, so nothing in it is counted.
    pub unread: bool,
    /// Its files, what git ignores left out; `None` past [`CONTENTS_CAP`].
    pub files: Option<usize>,
    /// The first [`IGNORED_SHOWN`] things git ignores there (`.env`, `data/`),
    /// what a build makes again last, and how many more there are.
    pub ignored: Vec<String>,
    pub ignored_more: usize,
    /// Its git history is in the folder too.
    pub history: bool,
    /// Its folder is as its first commit left it: only words so far.
    pub only_words: bool,
    /// Conversations with a message in them, and the images sent there.
    pub conversations: i64,
    pub images: i64,
    /// Workspaces beside the main one.
    pub missions: usize,
    /// The missions' folders outside the project's: the ones Octopush made go
    /// with the project, the ones it only opened stay.
    pub mission_folders: Vec<String>,
    pub kept_folders: Vec<String>,
    /// Other projects in Octopush, closed ones too, that lose files: in, at or
    /// around the folder or a mission's that goes.
    pub others: Vec<String>,
    /// What Talk and crews run in its main workspace is sandboxed.
    pub sandboxed: bool,
    /// It is the Sketchbook's hidden folder, a sketch still or not.
    pub sketchbook: bool,
}

/// Past this many files the dialogs say "more than".
const CONTENTS_CAP: usize = 10_000;
const IGNORED_SHOWN: usize = 3;

pub fn read(db: &parking_lot::Mutex<crate::db::Db>, project_id: &str) -> AppResult<ProjectContents> {
    let kept = kept_by_octopush(&db.lock(), project_id)?;
    let folder = tidy(&kept.path);
    // The disk is read off the lock.
    let place = place_of(&folder);
    let held = if place == Place::Gone { Ok(Held::default()) } else { held(&folder, CONTENTS_CAP) };
    // Only a real folder takes what is inside it along.
    let goes_with_it = |other: &str| place != Place::Link && is_inside(Path::new(other), &folder);
    let outside = |managed: bool| -> Vec<String> {
        let there = kept.missions.iter().filter(|m| m.managed == managed && Path::new(&m.folder).exists());
        there.filter(|m| !goes_with_it(&m.folder)).map(|m| shown_folder(&m.folder).0).collect()
    };
    // One around a folder that goes loses the same files, and one can be at a
    // mission's folder.
    let going = kept.missions.iter().filter(|m| m.managed).map(|m| Path::new(&m.folder)).chain((place == Place::Here).then_some(folder.as_path()));
    let going: Vec<&Path> = going.collect();
    let shares = |at: &str| going.iter().any(|gone| is_inside(Path::new(at), gone) || is_inside(gone, Path::new(at)));
    let mut others: Vec<String> = kept.others.iter().filter(|(_, at)| shares(at)).map(|(name, _)| name.clone()).collect();
    others.dedup();
    let (shown, sketchbook) = shown_folder(&kept.path);
    let unread = held.is_err();
    let Held { files, ignored, ignored_more } = held.unwrap_or_default();
    Ok(ProjectContents {
        folder: shown,
        place,
        leads_to: (place == Place::Link).then(|| std::fs::canonicalize(&folder).ok()).flatten().map(|to| shown_folder(&to.to_string_lossy()).0),
        unread,
        files,
        ignored,
        ignored_more,
        history: std::fs::symlink_metadata(folder.join(".git")).is_ok_and(|m| m.is_dir()),
        only_words: crate::orchestrator::first_build::grown_since_genesis(&folder).is_none(),
        conversations: kept.conversations,
        images: kept.images,
        missions: kept.missions.len(),
        mission_folders: outside(true),
        kept_folders: outside(false),
        others,
        sandboxed: kept.sandboxed,
        sketchbook,
    })
}

/// The files a toolchain starts a project with. Its install leaves one too, so
/// no command has to be read.
const PROJECT_FILES: [&str; 18] = [
    "package.json", "deno.json", "index.html", "Cargo.toml", "go.mod", "pyproject.toml", "requirements.txt", "setup.py", "Gemfile",
    "composer.json", "pom.xml", "build.gradle", "build.gradle.kts", "Package.swift", "pubspec.yaml", "mix.exs", "CMakeLists.txt", "Makefile",
];
/// How many of a sketch's folders are looked into: a project's is among the first.
const FOLDERS_LOOKED_IN: usize = 200;

/// The sketch a Talk turn just ended in, when it is time to offer to make it a
/// project (#1950): the first time a project file is in its folder, or one
/// folder down.
pub fn sketch_to_offer(db: &parking_lot::Mutex<crate::db::Db>, workspace_id: &str) -> AppResult<Option<String>> {
    // The disk is read off the lock.
    let sketch = not_offered_yet(&db.lock(), workspace_id)?;
    Ok(sketch.filter(|s| has_project_file(Path::new(&s.path))).map(|s| s.id))
}

/// The workspace's sketch, unless it was offered ([`offered`]). Never the
/// Sketchbook, whose files are many ideas'.
pub(crate) fn not_offered_yet(db: &crate::db::Db, workspace_id: &str) -> AppResult<Option<crate::commands::ProjectInfo>> {
    let Some(workspace) = db.get_workspace(workspace_id)? else { return Ok(None) };
    let sketch = db.get_project(&workspace.project_id)?.filter(|p| p.sketch && p.path != crate::commands::sketchbook_path());
    Ok(match sketch {
        Some(sketch) if db.meta_get(&offer_key(&sketch.id))?.is_none() => Some(sketch),
        _ => None,
    })
}

/// The offer is on screen: it isn't made again, whatever the answer.
pub fn offered(db: &crate::db::Db, project_id: &str) -> AppResult<()> {
    db.meta_set(&offer_key(project_id), "1")
}

fn offer_key(project_id: &str) -> String {
    format!("sketch_offer:{project_id}")
}

/// Whether a project file is in `folder` or one folder down, those a build or
/// an install makes and hidden ones aside, and none through a link.
fn has_project_file(folder: &Path) -> bool {
    let here = |dir: &Path| PROJECT_FILES.iter().any(|name| std::fs::symlink_metadata(dir.join(name)).is_ok_and(|m| m.is_file()));
    let down = || {
        let folders = std::fs::read_dir(folder).into_iter().flatten().flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir()));
        let own = folders.filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            !name.starts_with('.') && !crate::git_ops::is_rebuildable_ignored(&name)
        });
        own.take(FOLDERS_LOOKED_IN).any(|e| here(&e.path()))
    };
    here(folder) || down()
}

struct Mission {
    folder: String,
    /// Octopush made its folder, and removes it with the mission.
    managed: bool,
}

/// What the database knows of a project.
pub(crate) struct Kept {
    path: String,
    missions: Vec<Mission>,
    /// Every other project's folders: its name, and its own or a mission's.
    others: Vec<(String, String)>,
    pub(crate) sandboxed: bool,
    conversations: i64,
    images: i64,
}

pub(crate) fn kept_by_octopush(db: &crate::db::Db, project_id: &str) -> AppResult<Kept> {
    let path = db.get_project(project_id)?.ok_or_else(|| AppError::Other(format!("project not found: {project_id}")))?.path;
    let (mut missions, mut sandboxed) = (Vec::new(), false);
    for w in db.list_workspaces(project_id)? {
        let folder = w.worktree_path.unwrap_or_else(|| path.clone());
        if crate::commands::is_project_root(&path, &folder) {
            sandboxed = db.active_mission_for_workspace(&w.id)?.is_some_and(|m| m.exec_isolation == "sandbox");
        } else {
            missions.push(Mission { folder, managed: db.is_workspace_managed(&w.id)? });
        }
    }
    let (conversations, images) = db.project_talk_counts(project_id)?;
    Ok(Kept { path, missions, others: db.other_projects_folders(project_id)?, sandboxed, conversations, images })
}

/// A project's folder as a dialog names it, `~` for home, and whether it is
/// the Sketchbook's.
pub(crate) fn shown_folder(path: &str) -> (String, bool) {
    let shown = dirs::home_dir().and_then(|h| Some(format!("~/{}", Path::new(path).strip_prefix(h).ok()?.display())));
    (shown.unwrap_or_else(|| path.to_string()), path == crate::commands::sketchbook_path())
}

/// `path` without a trailing `/`, which would read a link as its folder.
fn tidy(path: &str) -> PathBuf {
    Path::new(path).components().collect()
}

fn place_of(folder: &Path) -> Place {
    match folder.try_exists() {
        // A link to nothing too.
        Ok(false) => Place::Gone,
        _ if folder.is_symlink() => Place::Link,
        _ => Place::Here,
    }
}

/// Remove a project's folder, for good: what [`read`] said goes. A link goes
/// alone, and a folder that isn't there is no error. One that can't be looked
/// at is, so its row isn't dropped as if it had gone.
pub fn remove_folder(path: &str) -> AppResult<()> {
    let folder = tidy(path);
    let failed = |e: std::io::Error| AppError::Other(format!("failed to delete project directory '{path}': {e}"));
    // `remove_dir_all` doesn't follow a link: it removes it.
    if folder.try_exists().map_err(failed)? { std::fs::remove_dir_all(&folder).map_err(failed) } else { Ok(()) }
}

/// Whether `path`, or a folder it is in, is `folder`, by what the disk says:
/// a link, another case or another form of an accent is the same folder.
fn is_inside(path: &Path, folder: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    let id = |p: &Path| std::fs::metadata(p).ok().map(|m| (m.dev(), m.ino()));
    let (Ok(path), Some(folder)) = (std::fs::canonicalize(path), id(folder)) else { return false };
    path.ancestors().any(|a| id(a) == Some(folder))
}

/// The walk of a project's own files: hidden ones too, what git ignores left
/// out. Only the ignore files inside the project count, since one in a folder
/// above it says nothing of it, and `.git` is never entered.
pub(crate) fn walk(folder: &Path) -> ignore::WalkBuilder {
    let mut walk = ignore::WalkBuilder::new(folder);
    walk.hidden(false).ignore(false).parents(false).git_global(false).require_git(false);
    walk.filter_entry(|e| e.depth() == 0 || e.file_name() != ".git");
    walk
}

#[derive(Default, Debug, PartialEq)]
struct Held {
    files: Option<usize>,
    ignored: Vec<String>,
    ignored_more: usize,
}

/// What a folder holds. Everything in it but `.git` is a file counted or a
/// thing git ignores, a folder of those once, as `dir/`; past `cap` files only
/// the ignored things at its top are named. An error when some of it can't be
/// read.
fn held(folder: &Path, cap: usize) -> std::io::Result<Held> {
    let (files, seen) = match seen_in(folder, None, cap)? {
        (n, seen) if n <= cap => (Some(n), seen),
        _ => (None, seen_in(folder, Some(1), usize::MAX)?.1),
    };
    let mut ignored = Vec::new();
    for (dir, _) in seen.iter().filter(|(at, is_dir)| *is_dir && (files.is_some() || at == folder)) {
        for child in std::fs::read_dir(dir)? {
            let child = child?;
            let (at, is_dir) = (child.path(), child.file_type()?.is_dir());
            // Finder's own note is nobody's file.
            if [".git", ".DS_Store"].iter().any(|n| child.file_name() == *n) || seen.contains(&(at.clone(), is_dir)) {
                continue;
            }
            let name = at.strip_prefix(folder).unwrap_or(&at).display().to_string();
            ignored.push(if is_dir { format!("{name}/") } else { name });
        }
    }
    ignored.sort_by_key(|name| (crate::git_ops::is_rebuildable_ignored(name), name.matches('/').count(), name.clone()));
    let ignored_more = ignored.len().saturating_sub(IGNORED_SHOWN);
    ignored.truncate(IGNORED_SHOWN);
    Ok(Held { files, ignored, ignored_more })
}

/// What the walk sees, folders marked, and how many files that is, stopping
/// past `cap`.
fn seen_in(folder: &Path, depth: Option<usize>, cap: usize) -> std::io::Result<(usize, HashSet<(PathBuf, bool)>)> {
    let (mut files, mut seen) = (0, HashSet::new());
    for entry in walk(folder).max_depth(depth).build() {
        let entry = match entry {
            Ok(entry) => entry,
            // Deleted since it was listed, or an ignore file's own bad line.
            Err(e) if e.io_error().is_none_or(|e| e.kind() == std::io::ErrorKind::NotFound) => continue,
            Err(e) => return Err(e.into_io_error().unwrap_or_else(|| std::io::ErrorKind::Other.into())),
        };
        // The folder itself may be a link the walk went through.
        let is_dir = entry.depth() == 0 || entry.file_type().is_some_and(|t| t.is_dir());
        files += usize::from(!is_dir);
        seen.insert((entry.into_path(), is_dir));
        if files > cap {
            break;
        }
    }
    Ok((files, seen))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn write(at: PathBuf, text: &str) {
        std::fs::create_dir_all(at.parent().unwrap()).unwrap();
        std::fs::write(at, text).unwrap();
    }

    fn of(files: Option<usize>, ignored: &[&str], ignored_more: usize) -> Held {
        Held { files, ignored: ignored.iter().map(|s| s.to_string()).collect(), ignored_more }
    }

    #[test]
    fn every_file_is_counted_or_named_as_ignored() {
        let tmp = tempfile::tempdir().unwrap();
        // An ignore file above the project hides nothing of it.
        write(tmp.path().join(".gitignore"), "*\n");
        let app = tmp.path().join("app");
        for (at, text) in [
            (".gitignore", ".env\ndata/\nnode_modules/\n*.log\n.DS_Store\n"), ("src/main.js", "x"), (".hidden", "x"), (".git/HEAD", "x"), (".DS_Store", "x"),
            (".env", "KEY=1"), ("data/a.csv", "1"), ("data/b.csv", "2"), ("node_modules/x/index.js", "x"), ("src/deep/run.log", "x"),
        ] {
            write(app.join(at), text);
        }
        // Finder's note isn't one of them.
        assert_eq!(held(&app, 10).unwrap(), of(Some(3), &[".env", "data/", "src/deep/run.log"], 1), "what a build makes again comes last");
        assert_eq!(held(&app, 2).unwrap(), of(None, &[".env", "data/", "node_modules/"], 0), "past the cap, only what is at the top");
        assert_eq!(crate::orchestrator::first_build::project_files(&app, 10), Some(3));
        assert_eq!(crate::orchestrator::first_build::project_files(&app, 2), None);
    }

    #[test]
    fn a_project_file_is_seen_at_the_top_and_one_folder_down() {
        let seen = |files: &[&str]| {
            let tmp = tempfile::tempdir().unwrap();
            files.iter().for_each(|at| write(tmp.path().join(at), "x"));
            has_project_file(tmp.path())
        };
        for at in ["package.json", "index.html", "Cargo.toml", "go.mod", "pyproject.toml", "web/package.json"] {
            assert!(seen(&["notes.md", at]), "{at}");
        }
        for at in ["notes.md", "week.csv", "a/b/package.json", "node_modules/package.json", "dist/index.html", ".cache2/package.json", "package.json.md"] {
            assert!(!seen(&["notes.md", at]), "{at}");
        }
        // Not through a link, to a folder or to the file: it is something else's.
        let (tmp, other) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        write(other.path().join("package.json"), "x");
        symlink(other.path(), tmp.path().join("other")).unwrap();
        symlink(other.path().join("package.json"), tmp.path().join("package.json")).unwrap();
        assert!(!has_project_file(tmp.path()) && !has_project_file(&tmp.path().join("nowhere")));
    }

    #[test]
    fn a_folder_that_cant_be_read_whole_is_not_counted() {
        let tmp = tempfile::tempdir().unwrap();
        write(tmp.path().join("open.txt"), "x");
        write(tmp.path().join("shut/a.txt"), "x");
        let shut = tmp.path().join("shut");
        std::fs::set_permissions(&shut, PermissionsExt::from_mode(0o000)).unwrap();
        // Root reads anything.
        let hidden = std::fs::read_dir(&shut).is_err();
        assert_eq!(held(tmp.path(), 10).is_err(), hidden);
        std::fs::set_permissions(&shut, PermissionsExt::from_mode(0o755)).unwrap();
    }

    #[test]
    fn a_link_goes_alone_and_what_isnt_there_is_no_error() {
        let tmp = tempfile::tempdir().unwrap();
        let (real, link) = (tmp.path().join("real"), tmp.path().join("link"));
        write(real.join("a.txt"), "x");
        symlink(&real, &link).unwrap();
        assert_eq!((place_of(&real), place_of(&link), place_of(&tmp.path().join("gone"))), (Place::Here, Place::Link, Place::Gone));
        // Written with a trailing `/` it is the same link.
        remove_folder(&format!("{}/", link.display())).unwrap();
        assert!(!link.is_symlink() && real.join("a.txt").exists());
        remove_folder(&link.to_string_lossy()).unwrap();
        remove_folder(&real.to_string_lossy()).unwrap();
        assert!(!real.exists());
        // A link to nothing is as good as gone.
        symlink(&real, &link).unwrap();
        assert_eq!(place_of(&link), Place::Gone);
    }
}
