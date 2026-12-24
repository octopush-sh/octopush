use super::merges::*;
use super::*;
use crate::db::Db;
use parking_lot::Mutex;
use rusqlite::params;
use serde_json::{json, Value};
use std::path::Path;

const P: &str = "/tmp/octo-production";

fn at(s: &str) -> i64 {
    epoch_ms(s).expect(s)
}

fn test_db() -> Db {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    let db = Db::open(tmp.path()).unwrap();
    db.insert_project("p1", "sample-project", P).unwrap();
    db
}

/// A build mission `id` on workspace and branch `id`, started at `created`.
fn mission(db: &Db, project: &str, id: &str, created: &str) {
    db.insert_workspace(id, project, id, "", id, Some(&format!("/tmp/wt/{id}")), "", None).unwrap();
    db.insert_mission(id, Some(id), project, "build", id, "active", None, "worktree", "none", "{}").unwrap();
    db.conn_ref().execute("UPDATE missions SET created_at = ?2 WHERE id = ?1", params![id, created]).unwrap();
}

fn archive(db: &Db, id: &str, when: &str) {
    db.archive_workspace(id).unwrap();
    db.conn_ref().execute("UPDATE missions SET archived_at = ?2 WHERE id = ?1", params![id, when]).unwrap();
}

fn pr(branch: &str, merged_at: &str) -> Value {
    json!({
        "headRefName": branch, "headRefOid": "a".repeat(40), "createdAt": "2026-01-01T00:00:00Z",
        "mergedAt": merged_at, "isCrossRepository": false,
    })
}

/// A full answer: `RECENT_LIMIT` pull requests of other branches, the oldest
/// opened at `oldest`.
fn full(oldest: &str) -> Vec<Value> {
    let mut prs: Vec<Value> = (0..RECENT_LIMIT).map(|i| pr(&format!("other-{i}"), "2026-06-14T00:00:00Z")).collect();
    prs.iter_mut().for_each(|v| v["createdAt"] = oldest.into());
    prs
}

fn read(db: &Db, project: &str, prs: &[Value], read_at: &str) {
    db.record_merges(project, &MergedRead::parse(prs, at(read_at), RECENT_LIMIT), None, &|_| false).unwrap();
}

/// A settled run of `crew` in mission `id`: its id and its one stage's.
fn run(db: &Db, id: &str, crew: &str) -> (String, String) {
    db.conn_ref()
        .execute_batch(&format!(
            "INSERT OR IGNORE INTO pipelines (id, name, created_at) VALUES ('{crew}', 'Crew {crew}', '');
             INSERT OR IGNORE INTO pipeline_stages (id, pipeline_id, position, role, agent_model, substrate)
             VALUES ('stage-{crew}', '{crew}', 0, 'plan', 'm', 'api');"
        ))
        .unwrap();
    let run = db.create_run(id, crew, "task", None, None, &[]).unwrap();
    db.conn_ref().execute("UPDATE runs SET status = 'completed' WHERE id = ?1", params![run]).unwrap();
    let stage = db.list_run_stages(&run).unwrap().pop().unwrap().id;
    (run, stage)
}

fn spend(db: &Db, mission: &str, surface: &str, source: &str, usd: f64, basis: &str) {
    db.conn_ref()
        .execute(
            "INSERT INTO spend_events (ts_utc, surface, project_id, workspace_id, mission_id, source_id, model_raw, model, input_tokens, cost_usd, cost_basis)
             VALUES ('2026-05-01T00:00:00+00:00', ?2, 'p1', ?1, ?1, ?3, 'm', 'm', 10, ?4, ?5)",
            params![mission, surface, source, usd, basis],
        )
        .unwrap();
}

const FROM: &str = "2026-06-01T00:00:00.000Z";
const TO: &str = "2026-07-01T00:00:00.000Z";
const BEFORE: &str = "2026-05-02T00:00:00.000Z";

fn june(db: &Db, crew: Option<&str>) -> ProductionMetrics {
    let rows = db.production_rows(Some("p1"), crew, at(BEFORE)).unwrap();
    rows.metrics(crew, (at(FROM), at(TO)), Some(at(BEFORE)), &|_| true)
}

fn ids(named: &[Named]) -> Vec<&str> {
    named.iter().map(|n| n.id.as_str()).collect()
}

#[test]
fn an_empty_logbook_has_no_figures() {
    let nothing = ProductionMetrics { crews: vec![], to_read: vec![], current: Default::default(), previous: Some(Default::default()) };
    assert_eq!(june(&test_db(), None), nothing);
    let all_time = test_db().production_rows(None, None, at("2000-01-01T00:00:00+00:00")).unwrap();
    assert_eq!(all_time.metrics(None, (0, at(TO)), None, &|_| true).previous, None);
}

#[test]
fn the_backend_refuses_the_metrics_without_pro() {
    use crate::entitlement::Entitlement;
    let db = Mutex::new(test_db());
    let ask = |plan: Option<&str>, from: &str| {
        crate::commands::production_metrics_in(&Entitlement::for_plan(plan), &db, None, None, from, TO, None)
    };
    match ask(None, FROM) {
        Err(crate::error::AppError::UpgradeRequired { feature, .. }) => assert_eq!(feature, "logbook.reports"),
        other => panic!("not refused: {other:?}"),
    }
    assert!(ask(Some("pro"), FROM).is_ok());
    assert!(ask(Some("pro"), "last week").unwrap_err().to_string().contains("'last week'"));
    // The command asks for the real plan, and the read behind it is gated too.
    let commands = include_str!("../commands.rs");
    assert!(commands.contains("production_metrics_in(&entitlement, &state.db"));
    let read = &commands[commands.find("pub async fn read_merges(").unwrap()..];
    assert!(read[..200].contains("require_logbook_reports()?;"));
}

#[test]
fn a_database_from_before_the_columns_loads_and_its_missions_read_as_unchecked() {
    let tmp = tempfile::NamedTempFile::new().unwrap();
    {
        let db = Db::open(tmp.path()).unwrap();
        db.insert_project("p1", "sample-project", P).unwrap();
        mission(&db, "p1", "old", "2026-06-02T00:00:00+00:00");
        archive(&db, "old", "2026-06-03T00:00:00+00:00");
        db.conn_ref()
            .execute_batch(
                "ALTER TABLE missions DROP COLUMN pr_merged_at; ALTER TABLE missions DROP COLUMN pr_checked_at;
                 ALTER TABLE projects DROP COLUMN merges_read_at;",
            )
            .unwrap();
    }
    let db = Db::open(tmp.path()).unwrap();
    assert_eq!(db.get_mission("old").unwrap().unwrap().title, "old", "the old row loads");
    let f = june(&db, None).current;
    assert_eq!((f.missions, f.opened, f.shipped, f.unmerged, f.unchecked), (1, 1, 0, 0, 1), "not known, never unmerged");
    // The first read dates it: the app was closed when it merged.
    read(&db, "p1", &[pr("old", "2026-06-02T12:00:00Z")], "2026-06-20T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.shipped, f.unchecked, f.lead_median_secs), (1, 0, Some(12 * 3600)));
}

#[test]
fn throughput_counts_opened_shipped_and_archived_unmerged() {
    let db = test_db();
    mission(&db, "p1", "shipped", "2026-05-20T00:00:00+00:00"); // opened the period before
    mission(&db, "p1", "open", "2026-06-05T00:00:00+00:00");
    mission(&db, "p1", "dropped", "2026-06-06T00:00:00+00:00");
    archive(&db, "dropped", "2026-06-08T00:00:00+00:00");
    read(&db, "p1", &[pr("shipped", "2026-06-03T00:00:00Z")], "2026-06-09T00:00:00Z");
    let m = june(&db, None);
    let f = &m.current;
    assert_eq!((f.missions, f.opened, f.shipped, f.unmerged, f.unchecked, f.without_merge), (3, 2, 1, 1, 0, 2));
    assert_eq!(m.previous.unwrap().opened, 1, "the shipped one was opened the period before");
}

/// Case A of the review: six missions merged on 10 June, last read on 3 June.
#[test]
fn case_a_merges_since_the_last_read_make_the_project_due_a_read() {
    let db = test_db();
    let six = ["a1", "a2", "a3", "a4", "a5", "a6"];
    for id in six {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
    }
    read(&db, "p1", &[], "2026-06-03T00:00:00Z");
    let m = june(&db, None);
    assert_eq!(ids(&m.to_read), ["p1"]);
    assert_eq!((m.current.shipped, m.current.without_merge), (0, 6), "all six are provisional");
    read(&db, "p1", &six.map(|b| pr(b, "2026-06-10T00:00:00Z")), "2026-06-11T00:00:00Z");
    let m = june(&db, None);
    assert_eq!((m.current.shipped, m.current.without_merge), (6, 0));
    assert_eq!(ids(&m.to_read), [] as [&str; 0], "every one has its merge: nothing left to ask");
}

/// Case B: archived while its pull request is in review, merged the next day.
#[test]
fn case_b_an_archived_mission_that_merges_later_leaves_the_unmerged_spend() {
    let db = test_db();
    mission(&db, "p1", "b", "2026-06-02T00:00:00+00:00");
    spend(&db, "b", "talk", "b", 9.0, "computed");
    read(&db, "p1", &[], "2026-06-03T00:00:00Z");
    archive(&db, "b", "2026-06-04T00:00:00+00:00");
    let f = june(&db, None).current;
    assert_eq!((f.unmerged, f.unchecked), (0, 1), "no read since it was archived");
    read(&db, "p1", &[], "2026-06-04T12:00:00Z");
    let m = june(&db, None);
    assert_eq!((m.current.unmerged, m.current.unmerged_usd), (1, 9.0));
    assert_eq!((ids(&m.to_read), m.current.without_merge), (vec!["p1"], 1), "and still due a read");
    read(&db, "p1", &[pr("b", "2026-06-05T00:00:00Z")], "2026-06-06T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.shipped, f.shipped_usd, f.unmerged, f.unmerged_usd), (1, 9.0, 0, 0.0));
}

#[test]
fn a_mission_of_the_period_before_alone_makes_the_project_due_a_read() {
    let db = test_db();
    mission(&db, "p1", "may", "2026-05-10T00:00:00+00:00");
    archive(&db, "may", "2026-05-12T00:00:00+00:00");
    let m = june(&db, None);
    assert_eq!((m.current.missions, m.previous.unwrap().unchecked), (0, 1));
    assert_eq!(ids(&m.to_read), ["p1"]);
    // One older than both periods asks for nothing.
    let db = test_db();
    mission(&db, "p1", "april", "2026-04-10T00:00:00+00:00");
    assert_eq!(june(&db, None).to_read, vec![]);
}

#[test]
fn a_full_answer_says_nothing_of_a_pull_request_that_may_be_older() {
    let db = test_db();
    let after = ["made-here", "on-a-pr", "on-an-old-branch"];
    for id in after {
        mission(&db, "p1", id, "2026-06-12T00:00:00+00:00");
    }
    db.conn_ref()
        .execute_batch(
            "UPDATE missions SET git_isolation = 'pr' WHERE id = 'on-a-pr';
             UPDATE workspaces SET created_branch = 0 WHERE id = 'on-an-old-branch';",
        )
        .unwrap();
    for id in after {
        archive(&db, id, "2026-06-13T00:00:00+00:00");
    }
    read(&db, "p1", &full("2026-06-10T00:00:00Z"), "2026-06-15T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.unmerged, f.unchecked), (1, 2), "only the one whose branch Octopush made");
}

#[test]
fn a_mission_ships_once_at_its_first_merge_and_stays_shipped_when_reopened() {
    let db = test_db();
    mission(&db, "p1", "a", "2026-06-02T00:00:00+00:00");
    // Two pull requests from its branch, the latest first, as `gh` lists them.
    read(&db, "p1", &[pr("a", "2026-06-20T00:00:00Z"), pr("a", "2026-06-04T00:00:00Z")], "2026-06-21T00:00:00Z");
    archive(&db, "a", "2026-06-21T00:00:00+00:00");
    db.restore_workspace("a").unwrap();
    archive(&db, "a", "2026-06-25T00:00:00+00:00");
    read(&db, "p1", &[pr("a", "2026-06-24T00:00:00Z")], "2026-06-26T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.missions, f.shipped, f.unmerged), (1, 1, 0));
    assert_eq!(f.lead_median_secs, Some(2 * 86_400), "the first merge, not the last");
}

#[test]
fn nine_in_ten_lead_times_are_at_most_the_p90() {
    let hour = 3_600_000;
    for n in 1..=23_i64 {
        let missions: Vec<MissionOutcome> =
            (1..=n).map(|h| MissionOutcome { project: "p".into(), merged_at: Some(h * hour), ..Default::default() }).collect();
        let projects = HashMap::from([("p".to_string(), MissionProject::default())]);
        let rows = ProductionRows { missions, projects, ..Default::default() };
        let p90 = rows.metrics(None, (0, 100 * hour), None, &|_| true).current.lead_p90_secs.unwrap() / 3600;
        assert!(p90 * 10 >= n * 9 && (p90 - 1) * 10 < n * 9, "{p90} h of {n} missions of 1 to {n} hours");
    }
}

#[test]
fn a_merge_belongs_to_the_mission_that_was_running_and_a_fork_needs_its_commit_here() {
    use Verdict::*;
    let m = |id: &str, created: &str| BranchMission {
        id: id.into(),
        workspace_id: "w".into(),
        branch: "fix-typo".into(),
        created_at: at(created),
        merged: false,
        new_branch: true,
    };
    let missions = [m("first", "2026-06-01T00:00:00Z"), m("second", "2026-06-10T00:00:00Z")];
    let says = |prs: &[Value], limit: usize, local: bool| -> Vec<Verdict> {
        verdicts(&missions, &MergedRead::parse(prs, 0, limit), &|_| local).into_iter().map(|(_, v)| v).collect()
    };
    assert_eq!(says(&[pr("fix-typo", "2026-05-01T00:00:00Z")], 300, true), [NotMerged, NotMerged], "merged before either started");
    let june5 = Merged(at("2026-06-05T00:00:00Z"));
    assert_eq!(says(&[pr("fix-typo", "2026-06-05T00:00:00Z")], 300, false), [june5, NotMerged]);
    // GitHub's "Update branch" leaves a head commit this repository never saw,
    // so a fork's pull request can't be told from a stranger's.
    let mut fork = pr("fix-typo", "2026-06-12T00:00:00Z");
    fork["isCrossRepository"] = true.into();
    assert_eq!(says(std::slice::from_ref(&fork), 300, false), [NotMerged, CantTell]);
    assert_eq!(says(&[fork], 300, true), [NotMerged, Merged(at("2026-06-12T00:00:00Z"))]);
    // A full answer: the second mission's branch is older than the mission.
    let mut other = pr("other", "2026-05-25T00:00:00Z");
    other["createdAt"] = "2026-05-20T00:00:00Z".into();
    assert_eq!(says(&[other], 1, true), [NotMerged, CantTell]);
}

/// Two crews in each mission, some of it done in Talk: neither carries the
/// other's part.
#[test]
fn a_crew_costs_only_what_its_own_runs_spent() {
    let db = test_db();
    mission(&db, "p1", "shared", "2026-06-02T00:00:00+00:00");
    let (_, planned) = run(&db, "shared", "planner");
    let (built_run, built) = run(&db, "shared", "builder");
    db.create_run("shared", "planner", "a draft never started", None, None, &[]).unwrap();
    spend(&db, "shared", "direct", &planned, 1.0, "computed");
    spend(&db, "shared", "direct", &built, 7.0, "computed");
    spend(&db, "shared", "direct", &built_run, 0.5, "computed"); // history reconciled on the run
    spend(&db, "shared", "talk", "shared", 1.5, "computed");
    read(&db, "p1", &[pr("shared", "2026-06-03T00:00:00Z")], "2026-06-04T00:00:00Z");
    let usd = |crew: Option<&str>| {
        let f = june(&db, crew).current;
        (f.shipped, f.shipped_priced, f.shipped_usd)
    };
    assert_eq!((usd(None), usd(Some("planner")), usd(Some("builder"))), ((1, 1, 10.0), (1, 1, 1.0), (1, 1, 7.5)));
    let names: Vec<String> = june(&db, Some("planner")).crews.into_iter().map(|c| c.name).collect();
    assert_eq!(names, ["Crew builder", "Crew planner"], "both stay on offer");
    let gone = june(&db, Some("gone"));
    assert_eq!(gone.current.missions, 0);
    assert!(gone.crews.iter().any(|c| c.id == "gone" && c.name == "Deleted crew"), "so does the chosen one");
}

/// A Codex stage stopped before it reports usage writes no ledger row, only
/// the flag: with $0.02 of other spend the mission is not a $0.02 mission.
#[test]
fn a_stage_that_never_reported_its_usage_makes_the_cost_unknown() {
    let db = test_db();
    mission(&db, "p1", "silent", "2026-06-02T00:00:00+00:00");
    let (_, stopped) = run(&db, "silent", "codex");
    let (_, other) = run(&db, "silent", "claude");
    db.set_run_stage_usage_unreported(&stopped).unwrap();
    spend(&db, "silent", "direct", &other, 0.02, "computed");
    read(&db, "p1", &[pr("silent", "2026-06-03T00:00:00Z")], "2026-06-04T00:00:00Z");
    let priced = |crew: Option<&str>| {
        let f = june(&db, crew).current;
        (f.shipped, f.shipped_priced, f.shipped_usd)
    };
    assert_eq!(priced(None), (1, 0, 0.0));
    assert_eq!((priced(Some("codex")), priced(Some("claude"))), ((1, 0, 0.0), (1, 1, 0.02)), "only the crew it happened to");
}

#[test]
fn an_unknown_cost_is_left_out_and_an_early_end_is_marked() {
    let db = test_db();
    for id in ["priced", "part-unpriced", "plan-zero", "nothing", "dropped", "dropped-unpriced"] {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
    }
    archive(&db, "dropped", "2026-06-03T00:00:00+00:00");
    archive(&db, "dropped-unpriced", "2026-06-03T00:00:00+00:00");
    // Work a Claude plan covers is booked at API rates, like any other row,
    // and counts whole, whenever it was spent.
    for (id, usd, basis) in [
        ("priced", 1.5, "computed"),
        ("priced", 2.0, "provider"),
        ("part-unpriced", 4.0, "computed"),
        ("part-unpriced", 0.0, "unpriced"),
        ("plan-zero", 0.0, "subscription"),
        ("dropped", 0.75, "computed"),
        ("dropped-unpriced", 0.0, "unpriced"),
    ] {
        spend(&db, id, "run", id, usd, basis);
    }
    db.conn_ref().execute("UPDATE spend_events SET ended_early = 1 WHERE cost_usd IN (2.0, 4.0)", []).unwrap();
    let shipped = ["priced", "part-unpriced", "plan-zero", "nothing"].map(|b| pr(b, "2026-06-03T00:00:00Z"));
    read(&db, "p1", &shipped, "2026-06-04T00:00:00Z");
    let f = june(&db, None).current;
    assert_eq!((f.shipped, f.shipped_priced, f.shipped_usd, f.shipped_estimated_calls), (4, 1, 3.5, 1));
    assert_eq!((f.unmerged, f.unmerged_priced, f.unmerged_usd, f.unmerged_estimated_calls), (2, 1, 0.75, 0));
}

#[test]
fn a_period_cuts_by_instant_whatever_the_offset() {
    let db = test_db();
    // 02:30 on 1 June in Karachi is still May by UTC; 19:30 on 31 May in
    // Bogotá is already June.
    mission(&db, "p1", "may", "2026-06-01T02:30:00+05:00");
    mission(&db, "p1", "june", "2026-05-31T19:30:00-05:00");
    mission(&db, "p1", "first-instant", "2026-06-01T00:00:00+00:00");
    mission(&db, "p1", "last-instant", "2026-07-01T00:00:00+00:00");
    mission(&db, "p1", "past-it", "2026-07-01T00:00:00.500+00:00");
    let m = june(&db, None);
    assert_eq!((m.current.opened, m.previous.unwrap().opened), (3, 1), "each instant is in exactly one period");
}

#[test]
fn only_missions_that_can_ship_are_counted() {
    // The query's intents are the ones `mission::delivers` names.
    for intent in crate::mission::INTENTS {
        assert_eq!(crate::db::DELIVERING_MISSIONS.contains(&format!("'{intent}'")), crate::mission::delivers(intent), "{intent}");
    }
    let db = test_db();
    let set = |id: &str, column: &str, value: &str| {
        db.conn_ref().execute(&format!("UPDATE missions SET {column} = ?2 WHERE id = ?1"), params![id, value]).unwrap();
    };
    for id in ["counted", "a-review", "read-only", "main"] {
        mission(&db, "p1", id, "2026-06-02T00:00:00+00:00");
    }
    set("a-review", "intent", "review");
    set("read-only", "git_isolation", "readonly");
    db.set_workspace_worktree_path("main", P).unwrap();
    assert_eq!(june(&db, None).current.missions, 1);
    // A deleted workspace takes its mission with it, and its runs.
    db.delete_workspace("counted").unwrap();
    assert_eq!(june(&db, None).current.missions, 0);
}

#[test]
fn a_project_no_read_can_settle_stands_apart() {
    let db = test_db();
    db.insert_project("p2", "elsewhere", "/tmp/octo-elsewhere").unwrap();
    db.insert_project("p3", "closed", "/tmp/octo-closed").unwrap();
    for (project, id) in [("p1", "here"), ("p2", "there"), ("p3", "was-shipped"), ("p3", "was-open")] {
        mission(&db, project, id, "2026-06-02T00:00:00+00:00");
    }
    read(&db, "p3", &[pr("was-shipped", "2026-06-03T00:00:00Z")], "2026-06-04T00:00:00Z");
    archive(&db, "was-open", "2026-06-05T00:00:00+00:00");
    db.close_project("p3").unwrap();
    let all = |on_github: &dyn Fn(&str) -> bool| {
        db.production_rows(None, None, at(BEFORE)).unwrap().metrics(None, (at(FROM), at(TO)), Some(at(BEFORE)), on_github)
    };
    let m = all(&|path| path == P);
    let f = &m.current;
    assert_eq!((f.missions, f.opened, f.shipped, f.unchecked, f.out_of_reach), (2, 2, 1, 1, 2));
    assert_eq!(ids(&m.to_read), ["p1"], "only an open project on GitHub is read");
    // Read once, a host this can't name (an enterprise GitHub) is in reach.
    read(&db, "p2", &[], "2026-06-04T00:00:00Z");
    assert_eq!(ids(&all(&|path| path == P).to_read), ["p2", "p1"], "by name");
}

/// Answers `Ask` from `answer`, one command at a time.
macro_rules! ask {
    ($answer:expr) => {
        &|command: String| {
            let out: Option<String> = $answer(command);
            Box::pin(async move { out.map(String::into_bytes) })
        }
    };
}

#[tokio::test]
async fn a_read_is_dated_before_gh_answers() {
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "a", "2026-06-02T00:00:00+00:00");
    // Archived while `gh` was running: its merge may not be in the answer.
    let ask: Ask = ask!(|_| {
        std::thread::sleep(std::time::Duration::from_millis(5));
        db.lock().archive_workspace("a").unwrap();
        Some("[]".to_string())
    });
    assert!(read_recent(&db, "p1", Path::new(P), ask).await.is_some());
    let rows = db.lock().production_rows(None, None, at(BEFORE)).unwrap();
    let f = rows.metrics(None, (at(BEFORE), chrono::Utc::now().timestamp_millis()), None, &|_| true).current;
    assert_eq!((f.unmerged, f.unchecked), (0, 1));
}

/// Case C: its pull request is older than the oldest of the 300, so the recent
/// read misses its merge. It stays unchecked, and asking by branch finds it.
#[tokio::test]
async fn case_c_a_merge_the_recent_read_misses_is_found_by_branch() {
    let day = |n: i64| rfc3339(chrono::Utc::now().timestamp_millis() - n * 86_400_000).unwrap();
    let db = Mutex::new(test_db());
    mission(&db.lock(), "p1", "slow", &day(40));
    let figures = || {
        let rows = db.lock().production_rows(None, None, 0).unwrap();
        rows.metrics(None, (0, chrono::Utc::now().timestamp_millis()), None, &|_| true).current
    };
    assert!(read_recent(&db, "p1", Path::new(P), ask!(|_| Some("[]".into()))).await.is_some());
    assert_eq!(figures().unchecked, 0, "a read that held every merge");
    let (recent, slow) = (json!(full(&day(10))).to_string(), json!([pr("slow", &day(1))]).to_string());
    assert!(read_recent(&db, "p1", Path::new(P), ask!(|_| Some(recent.clone()))).await.is_some());
    assert_eq!((figures().shipped, figures().unchecked), (0, 1), "never quietly unshipped");
    let by_branch: Ask = ask!(|c: String| Some(if c.contains("--head 'slow'") { slow.clone() } else { recent.clone() }));
    assert!(read_for_logbook(&db, "p1", Path::new(P), by_branch).await);
    assert_eq!((figures().shipped, figures().unchecked, figures().lead_median_secs), (1, 0, Some(39 * 86_400)));
}

#[tokio::test]
async fn a_bounded_number_of_branches_is_asked_the_longest_unchecked_first() {
    let day = |n: i64| rfc3339(chrono::Utc::now().timestamp_millis() - n * 86_400_000).unwrap();
    let db = Mutex::new(test_db());
    {
        let db = db.lock();
        for i in 0..24 {
            mission(&db, "p1", &format!("old-{i:02}"), &day(60 - i));
        }
        mission(&db, "p1", "recent", &day(2));
        mission(&db, "p1", "ancient", &day(400));
        // Checked once already: it waits behind those never checked.
        db.conn_ref().execute("UPDATE missions SET pr_checked_at = ?1 WHERE id = 'old-00'", params![day(5)]).unwrap();
    }
    let (recent, merged) = (json!(full(&day(10))).to_string(), json!([pr("old-02", &day(40))]).to_string());
    let commands = Mutex::new(Vec::new());
    let ask: Ask = ask!(|command: String| {
        commands.lock().push(command.clone());
        // Of the branches, the second merged, the third failed, the rest have none.
        let of = |i: usize| match i {
            1 => merged.clone(),
            2 => "null".to_string(),
            _ => "[]".to_string(),
        };
        let heads = command.matches("--head").count();
        Some(if heads == 0 { recent.clone() } else { (0..heads).map(of).collect::<Vec<_>>().join("\n") })
    });
    assert!(read_for_logbook(&db, "p1", Path::new(P), ask).await);
    let asked = commands.lock().clone();
    assert_eq!(asked.len(), 2, "the recent read, then one line for the branches");
    assert_eq!(asked[1].matches("--head").count(), BRANCHES_PER_READ);
    assert!(asked[1].starts_with("gh pr list --state merged --head 'old-01' "), "oldest first: {}", asked[1]);
    for absent in ["recent", "ancient", "old-00", "old-21"] {
        assert!(!asked[1].contains(absent), "{absent}");
    }
    let state = |id: &str| -> (bool, bool) {
        let sql = "SELECT pr_merged_at IS NOT NULL, pr_checked_at IS NOT NULL FROM missions WHERE id = ?1";
        db.lock().conn_ref().query_row(sql, params![id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()
    };
    assert_eq!(
        ["old-01", "old-02", "old-03", "old-21"].map(state),
        [(false, true), (true, true), (false, false), (false, false)]
    );
    // `gh` fails: the caller hears of it.
    assert!(!read_for_logbook(&db, "p1", Path::new(P), ask!(|_| None)).await);
}

#[test]
fn archived_missions_already_checked_are_asked_about_last_and_only_while_recent() {
    let db = test_db();
    let now = at("2026-07-01T00:00:00Z");
    for (id, created, archived, checked) in [
        ("settled", "2026-06-01T00:00:00+00:00", Some("2026-06-02T00:00:00+00:00"), Some("2026-06-03T00:00:00+00:00")),
        ("settled-long-ago", "2025-06-01T00:00:00+00:00", Some("2025-06-02T00:00:00+00:00"), Some("2025-06-03T00:00:00+00:00")),
        ("open-long-ago", "2025-06-01T00:00:00+00:00", None, None),
        ("archived-since", "2026-06-10T00:00:00+00:00", Some("2026-06-20T00:00:00+00:00"), Some("2026-06-11T00:00:00+00:00")),
        ("never", "2026-06-20T00:00:00+00:00", None, None),
        ("checked-now", "2026-06-20T00:00:00+00:00", None, Some("2026-07-01T00:00:00+00:00")),
        ("bad name", "2026-06-20T00:00:00+00:00", None, None),
    ] {
        mission(&db, "p1", id, created);
        if let Some(when) = archived {
            archive(&db, id, when);
        }
        db.conn_ref().execute("UPDATE missions SET pr_checked_at = ?2 WHERE id = ?1", params![id, checked]).unwrap();
    }
    assert_eq!(db.unread_branches("p1", now, 20).unwrap(), ["never", "archived-since", "settled", "open-long-ago"]);
    assert_eq!(db.unread_branches("p1", now, 1).unwrap(), ["never"]);
}

#[test]
fn the_commands_ask_for_what_dates_a_merge_and_quote_each_branch() {
    let recent = recent_command();
    let both = branches_command(&["feat/a".into(), "it's".into()]);
    for field in ["headRefName", "headRefOid", "createdAt", "mergedAt", "isCrossRepository"] {
        assert!(recent.contains(field) && both.contains(field), "{field}");
    }
    assert!(recent.ends_with("--limit 300"), "{recent}");
    assert!(both.contains("--head 'feat/a' ") && both.contains(r"--head 'it'\''s' "), "{both}");
    assert_eq!((both.matches("|| echo null").count(), both.matches("; ").count()), (2, 1));
}

#[test]
fn a_commit_is_local_only_when_the_repository_holds_it() {
    let dir = tempfile::tempdir().unwrap();
    let repo = git2::Repository::init(dir.path()).unwrap();
    let tree = repo.find_tree(repo.index().unwrap().write_tree().unwrap()).unwrap();
    let who = git2::Signature::now("sample-person", "sample@example.com").unwrap();
    let head = repo.commit(Some("HEAD"), &who, &who, "first", &tree, &[]).unwrap().to_string();
    let has = |sha: &str| crate::git_ops::has_commit(dir.path(), sha);
    assert!(has(&head));
    assert!(!has(&"a".repeat(40)) && !has("") && !has("not a sha"));
}

/// Five thousand missions, two runs and twenty ledger rows each. Run with
/// `--ignored --nocapture`: it prints how long one read takes.
#[test]
#[ignore = "a measurement, not a check"]
fn five_thousand_missions_are_read_in_one_query() {
    let db = test_db();
    db.conn_ref()
        .execute_batch(
            "BEGIN;
             CREATE TEMP TABLE n AS WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 5000) SELECT i FROM c;
             INSERT INTO workspaces (id, project_id, name, branch, worktree_path, created_at, last_active)
               SELECT 'w' || i, 'p1', 'w', 'b' || i, '/tmp/wt/' || i, '', '' FROM n;
             INSERT INTO missions (id, workspace_id, project_id, intent, title, created_at, updated_at, pr_merged_at, pr_checked_at)
               SELECT 'm' || i, 'w' || i, 'p1', 'build', 't',
                      strftime('%Y-%m-%dT%H:%M:%S+00:00', '2026-07-01', '-' || (i % 180) || ' days'), '',
                      strftime('%Y-%m-%dT%H:%M:%S+00:00', '2026-07-01', '-' || (i % 180) || ' days', '+20 hours'),
                      '2026-07-01T00:00:00+00:00' FROM n;
             INSERT INTO runs (id, workspace_id, pipeline_id, status, created_at, mission_id)
               SELECT 'r' || i || '-' || k, 'w' || i, 'crew-' || (i % 7), 'completed', '', 'm' || i FROM n, (SELECT 1 k UNION SELECT 2);
             INSERT INTO run_stages (id, run_id, position, role, agent_model, substrate)
               SELECT 's' || r.id || '-' || p, r.id, p, 'plan', 'm', 'cli' FROM runs r, (SELECT 0 p UNION SELECT 1 UNION SELECT 2 UNION SELECT 3);
             INSERT INTO spend_events (ts_utc, surface, project_id, workspace_id, mission_id, source_id, model_raw, model, cost_usd)
               SELECT '', 'direct', 'p1', 'w' || i, 'm' || i, 'sr' || i || '-' || (1 + k % 2) || '-' || (k % 4), 'm', 'm', 0.1
               FROM n, (SELECT i AS k FROM n WHERE i <= 20);
             COMMIT;",
        )
        .unwrap();
    for (label, crew, from, before) in [
        ("30 days against the 30 before", None, "2026-06-01T00:00:00Z", Some("2026-05-02T00:00:00Z")),
        ("90 days against the 90 before", None, "2026-04-02T00:00:00Z", Some("2026-01-02T00:00:00Z")),
        ("90 days, one crew", Some("crew-3"), "2026-04-02T00:00:00Z", Some("2026-01-02T00:00:00Z")),
        ("all time", None, "2000-01-01T00:00:00Z", None),
    ] {
        let started = std::time::Instant::now();
        let rows = db.production_rows(None, crew, at(before.unwrap_or(from))).unwrap();
        let f = rows.metrics(crew, (at(from), at(TO)), before.map(at), &|_| true).current;
        println!("{label}: {:?}, {} missions, {} shipped, ${:.2}", started.elapsed(), f.missions, f.shipped, f.shipped_usd);
        assert!(f.shipped > 0 && f.shipped_priced == f.shipped);
    }
}
